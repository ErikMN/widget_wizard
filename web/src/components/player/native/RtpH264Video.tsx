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
  readonly onPlaying: (properties: PlaybackProperties) => void;
  readonly onEnded: (retry: boolean) => void;
}

/* The video belongs to one playback request. */
export const RtpH264Video = forwardRef<HTMLVideoElement, RtpH264VideoProps>(
  ({ urls, offset, onPlaying, onEnded }, ref) => {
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
      let playing = false;
      let width = 0;
      let height = 0;
      const report = () => {
        if (!playing || !video.videoWidth || !video.videoHeight ||
            (width === video.videoWidth && height === video.videoHeight)) {
          return;
        }
        width = video.videoWidth;
        height = video.videoHeight;
        onPlaying({ el: video, width, height });
      };
      const onVideoPlaying = () => {
        playing = true;
        report();
      };
      video.addEventListener('playing', onVideoPlaying);
      video.addEventListener('resize', report);
      const stop = startH264VideoStream(
        video, { url, websocketUrl, tokenUrl }, offset, onEnded
      );
      return () => {
        video.removeEventListener('playing', onVideoPlaying);
        video.removeEventListener('resize', report);
        stop();
      };
    }, [url, websocketUrl, tokenUrl, offset, onPlaying, onEnded]);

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
