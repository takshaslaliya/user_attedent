export interface BLEAuthOptions {
  isGlobal?: boolean;
  floorId?: number | string;
}

export interface BLEConnection {
  token: string;
  writeToken: (newToken: string, durationMinutes: number) => Promise<void>;
  disconnect: () => void;
}

// The device serves a few phones at once. In a rush a connection can fail or stall, so each
// try has a time limit and is repeated after a short random wait (random, so phones that
// failed together don't all come back together).
const CONNECT_ATTEMPTS = 3;
const ATTEMPT_TIMEOUT_MS = 7000;
// "Signal not measured yet": read again on the same connection instead of reconnecting.
const SIGNAL_READS = 8;
const SIGNAL_READ_WAIT_MS = 100;

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Runs one connection try; when it takes too long, cancels it (freeing the device's slot) and fails. */
async function withTimeLimit<T>(work: Promise<T>, ms: number, cancel: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cancel();
      reject(new Error('The attendance device did not answer in time.'));
    }, ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

export const connectToESP32 = async (options?: BLEAuthOptions): Promise<BLEConnection> => {
  if (!(navigator as any).bluetooth) {
    throw new Error("Web Bluetooth API is not supported in this browser. Please use Chrome on a supported OS.<br/><br/>If you are using the IOS DEVICE than dolwoand <a href='https://apps.apple.com/us/app/bluefy-web-ble-browser/id1492822055' target='_blank' style='color: #4da6ff; text-decoration: underline;'>BLUEFY</a> browser from AppStore.");
  }

  try {
    const SERVICE_UUID = '4fafc201-1fb5-459e-8fcc-c5c9c331914b';
    const CHARACTERISTIC_UUID = 'beb5483e-36e1-4688-b7f5-ea07361b26a8';

    console.log('Requesting Bluetooth Device...');
    let device;
    try {
      device = await (navigator as any).bluetooth.requestDevice({
        filters: [
          { namePrefix: 'Hostel_Floor' },
          { namePrefix: 'Hostel_Global' },
          { namePrefix: 'Hostel_Aarti' },
          { namePrefix: 'Hostel_Sabha' },
          { namePrefix: 'Hostel_' },
          { namePrefix: 'ESP32' },
          { services: [SERVICE_UUID] }
        ],
        optionalServices: [SERVICE_UUID]
      });
    } catch (filterErr: any) {
      // If user cancelled, rethrow
      if (filterErr.name === 'NotFoundError' && filterErr.message.includes('User cancelled')) {
        throw filterErr;
      }
      // Otherwise fallback to acceptAllDevices
      device = await (navigator as any).bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: [SERVICE_UUID]
      });
    }

    console.log('Connecting to device...');
    let token = 'BEACON_ONLY';
    let writeToken = async (_newToken: string, _durationMinutes: number) => { };

    // One complete exchange: connect, send the request, read the answer.
    const exchange = async () => {
      if (device.gatt) {
        console.log('Connecting to GATT Server...');
        const server = await device.gatt.connect();
        if (server) {
          console.log('Getting Service...');
          const service = await server.getPrimaryService(SERVICE_UUID);
          console.log('Getting Characteristic...');
          const characteristic = await service.getCharacteristic(CHARACTERISTIC_UUID);

          // 🤝 Send Floor ID or Global Session ID for ESP32 hardware matching
          if (options) {
            const encoder = new TextEncoder();
            let authCommand = '';
            if (options.isGlobal) {
              authCommand = 'AUTH:GLOBAL:HSH_GLOBAL';
              console.log('Sending Global Match Command to ESP32:', authCommand);
            } else if (options.floorId !== undefined && options.floorId !== null) {
              authCommand = `AUTH:FLOOR:${options.floorId}`;
              console.log(`Sending Floor Match Command (Floor ${options.floorId}) to ESP32:`, authCommand);
            }

            if (authCommand) {
              // The ESP32 handles the request before it confirms the write, so the answer can
              // be read straight away. If the write fails this try fails and is repeated.
              await characteristic.writeValue(encoder.encode(authCommand));
            }
          }

          console.log('Reading Value...');
          const readAnswer = async () =>
            new TextDecoder().decode(await characteristic.readValue()).replace(/\0/g, '').trim();
          let rawResponse = await readAnswer();
          for (let i = 1; i < SIGNAL_READS && rawResponse.startsWith('REJECT:TRY_AGAIN'); i++) {
            await wait(SIGNAL_READ_WAIT_MS);
            rawResponse = await readAnswer();
          }
          console.log('ESP32 Characteristic Raw Response:', rawResponse);

          // Handle rejection or mismatch from ESP32. These errors must stop the marking:
          // they are flagged so the catch below re-throws them instead of falling back
          // to beacon-only mode (which used to mark the student anyway).
          if (rawResponse.startsWith('REJECT:')) {
            let message: string;
            if (rawResponse.startsWith('REJECT:FLOOR_MISMATCH')) {
              message = `Floor Mismatch: You are assigned to Floor ${options?.floorId}, but this ESP32 is registered to another floor. Please mark attendance on your own floor's beacon.`;
            } else if (rawResponse.startsWith('REJECT:TOO_FAR')) {
              // Format: REJECT:TOO_FAR:<rssi>:<text>. The ESP32 measured this phone's signal.
              message = 'You are out of range. Move closer to the attendance device and try again.';
            } else if (rawResponse.startsWith('REJECT:TRY_AGAIN')) {
              message = 'The attendance device could not measure your distance. Please tap Mark again.';
            } else {
              message = rawResponse.replace('REJECT:', '').trim() || 'The attendance device refused this request.';
            }
            const rejection: any = new Error(message);
            rejection.beaconReject = true;
            if (rawResponse.startsWith('REJECT:TOO_FAR')) rejection.code = 'OUT_OF_RANGE';
            throw rejection;
          }

          // Extract token from successful handshake response or fallback
          if (rawResponse.startsWith('SUCCESS:FLOOR:')) {
            // Format: SUCCESS:FLOOR:<floor_id>:<token>
            const parts = rawResponse.split(':');
            token = parts.slice(3).join(':') || parts[3] || rawResponse;
          } else if (rawResponse.startsWith('SUCCESS:GLOBAL:')) {
            token = rawResponse.replace('SUCCESS:GLOBAL:', '').trim();
          } else {
            token = rawResponse || 'BEACON_ONLY';
          }

          writeToken = async (newToken: string, durationMinutes: number) => {
            const writeCommand = `SET:${newToken}:${durationMinutes}`;
            console.log('Writing to ESP32:', writeCommand);
            const encoder = new TextEncoder();
            await characteristic.writeValue(encoder.encode(writeCommand));
          };
        }
      }
    };

    for (let attempt = 1; attempt <= CONNECT_ATTEMPTS; attempt++) {
      try {
        // disconnect() also cancels a connection that is still being made.
        await withTimeLimit(exchange(), ATTEMPT_TIMEOUT_MS, () => device.gatt?.disconnect());
        break;
      } catch (gattErr: any) {
        // The device answered "no": final, never retried.
        if (gattErr?.beaconReject) throw gattErr;

        // NotFoundError = connected, but this device has no attendance service: retrying can't help.
        const canRetry = gattErr?.name !== 'NotFoundError' && attempt < CONNECT_ATTEMPTS;
        if (!canRetry) {
          console.log('Beacon-only mode (no answer from the attendance service):', gattErr?.message);
          token = 'BEACON_ONLY';
          break;
        }
        console.log(`Attempt ${attempt} failed (${gattErr?.message}); trying again...`);
      } finally {
        if (device.gatt?.connected) {
          console.log('Disconnecting from ESP32 immediately...');
          device.gatt.disconnect();
        }
      }
      await wait(200 + Math.random() * 500 * attempt);
    }

    const disconnect = () => {
      if (device.gatt?.connected) {
        device.gatt.disconnect();
      }
    };

    return { token, writeToken, disconnect };
  } catch (error: any) {
    console.error('BLE Error:', error);
    // Keep the device's refusal as-is (its code drives the "out of range" pop-up).
    if (error?.beaconReject) throw error;
    throw new Error(error.message || 'Failed to detect Bluetooth beacon.');
  }
};
