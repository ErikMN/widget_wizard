import type { StreamFormat, StreamMetrics } from './types';

type StatSection = 'Stream information' | 'Playback' | 'Transport' | 'Audio';

interface StreamStat {
  readonly section: StatSection;
  readonly name: string;
  readonly value: string | number;
  readonly unit?: string;
}

const streamTypes: Record<StreamFormat, string> = {
  JPEG: 'Still image (HTTP)',
  MJPEG: 'MJPEG (HTTP)',
  RTP_JPEG: 'MJPEG (RTSP over WebSocket)',
  RTP_H264: 'RTSP (WebSocket)',
  MP4_H264: 'MP4 (HTTP)',
  MP4_AV1: 'MP4 (HTTP, AV1)'
};

const isMeasurement = (value: number | string | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

const round = (value: number | undefined) =>
  isMeasurement(value) ? Number(value.toFixed(2)) : undefined;

const formatDuration = (seconds: number): string => {
  const whole = Math.floor(seconds);
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .map((value) => String(value).padStart(2, '0'))
    .join(':');
};

/* Display only available measurements, preserving a measured zero. */
export const getStreamStats = (
  format: StreamFormat,
  width: number,
  height: number,
  refresh: number,
  volume: number | undefined,
  metrics: StreamMetrics = {}
): StreamStat[] => {
  const stats: StreamStat[] = [];
  const add = (
    section: StatSection,
    name: string,
    value: string | number | undefined,
    unit?: string
  ) => {
    if (typeof value === 'string' || isMeasurement(value)) {
      stats.push({ section, name, value, ...(unit ? { unit } : {}) });
    }
  };
  const rate = (
    section: StatSection,
    name: string,
    value: number | undefined
  ) => {
    if (isMeasurement(value)) {
      const megabits = value >= 1000000;
      add(
        section,
        name,
        round(value / (megabits ? 1000000 : 1000)),
        megabits ? 'Mbit/s' : 'kbit/s'
      );
    }
  };
  const stream = 'Stream information';
  const playback = 'Playback';
  const transport = 'Transport';
  const audio = 'Audio';

  add(stream, 'Stream type', streamTypes[format]);
  add(stream, 'Resolution', `${width}x${height}`);
  add(
    stream,
    'Encoding',
    metrics.encoding ??
      (format === 'JPEG' || format === 'MJPEG' ? 'JPEG' : undefined)
  );
  add(stream, 'Profile', metrics.videoProfile);
  add(stream, 'Level', metrics.videoLevel);
  add(stream, 'Stream frame rate', round(metrics.frameRate), 'fps');
  rate(stream, 'Video bitrate', metrics.bitrate);

  add(playback, 'Playback frame rate', round(metrics.playbackFrameRate), 'fps');
  add(playback, 'Total video frames', metrics.totalFrames);
  add(playback, 'Dropped video frames', metrics.droppedFrames);
  add(
    playback,
    'Dropped video frames %',
    round(metrics.droppedFramePercent),
    '%'
  );
  add(playback, 'Presented JPEG frames', metrics.presentedFrames);
  add(playback, 'Discarded JPEG frames', metrics.discardedFrames);
  add(playback, 'Queued JPEG frames', metrics.queuedFrames);
  add(playback, 'Buffer ahead', round(metrics.bufferAhead), 's');
  add(
    playback,
    'Startup time',
    isMeasurement(metrics.startupTime)
      ? Math.round(metrics.startupTime * 1000)
      : undefined,
    'ms'
  );
  if (isMeasurement(metrics.uptime)) {
    add(playback, 'Uptime', formatDuration(metrics.uptime));
  }

  rate(transport, 'Receive rate', metrics.receiveRate);
  if (isMeasurement(metrics.receivedBytes)) {
    const bytes = metrics.receivedBytes;
    if (bytes >= 1000000000) {
      add(transport, 'Received data', round(bytes / 1000000000), 'GB');
    } else if (bytes >= 1000000) {
      add(transport, 'Received data', round(bytes / 1000000), 'MB');
    } else if (bytes >= 1000) {
      add(transport, 'Received data', round(bytes / 1000), 'kB');
    } else {
      add(transport, 'Received data', bytes, 'B');
    }
  }
  add(transport, 'RTP packets', metrics.rtpPackets);
  add(transport, 'Sequence discontinuities', metrics.sequenceGaps);
  add(transport, 'Reconnect attempts', metrics.reconnectAttempts);
  add(transport, 'Refreshed', refresh, refresh === 1 ? 'time' : 'times');

  add(audio, 'Encoding', metrics.audioEncoding);
  add(audio, 'Sample rate', metrics.audioSampleRate, 'Hz');
  add(audio, 'Channels', metrics.audioChannels);
  rate(audio, 'Bitrate', metrics.audioBitrate);
  add(
    audio,
    'Volume',
    volume === undefined ? undefined : Math.floor(volume * 100),
    '%'
  );
  add(
    audio,
    'Muted',
    metrics.audioMuted === undefined
      ? undefined
      : metrics.audioMuted
        ? 'Yes'
        : 'No'
  );

  return stats;
};
