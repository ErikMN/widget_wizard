/**
 * PlayerControls
 *
 * Handle the controls for the video player:
 *  - Play and stop
 *  - Refresh
 *  - Screenshot
 *  - Settings toggle
 *  - Optional progress bar for RTP_H264 streams
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { DateTime, Duration } from 'luxon';
import type {
  PlaybackProperties,
  VapixParameters,
  StreamFormat
} from './native/types';
import { PlayerSettings } from './PlayerSettings';
import { CustomStyledIconButton, CustomSlider } from '../CustomComponents';
import { darkTheme } from '../../theme';
/* MUI */
import CameraAltOutlinedIcon from '@mui/icons-material/CameraAltOutlined';
import FiberManualRecordIcon from '@mui/icons-material/FiberManualRecord';
import FullscreenExitOutlinedIcon from '@mui/icons-material/FullscreenExitOutlined';
import FullscreenOutlinedIcon from '@mui/icons-material/FullscreenOutlined';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import RefreshOutlinedIcon from '@mui/icons-material/RefreshOutlined';
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined';
import StopIcon from '@mui/icons-material/Stop';
import Tooltip from '@mui/material/Tooltip';

function isHTMLMediaElement(el: HTMLElement): el is HTMLMediaElement {
  return (el as HTMLMediaElement).buffered !== undefined;
}

const controlAreaStyle = {
  display: 'flex',
  flexDirection: 'column',
  fontFamily: 'sans',
  width: '100%'
} as const;

const controlBarStyle = {
  width: '100%',
  height: '50px',
  background: 'rgb(20, 20, 20)',
  display: 'flex',
  alignItems: 'center',
  padding: '0 16px',
  boxSizing: 'border-box'
} as const;

const controlIconStyle = {
  width: '30px',
  height: '30px'
} as const;

const progressStyle = {
  flexGrow: '2',
  padding: '0 32px',
  display: 'flex',
  alignItems: 'center'
} as const;

const progressBarContainerStyle = {
  margin: '0',
  width: '100%',
  height: '24px',
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  justifyContent: 'center'
} as const;

const progressBarStyle = {
  backgroundColor: 'rgba(255, 255, 255, 0.1)',
  height: '4px',
  position: 'relative',
  width: '100%'
} as const;

const progressBarPlayedStyle = (fraction = 0) =>
  ({
    transform: `scaleX(${fraction})`,
    backgroundColor: 'rgb(240, 180, 0)',
    height: '100%',
    position: 'absolute',
    top: '0',
    transformOrigin: '0 0',
    width: '100%'
  }) as const;

const progressBarBufferedStyle = (fraction = 0) =>
  ({
    transform: `scaleX(${fraction})`,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    height: '100%',
    position: 'absolute',
    top: '0',
    transformOrigin: '0 0',
    width: '100%'
  }) as const;

const progressBarTimestampStyle = (left = 0) =>
  ({
    left: `${left}px`,
    backgroundColor: 'rgb(56, 55, 51)',
    borderRadius: '3px',
    bottom: '200%',
    color: '#fff',
    fontSize: '9px',
    padding: '5px',
    position: 'absolute',
    textAlign: 'center'
  }) as const;

const progressIndicatorStyle = {
  color: 'rgb(240, 180, 0)',
  paddingLeft: '24px',
  fontSize: '12px',
  whiteSpace: 'nowrap'
} as const;

interface PlayerControlsProps {
  readonly videoProperties?: PlaybackProperties;
  readonly startTime?: string; // 2021-02-03T12:21:57.465715Z
  readonly duration?: number;
  readonly src?: string;
  readonly parameters: VapixParameters;
  readonly supportedResolutions?: readonly string[];
  readonly onPlay: () => void;
  readonly onRefresh: () => void;
  readonly onSeek: (offset: number) => void;
  readonly onScreenshot: () => void;
  readonly onFormat: (format: StreamFormat) => void;
  readonly onVapix: (key: string, value: string) => void;
  readonly labels?: {
    readonly play?: string;
    readonly pause?: string;
    readonly stop?: string;
    readonly refresh?: string;
    readonly screenshot?: string;
    readonly settings?: string;
    readonly volume?: string;
  };
  readonly showStatsOverlay: boolean;
  readonly toggleStats: () => void;
  readonly showSystemStatsOverlay: boolean;
  readonly toggleSystemStats: () => void;
  readonly format: StreamFormat;
  readonly availableFormats: readonly StreamFormat[];
  readonly volume?: number;
  readonly setVolume?: (v: number) => void;
  readonly onToggleFullscreen?: () => void;
  readonly isFullscreen?: boolean;
  readonly waiting?: boolean;
}

export const PlayerControls: React.FC<PlayerControlsProps> = ({
  videoProperties,
  duration,
  startTime,
  src,
  parameters,
  supportedResolutions,
  onPlay,
  onRefresh,
  onSeek,
  onScreenshot,
  onFormat,
  onVapix,
  labels,
  showStatsOverlay,
  toggleStats,
  showSystemStatsOverlay,
  toggleSystemStats,
  format,
  availableFormats,
  volume,
  setVolume,
  onToggleFullscreen,
  isFullscreen,
  waiting
}) => {
  const controlArea = useRef(null);

  const [settings, setSettings] = useState(false);
  const toggleSettings = useCallback(() => setSettings((s) => !s), []);

  const onVolumeChange = useCallback(
    (_: Event, value: number | number[]) => {
      if (setVolume && typeof value === 'number') {
        setVolume(value);
      }
    },
    [setVolume]
  );

  /* Hide controls in fullscreen and show them when cursor moves near bottom */
  const [showInFullscreen, setShowInFullscreen] = useState(false);

  /* How far down to move the cursor in fullscreen mode until the controls show */
  const FULLSCREEN_CONTROL_SHOW_PX_THRESHOLD = 25;

  useEffect(() => {
    if (!isFullscreen) {
      return;
    }

    const handleMouseMove = (e: MouseEvent) => {
      const threshold =
        window.innerHeight - FULLSCREEN_CONTROL_SHOW_PX_THRESHOLD;
      if (e.clientY >= threshold) {
        setShowInFullscreen(true);
      } else {
        setShowInFullscreen(false);
      }
    };
    window.addEventListener('mousemove', handleMouseMove);

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
    };
  }, [isFullscreen]);

  const hiddenStyle =
    isFullscreen && !showInFullscreen && !settings
      ? { display: 'none' }
      : undefined;

  /* Default to Infinity for live formats without a known duration so LIVE can show immediately */
  const initialDuration =
    format !== 'JPEG' && (duration === undefined || duration === 0)
      ? Infinity
      : duration;

  const [totalDuration, setTotalDuration] = useState(initialDuration);

  /* When switching from JPEG (still image) to a live format, ensure totalDuration
   * becomes Infinity so the LIVE indicator is enabled even if no duration/range
   * has been reported yet.
   */
  useEffect(() => {
    if (
      format !== 'JPEG' &&
      (totalDuration === undefined || totalDuration === 0)
    ) {
      setTotalDuration(Infinity);
    }
  }, [format]);

  const __mediaTimeline = useRef({
    startDateTime: startTime ? DateTime.fromISO(startTime) : undefined
  });

  /**
   * Progress includes the part of the recording before the playback range.
   * The timeline starts at the range start and reports elapsed seconds.
   * If the caller does not supply a duration, the range end is treated as
   * the end of the recording. For live video, use the buffered end instead.
   */
  const [progress, setProgress] = useState({
    playedFraction: 0,
    bufferedFraction: 0,
    counter: ''
  });

  useEffect(() => {
    if (videoProperties === undefined) {
      return;
    }
    const { el, timeline } = videoProperties;
    if (el === null || timeline === undefined) {
      return;
    }

    const start = timeline.start ?? 0;
    const __duration = duration ?? timeline.end ?? Infinity;
    setTotalDuration(__duration);

    const updateProgress = () => {
      const played = start + timeline.readCurrentTime();
      const bufferedTime = timeline.readBufferedTime
        ? timeline.readBufferedTime()
        : isHTMLMediaElement(el) && el.buffered.length > 0
          ? el.buffered.end(el.buffered.length - 1)
          : undefined;
      const buffered = bufferedTime === undefined ? played : start + bufferedTime;
      const total = __duration === Infinity ? buffered : __duration;
      if (!Number.isFinite(total) || total <= 0 ||
          !Number.isFinite(played) || !Number.isFinite(buffered)) {
        setProgress({ playedFraction: 0, bufferedFraction: 0, counter: '' });
        return;
      }

      const counter = `${Duration.fromMillis(played * 1000).toFormat(
        'h:mm:ss'
      )} / ${Duration.fromMillis(total * 1000).toFormat('h:mm:ss')}`;
      setProgress({
        playedFraction: Math.max(0, Math.min(1, played / total)),
        bufferedFraction: Math.max(0, Math.min(1, buffered / total)),
        counter
      });
    };
    updateProgress();

    // Use progress events on media elements
    if (isHTMLMediaElement(el)) {
      el.addEventListener('ended', updateProgress);
      el.addEventListener('progress', updateProgress);
      el.addEventListener('timeupdate', updateProgress);
      return () => {
        el.removeEventListener('timeupdate', updateProgress);
        el.removeEventListener('progress', updateProgress);
        el.removeEventListener('ended', updateProgress);
      };
    }

    // Use polling when not a media element
    const id = setInterval(updateProgress, 1000);
    return () => clearInterval(id);
  }, [videoProperties, duration, startTime]);

  const seek = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!videoProperties?.timeline || totalDuration === undefined ||
          !Number.isFinite(totalDuration) || totalDuration <= 0) {
        return;
      }

      const { left, width } = e.currentTarget.getBoundingClientRect();
      if (width <= 0) {
        return;
      }
      const fraction = Math.max(0, Math.min(1, (e.clientX - left) / width));

      onSeek(fraction * totalDuration);
    },
    [totalDuration, onSeek, videoProperties]
  );

  const [timestamp, setTimestamp] = useState({ left: 0, label: '' });
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (startTime) {
      __mediaTimeline.current.startDateTime = DateTime.fromISO(startTime);
    }
    const el = barRef.current;
    if (!el || !videoProperties?.timeline || totalDuration === undefined ||
        !Number.isFinite(totalDuration) || totalDuration <= 0) return;

    const showTimestamp = (e: PointerEvent) => {
      const { left, width } = el.getBoundingClientRect();
      if (width <= 0) return;
      const offset = Math.max(0, Math.min(width, e.clientX - left));
      const offsetMillis = (offset / width) * totalDuration * 1000;

      setTimestamp({
        left: offset,
        label: __mediaTimeline.current.startDateTime
          ? __mediaTimeline.current.startDateTime
              .plus(offsetMillis)
              .toLocaleString(DateTime.DATETIME_FULL_WITH_SECONDS)
          : Duration.fromMillis(offsetMillis).toFormat('h:mm:ss')
      });
    };
    const start = () => el.addEventListener('pointermove', showTimestamp);
    const stop = () => {
      setTimestamp({ left: 0, label: '' });
      el.removeEventListener('pointermove', showTimestamp);
    };

    el.addEventListener('pointerover', start);
    el.addEventListener('pointerout', stop);
    return () => {
      el.removeEventListener('pointerout', stop);
      el.removeEventListener('pointerover', start);
      stop();
    };
  }, [startTime, totalDuration, videoProperties]);

  const hasRequest = !!src;
  const isPlaying = videoProperties !== undefined;

  return (
    <div style={{ ...controlAreaStyle, ...hiddenStyle }} ref={controlArea}>
      <div style={controlBarStyle}>
        {hasRequest ? (
          <Tooltip title={labels?.stop} arrow placement="top">
            <CustomStyledIconButton
              color="inherit"
              aria-label={labels?.stop}
              onClick={onPlay}
              edge="end"
              sx={{ marginRight: '0px', color: darkTheme.palette.text.primary }}
            >
              <StopIcon sx={controlIconStyle} />
            </CustomStyledIconButton>
          </Tooltip>
        ) : (
          <Tooltip title={labels?.play} arrow placement="top">
            <CustomStyledIconButton
              color="inherit"
              aria-label={labels?.play}
              onClick={onPlay}
              edge="end"
              sx={{ marginRight: '0px', color: darkTheme.palette.text.primary }}
            >
              <PlayArrowIcon sx={controlIconStyle} />
            </CustomStyledIconButton>
          </Tooltip>
        )}
        {src && (
          <Tooltip title={labels?.refresh} arrow placement="top">
            <CustomStyledIconButton
              color="inherit"
              aria-label={labels?.refresh}
              onClick={onRefresh}
              edge="end"
              sx={{ marginRight: '0px', color: darkTheme.palette.text.primary }}
            >
              <RefreshOutlinedIcon sx={controlIconStyle} />
            </CustomStyledIconButton>
          </Tooltip>
        )}
        {src && (
          <Tooltip title={labels?.screenshot} arrow placement="top">
            <span style={{ display: 'inline-flex' }}>
              <CustomStyledIconButton
                color="inherit"
                aria-label={labels?.screenshot}
                onClick={onScreenshot}
                disabled={!isPlaying}
                edge="end"
                sx={{ marginRight: '0px', color: darkTheme.palette.text.primary }}
              >
                <CameraAltOutlinedIcon sx={controlIconStyle} />
              </CustomStyledIconButton>
            </span>
          </Tooltip>
        )}
        {volume !== undefined && (
          <div style={{ marginLeft: '8px' }} title={labels?.volume}>
            <CustomSlider
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={onVolumeChange}
              valueLabelDisplay="auto"
              valueLabelFormat={(v) => `${Math.round(v * 100)}`}
              sx={{ width: 120, mt: '4px' }}
            />
          </div>
        )}
        <div style={progressStyle}>
          {/* Progress bar only for RTSP over WebSocket */}
          {format === 'RTP_H264' ? (
            <>
              {/* Actual progress bar */}
              <div
                style={progressBarContainerStyle}
                onClick={seek}
                ref={barRef}
              >
                <div style={progressBarStyle}>
                  <div
                    style={progressBarPlayedStyle(progress.playedFraction)}
                  />
                  <div
                    style={progressBarBufferedStyle(progress.bufferedFraction)}
                  />
                  {timestamp.left !== 0 && (
                    <div style={progressBarTimestampStyle(timestamp.left)}>
                      {timestamp.label}
                    </div>
                  )}
                </div>
              </div>
            </>
          ) : (
            /* Progress bar placeholder */
            <div style={progressBarContainerStyle} />
          )}
          {/* LIVE indicator (not for JPEG still image) */}
          <div style={progressIndicatorStyle}>
            {format === 'JPEG' ? null : totalDuration === Infinity ? (
              <>
                <FiberManualRecordIcon
                  fontSize="small"
                  style={{
                    color: isPlaying || waiting ? 'red' : 'gray',
                    verticalAlign: 'middle',
                    marginRight: 4,
                    animation:
                      waiting ? 'blink 0.8s infinite' : 'none'
                  }}
                />
                <span
                  style={{
                    color: isPlaying ? 'rgb(240, 180, 0)' : 'gray',
                    position: 'relative',
                    top: '2px'
                  }}
                >
                  LIVE
                </span>
              </>
            ) : (
              /* Show time counter only for non-live, non-JPEG streams */
              isPlaying ? progress.counter : ''
            )}
          </div>
        </div>
        <Tooltip title={labels?.settings} arrow placement="top">
          <CustomStyledIconButton
            color="inherit"
            aria-label={labels?.settings}
            onClick={toggleSettings}
            edge="end"
            sx={{ marginRight: '0px', color: darkTheme.palette.text.primary }}
          >
            <SettingsOutlinedIcon sx={controlIconStyle} />
          </CustomStyledIconButton>
        </Tooltip>
        <Tooltip
          title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
          arrow
          placement="top"
        >
          <CustomStyledIconButton
            color="inherit"
            aria-label="fullscreen"
            onClick={onToggleFullscreen}
            edge="end"
            sx={{ marginRight: '0px', color: darkTheme.palette.text.primary }}
          >
            {isFullscreen ? (
              <FullscreenExitOutlinedIcon sx={controlIconStyle} />
            ) : (
              <FullscreenOutlinedIcon sx={controlIconStyle} />
            )}
          </CustomStyledIconButton>
        </Tooltip>
      </div>
      {settings && (
        <PlayerSettings
          vapixParameters={parameters}
          supportedResolutions={supportedResolutions}
          format={format}
          availableFormats={availableFormats}
          onFormat={onFormat}
          onVapix={onVapix}
          showStatsOverlay={showStatsOverlay}
          toggleStats={toggleStats}
          showSystemStatsOverlay={showSystemStatsOverlay}
          toggleSystemStats={toggleSystemStats}
        />
      )}
    </div>
  );
};
