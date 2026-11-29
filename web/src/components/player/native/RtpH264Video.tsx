import React, {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useRef
} from 'react';
import { startH264VideoStream } from './rtsp/h264/h264VideoStream';
import type { PlaybackProperties } from './types';
import type { StreamUrls } from './streamUrls';

interface RtpH264VideoProps {
  readonly urls?: Extract<StreamUrls, { transport: 'rtsp' }>;
  readonly offset: number;
  readonly audio?: boolean;
  readonly onPlaying: (properties: PlaybackProperties) => void;
  readonly onEnded: (retry: boolean) => void;
}

/* The video belongs to one playback request. */
export const RtpH264Video = forwardRef<HTMLVideoElement, RtpH264VideoProps>(
  ({ urls, offset, audio = false, onPlaying, onEnded }, ref) => {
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
      let width = 0;
      let height = 0;
      const report = () => {
        if (ended || !playing || !video.videoWidth || !video.videoHeight ||
            (width === video.videoWidth && height === video.videoHeight)) {
          return;
        }
        width = video.videoWidth;
        height = video.videoHeight;
        onPlaying({
          el: video, width, height,
          ...(audio ? { volume: video.muted ? 0 : video.volume } : {})
        });
      };
      const onVideoPlaying = () => {
        playing = true;
        report();
      };
      const detach = () => {
        ended = true;
        video.removeEventListener('playing', onVideoPlaying);
        video.removeEventListener('resize', report);
      };
      const onStreamEnded = (retry: boolean) => {
        if (!ended) {
          detach();
          onEnded(retry);
        }
      };
      video.addEventListener('playing', onVideoPlaying);
      video.addEventListener('resize', report);
      const stop = startH264VideoStream(
        video, { url, websocketUrl, tokenUrl }, offset, onStreamEnded, { audio }
      );
      return () => {
        detach();
        stop();
      };
    }, [url, websocketUrl, tokenUrl, offset, audio, onPlaying, onEnded]);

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
