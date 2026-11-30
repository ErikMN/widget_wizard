import React, {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useRef
} from 'react';
import { startH264VideoStream } from './rtsp/h264/h264VideoStream';
import { startVideoOnCanPlay } from './startVideoOnCanPlay';
import type {
  PlaybackProperties,
  PlaybackTimeline,
  StreamMetrics
} from './types';
import type { RecordingClock } from './rtsp/recordingClock';
import type { StreamUrls } from './streamUrls';

interface RtpH264VideoProps {
  readonly urls?: Extract<StreamUrls, { transport: 'rtsp' }>;
  readonly offset: number;
  readonly audio?: boolean;
  readonly recording?: boolean;
  readonly autoRetry?: boolean;
  readonly onPlaying: (properties: PlaybackProperties) => void;
  readonly onEnded: (retry: boolean) => void;
}

/* The video belongs to one playback request. */
export const RtpH264Video = forwardRef<HTMLVideoElement, RtpH264VideoProps>(
  (
    {
      urls,
      offset,
      audio = false,
      recording = false,
      autoRetry = false,
      onPlaying,
      onEnded
    },
    ref
  ) => {
    const videoRef = useRef<HTMLVideoElement>(null);
    useImperativeHandle(ref, () => videoRef.current!, []);
    const url = urls?.url;
    const websocketUrl = urls?.websocketUrl;
    const tokenUrl = urls?.tokenUrl;

    useLayoutEffect(() => {
      const video = videoRef.current;
      if (!video || !url || !websocketUrl || !tokenUrl) {
        return;
      }
      video.muted = true;
      let ended = false;
      let playing = false;
      let hasAudio = false;
      let width = 0;
      let height = 0;
      /* Live playback uses the media element clock without a recording range. */
      let timeline: PlaybackTimeline | undefined = recording
        ? undefined
        : { readCurrentTime: () => video.currentTime };
      let reportedTimeline: PlaybackTimeline | undefined;
      let metrics: StreamMetrics = {};
      let readTransport: (() => StreamMetrics) | undefined;
      let readAudio: (() => StreamMetrics) | undefined;
      const readMetrics = () =>
        ended
          ? {}
          : {
              ...metrics,
              ...readTransport?.(),
              ...readAudio?.(),
              ...(hasAudio ? { audioMuted: video.muted } : {})
            };
      const report = () => {
        if (
          ended ||
          !playing ||
          !video.videoWidth ||
          !video.videoHeight ||
          (width === video.videoWidth &&
            height === video.videoHeight &&
            timeline === reportedTimeline)
        ) {
          return;
        }
        width = video.videoWidth;
        height = video.videoHeight;
        reportedTimeline = timeline;
        onPlaying({
          el: video,
          width,
          height,
          readMetrics,
          ...(hasAudio ? { volume: video.muted ? 0 : video.volume } : {}),
          ...(timeline ? { timeline } : {})
        });
      };
      const onVideoPlaying = () => {
        playing = true;
        report();
      };
      const detach = () => {
        ended = true;
        stopCanPlay();
        metrics = {};
        readTransport = undefined;
        readAudio = undefined;
        video.removeEventListener('playing', onVideoPlaying);
        video.removeEventListener('resize', report);
      };
      const onStreamEnded = (retry: boolean) => {
        if (!ended) {
          detach();
          onEnded(retry);
        }
      };
      const stopCanPlay = startVideoOnCanPlay(video);
      video.addEventListener('playing', onVideoPlaying);
      video.addEventListener('resize', report);
      const onRecordingClock = ({ range, mediaOrigin }: RecordingClock) => {
        if (ended || timeline) {
          return;
        }
        const elapsed = (mediaTime: number) =>
          Math.max(0, mediaOrigin + mediaTime) - range.start;
        timeline = {
          start: range.start,
          end: range.end,
          readCurrentTime: () => elapsed(video.currentTime),
          readBufferedTime: () => {
            const ranges = video.buffered;
            return ranges.length
              ? elapsed(ranges.end(ranges.length - 1))
              : undefined;
          }
        };
        report();
      };
      const stop = startH264VideoStream(
        video,
        { url, websocketUrl, tokenUrl },
        offset,
        onStreamEnded,
        {
          audio,
          recording,
          autoRetry,
          onAudioSelected: (selected) => {
            if (!ended) {
              hasAudio = selected;
            }
          },
          onRecordingClock: recording ? onRecordingClock : undefined,
          onTransportMetrics: (read) => {
            if (!ended) {
              readTransport = read;
              readAudio = undefined;
              metrics = {};
            }
          },
          onAudioMetrics: (read) => {
            if (!ended) {
              readAudio = read;
            }
          },
          onMetrics: (update) => {
            if (!ended) {
              metrics = update;
            }
          }
        }
      );
      return () => {
        detach();
        stop();
      };
    }, [
      url,
      websocketUrl,
      tokenUrl,
      offset,
      audio,
      recording,
      autoRetry,
      onPlaying,
      onEnded
    ]);

    return (
      <video
        ref={videoRef}
        autoPlay
        muted
        playsInline
        style={{ maxHeight: '100%', objectFit: 'contain', width: '100%' }}
      />
    );
  }
);

RtpH264Video.displayName = 'RtpH264Video';
