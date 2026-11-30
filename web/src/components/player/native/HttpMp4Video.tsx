import React, {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useRef
} from 'react';
import { startHttpMp4Stream } from './httpMp4Stream';
import { startVideoOnCanPlay } from './startVideoOnCanPlay';
import type {
  PlaybackProperties,
  PlaybackTimeline,
  StreamMetrics
} from './types';
import { createReceiveMetrics } from './receiveMetrics';
import { readMp4Codecs } from './mp4Mime';

interface HttpMp4VideoProps {
  readonly src?: string;
  readonly onPlaying: (properties: PlaybackProperties) => void;
  readonly onEnded: (retry: boolean) => void;
}

export const HttpMp4Video = forwardRef<HTMLVideoElement, HttpMp4VideoProps>(
  ({ src, onPlaying, onEnded }, ref) => {
    const videoRef = useRef<HTMLVideoElement>(null);
    useImperativeHandle(ref, () => videoRef.current!, []);

    useLayoutEffect(() => {
      const video = videoRef.current;
      if (!video || !src) {
        return;
      }

      const receive = createReceiveMetrics();
      let codecs: StreamMetrics = {};
      let active = true;
      const readMetrics = () =>
        active
          ? {
              ...codecs,
              ...receive.read(),
              ...(codecs.audioEncoding ? { audioMuted: video.muted } : {})
            }
          : {};
      let playing = false;
      let width = 0;
      let height = 0;
      const timeline: PlaybackTimeline = {
        readCurrentTime: () => video.currentTime
      };

      const reportDimensions = () => {
        if (!active || !playing || !video.videoWidth || !video.videoHeight) {
          return;
        }
        if (width === video.videoWidth && height === video.videoHeight) {
          return;
        }

        width = video.videoWidth;
        height = video.videoHeight;
        onPlaying({
          el: video,
          width,
          height,
          timeline,
          readMetrics
        });
      };

      const handlePlaying = () => {
        playing = true;
        reportDimensions();
      };

      const detach = () => {
        active = false;
        stopCanPlay();
        video.removeEventListener('playing', handlePlaying);
        video.removeEventListener('resize', reportDimensions);
      };
      const stopCanPlay = startVideoOnCanPlay(video);
      video.addEventListener('playing', handlePlaying);
      video.addEventListener('resize', reportDimensions);
      const stop = startHttpMp4Stream(
        video,
        src,
        (retry) => {
          if (active) {
            detach();
            onEnded(retry);
          }
        },
        {
          onMime: (mime) => {
            codecs = readMp4Codecs(mime);
          },
          onBytes: receive.add
        }
      );

      return () => {
        detach();
        stop();
      };
    }, [src, onPlaying, onEnded]);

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

HttpMp4Video.displayName = 'HttpMp4Video';
