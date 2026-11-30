/**
 * PlayerControls
 *
 * Handle the controls for the video player:
 *  - Play and stop
 *  - Refresh
 *  - Screenshot
 *  - Settings toggle
 *  - Recording progress bar and live video buffer meter
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { DateTime, Duration } from 'luxon';
import type {
  PlaybackProperties,
  VapixParameters,
  StreamFormat
} from './native/types';
import { readBufferAhead } from './native/playbackMetrics';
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
import VolumeOffOutlinedIcon from '@mui/icons-material/VolumeOffOutlined';
import VolumeUpOutlinedIcon from '@mui/icons-material/VolumeUpOutlined';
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

/* Display scale matching the live MP4 buffering threshold in seconds. */
const LIVE_BUFFER_METER_MAX = 10;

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
  readonly muted?: boolean;
  readonly audioBlocked?: boolean;
  readonly onToggleMute?: () => void;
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
  muted,
  audioBlocked,
  onToggleMute,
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

  const isHttpMp4 = format === 'MP4_H264' || format === 'MP4_AV1';
  /* Only a mapped RTSP recording timeline supports seeking. */
  const timeline = videoProperties?.timeline;
  const isRecording = format === 'RTP_H264' && timeline?.start !== undefined;
  const isLiveVideo =
    isHttpMp4 ||
    (format === 'RTP_H264' &&
      !isRecording &&
      parameters.recordingid === undefined);
  const totalDuration =
    isHttpMp4 || (timeline && !isRecording)
      ? Infinity
      : timeline
        ? (duration ?? timeline.end ?? Infinity)
        : format !== 'JPEG' && (duration === undefined || duration === 0)
          ? Infinity
          : duration;

  /**
   * Progress includes the part of the recording before the playback range.
   * The timeline starts at the range start and reports elapsed seconds.
   * If the caller does not supply a duration, the range end is treated as
   * the end of the recording. Live video reports playable time ahead instead.
   */
  const [progress, setProgress] = useState({
    playedFraction: 0,
    bufferedFraction: 0,
    bufferAhead: undefined as number | undefined,
    counter: ''
  });

  useEffect(() => {
    if (!videoProperties?.timeline || videoProperties.el === null) {
      setProgress({
        playedFraction: 0,
        bufferedFraction: 0,
        bufferAhead: undefined,
        counter: ''
      });
      return;
    }
    const { el, timeline } = videoProperties;
    const start = timeline.start ?? 0;
    const __duration = totalDuration ?? Infinity;

    const updateProgress = () => {
      const played = start + timeline.readCurrentTime();
      if (isLiveVideo && isHTMLMediaElement(el)) {
        setProgress({
          playedFraction: 0,
          bufferedFraction: 0,
          bufferAhead: readBufferAhead(el),
          counter: Number.isFinite(played)
            ? Duration.fromMillis(played * 1000).toFormat('h:mm:ss')
            : ''
        });
        return;
      }

      const bufferedTime = timeline.readBufferedTime
        ? timeline.readBufferedTime()
        : isHTMLMediaElement(el) && el.buffered.length > 0
          ? el.buffered.end(el.buffered.length - 1)
          : undefined;
      const buffered =
        bufferedTime === undefined ? played : start + bufferedTime;
      const total = __duration === Infinity ? buffered : __duration;
      if (
        !Number.isFinite(total) ||
        total <= 0 ||
        !Number.isFinite(played) ||
        !Number.isFinite(buffered)
      ) {
        setProgress({
          playedFraction: 0,
          bufferedFraction: 0,
          bufferAhead: undefined,
          counter: ''
        });
        return;
      }

      const counter = `${Duration.fromMillis(played * 1000).toFormat(
        'h:mm:ss'
      )} / ${Duration.fromMillis(total * 1000).toFormat('h:mm:ss')}`;
      setProgress({
        playedFraction: Math.max(0, Math.min(1, played / total)),
        bufferedFraction: Math.max(0, Math.min(1, buffered / total)),
        bufferAhead: undefined,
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
  }, [videoProperties, totalDuration, startTime, isLiveVideo]);

  const seek = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (
        !isRecording ||
        totalDuration === undefined ||
        !Number.isFinite(totalDuration) ||
        totalDuration <= 0
      ) {
        return;
      }

      const { left, width } = e.currentTarget.getBoundingClientRect();
      if (width <= 0) {
        return;
      }
      const fraction = Math.max(0, Math.min(1, (e.clientX - left) / width));

      onSeek(fraction * totalDuration);
    },
    [isRecording, totalDuration, onSeek]
  );

  const [timestamp, setTimestamp] = useState({ left: 0, label: '' });
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = barRef.current;
    if (
      !el ||
      !isRecording ||
      totalDuration === undefined ||
      !Number.isFinite(totalDuration) ||
      totalDuration <= 0
    )
      return;
    const startDateTime = startTime ? DateTime.fromISO(startTime) : undefined;

    const showTimestamp = (e: PointerEvent) => {
      const { left, width } = el.getBoundingClientRect();
      if (width <= 0) return;
      const offset = Math.max(0, Math.min(width, e.clientX - left));
      const offsetMillis = (offset / width) * totalDuration * 1000;

      setTimestamp({
        left: offset,
        label: startDateTime?.isValid
          ? startDateTime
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
  }, [isRecording, startTime, totalDuration, videoProperties]);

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
                sx={{
                  marginRight: '0px',
                  color: darkTheme.palette.text.primary
                }}
              >
                <CameraAltOutlinedIcon sx={controlIconStyle} />
              </CustomStyledIconButton>
            </span>
          </Tooltip>
        )}
        {volume !== undefined && onToggleMute && (
          <Tooltip
            title={
              audioBlocked
                ? 'Unmute audio (autoplay blocked)'
                : muted
                  ? 'Unmute audio'
                  : 'Mute audio'
            }
            arrow
            placement="top"
          >
            <CustomStyledIconButton
              color="inherit"
              aria-label={muted ? 'Unmute audio' : 'Mute audio'}
              onClick={onToggleMute}
              edge="end"
              sx={{ marginRight: '0px', color: darkTheme.palette.text.primary }}
            >
              {muted ? (
                <VolumeOffOutlinedIcon sx={controlIconStyle} />
              ) : (
                <VolumeUpOutlinedIcon sx={controlIconStyle} />
              )}
            </CustomStyledIconButton>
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
          {/* Live video shows playable time ahead, not recording progress. */}
          {isLiveVideo ? (
            <Tooltip
              title="Playable video buffered ahead of the current position. Not total live latency. Scale: 0 to 10 seconds."
              arrow
              placement="top"
            >
              <div style={progressBarContainerStyle}>
                <span
                  style={{
                    color: darkTheme.palette.text.primary,
                    fontSize: '10px',
                    whiteSpace: 'nowrap'
                  }}
                >
                  Buffer ahead:{' '}
                  {progress.bufferAhead === undefined
                    ? '--'
                    : `${progress.bufferAhead.toFixed(1)} s`}
                </span>
                <div
                  style={progressBarStyle}
                  role="meter"
                  aria-label="Buffer ahead"
                  aria-valuemin={0}
                  aria-valuemax={LIVE_BUFFER_METER_MAX}
                  aria-valuenow={Math.min(
                    progress.bufferAhead ?? 0,
                    LIVE_BUFFER_METER_MAX
                  )}
                  aria-valuetext={
                    progress.bufferAhead === undefined
                      ? 'Unavailable'
                      : `${progress.bufferAhead.toFixed(1)} seconds`
                  }
                >
                  <div
                    style={progressBarPlayedStyle(
                      Math.min(
                        (progress.bufferAhead ?? 0) / LIVE_BUFFER_METER_MAX,
                        1
                      )
                    )}
                  />
                </div>
              </div>
            </Tooltip>
          ) : format === 'RTP_H264' ? (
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
                    animation: waiting ? 'blink 0.8s infinite' : 'none'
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
                  {isPlaying && isLiveVideo && progress.counter
                    ? ` ${progress.counter}`
                    : ''}
                </span>
              </>
            ) : /* Show time counter only for non-live, non-JPEG streams */
            isPlaying ? (
              progress.counter
            ) : (
              ''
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
