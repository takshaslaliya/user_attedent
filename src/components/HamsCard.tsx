import React from 'react';
import './HamsCard.css';

interface HamsCardProps {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  padding?: string;
}

export const HamsCard: React.FC<HamsCardProps> = ({ children, style, className = '', padding = '2rem' }) => {
  return (
    <div className={`hams-card glass ${className}`} style={{ padding, ...style }}>
      {children}
    </div>
  );
};
