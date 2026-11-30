import React from 'react';
import VideocamOffIcon from '@mui/icons-material/VideocamOff';

interface NoVideoIndicatorProps {
  readonly snapshotUrl?: string;
}

export const NoVideoIndicator: React.FC<NoVideoIndicatorProps> = ({
  snapshotUrl
}) => (
  <div
    style={{
      position: 'absolute',
      top: 0,
      left: 0,
      width: '100%',
      height: '100%',
      display: 'flex',
      justifyContent: 'center',
      alignItems: 'center',
      pointerEvents: 'none',
      color: 'rgba(255,255,255,0.7)',
      backgroundColor: 'black' /* Make sure the video area is black */
    }}
  >
    {snapshotUrl && (
      <div
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage: `url("${snapshotUrl}")`,
          backgroundPosition: 'center',
          backgroundRepeat: 'no-repeat',
          backgroundSize: 'contain',
          opacity: 0.4
        }}
      />
    )}
    <VideocamOffIcon sx={{ fontSize: 72, position: 'relative' }} />
  </div>
);
