import React from 'react';
import VideocamOffIcon from '@mui/icons-material/VideocamOff';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import IconButton from '@mui/material/IconButton';

interface NoVideoIndicatorProps {
  readonly snapshotUrl?: string;
  readonly onPlay?: () => void;
}

export const NoVideoIndicator: React.FC<NoVideoIndicatorProps> = ({
  snapshotUrl,
  onPlay
}) => (
  <div
    onWheel={onPlay ? (event) => event.stopPropagation() : undefined}
    style={{
      position: 'absolute',
      top: 0,
      left: 0,
      width: '100%',
      height: '100%',
      display: 'flex',
      justifyContent: 'center',
      alignItems: 'center',
      /* Do not pass input to hidden overlay controls while stopped. */
      pointerEvents: onPlay ? 'auto' : 'none',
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
    {onPlay ? (
      <>
        <VideocamOffIcon
          sx={{ position: 'absolute', top: 16, right: 16, fontSize: 32 }}
        />
        <IconButton
          aria-label="Play stream"
          onClick={onPlay}
          sx={{
            position: 'relative',
            width: 80,
            height: 80,
            color: 'white',
            backgroundColor: 'rgba(0,0,0,0.5)',
            '&:hover': { backgroundColor: 'rgba(0,0,0,0.7)' },
            '&.Mui-focusVisible': { outline: '2px solid white' }
          }}
        >
          <PlayArrowIcon sx={{ fontSize: 56 }} />
        </IconButton>
      </>
    ) : (
      <VideocamOffIcon sx={{ fontSize: 72, position: 'relative' }} />
    )}
  </div>
);
