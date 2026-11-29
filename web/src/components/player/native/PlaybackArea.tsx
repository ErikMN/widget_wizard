import React, { forwardRef } from 'react';
import { HttpImage } from './HttpImage';
import { HttpMp4Video } from './HttpMp4Video';
import { RtpJpegCanvas } from './RtpJpegCanvas';
import { RtpH264Video } from './RtpH264Video';
import { getStreamUrls } from './streamUrls';
import type {
  PlaybackProperties,
  PlaybackRequest,
  PlayerNativeElement
} from './types';

interface PlaybackAreaProps {
  readonly request: PlaybackRequest;
  readonly onPlaying: (properties: PlaybackProperties) => void;
  readonly onEnded: (retry?: boolean) => void;
  readonly autoRetry: boolean;
}

/* Select the playback component without exposing transport details to the UI. */
export const PlaybackArea = forwardRef<PlayerNativeElement, PlaybackAreaProps>(
  ({ request, onPlaying, onEnded, autoRetry }, ref) => {
    const { play, host, format, parameters, refresh, offset, secure } = request;

    if (format === 'JPEG' || format === 'MJPEG') {
      const src = play
        ? getStreamUrls(
            host,
            secure ?? (window.location.protocol === 'https:'),
            format,
            parameters,
            refresh
          )?.url
        : undefined;

      return (
        <HttpImage
          key={src ?? format}
          ref={ref as React.Ref<HTMLImageElement>}
          src={src}
          onPlaying={onPlaying}
          onEnded={onEnded}
        />
      );
    }

    if (format === 'MP4_H264' || format === 'MP4_AV1') {
      const src = play
        ? getStreamUrls(
            host,
            secure ?? (window.location.protocol === 'https:'),
            format,
            parameters,
            refresh
          )?.url
        : undefined;

      return (
        <HttpMp4Video
          key={src ?? format}
          ref={ref as React.Ref<HTMLVideoElement>}
          src={src}
          onPlaying={onPlaying}
          onEnded={onEnded}
        />
      );
    }

    if (format === 'RTP_JPEG') {
      const urls = play
        ? getStreamUrls(
            host,
            secure ?? (window.location.protocol === 'https:'),
            format,
            parameters,
            refresh
          )
        : undefined;

      return (
        <RtpJpegCanvas
          key={urls ? JSON.stringify(request) : format}
          ref={ref as React.Ref<HTMLCanvasElement>}
          urls={urls?.transport === 'rtsp' ? urls : undefined}
          autoRetry={autoRetry}
          offset={offset}
          onPlaying={onPlaying}
          onEnded={onEnded}
        />
      );
    }

    const streamParameters = { ...parameters, audio: parameters.audio ?? '1' };
    const urls = play
      ? getStreamUrls(
          host,
          secure ?? (window.location.protocol === 'https:'),
          format,
          streamParameters,
          refresh
        )
      : undefined;

    return (
      <RtpH264Video
        key={urls ? JSON.stringify(request) : format}
        ref={ref as React.Ref<HTMLVideoElement>}
        urls={urls?.transport === 'rtsp' ? urls : undefined}
        audio={streamParameters.audio === '1'}
        recording={parameters.recordingid !== undefined}
        autoRetry={autoRetry}
        offset={offset}
        onPlaying={onPlaying}
        onEnded={onEnded}
      />
    );
  }
);

PlaybackArea.displayName = 'PlaybackArea';
