/* AVC and optional AAC fragment production for one continuous media timeline.
 *
 * The track timeline supplies decode order and run boundaries. Keep one
 * media origin and sequence counter across runs. Emit initialization
 * before the first picture of every run, including decoder restarts
 * without a parameter set change.
 */
import type { AacFormat } from '../rtsp/aac/aacFormat';
import type { AacTrackSample } from '../rtsp/aac/aacTrackTiming';
import type { Mp4MediaOrigin } from './mp4MediaOrigin';
import { createAacMediaSegment } from './aacMediaSegment';
import { createAacInitialization } from './aacTrack';
import type { H264TrackSample } from '../rtsp/h264/h264TrackTiming';
import type { H264Configuration } from '../rtsp/h264/h264Configuration';
import { createAvcInitialization } from './avcInitialization';
import { createAvcMediaSegment } from './avcMediaSegment';
import { H264_CLOCK_RATE } from '../rtsp/h264/h264Timing';

export interface Mp4Segment {
  readonly mime: string;
  readonly initialization: boolean;
  readonly bytes: Uint8Array<ArrayBuffer>;
  /* Track routing is explicit for separate-track output. */
  readonly track?: 'video' | 'audio';
  /* Media time in seconds of a random access sample. */
  readonly randomAccessTime?: number;
  readonly startsRun?: boolean;
}

/* With audio, the caller establishes a common origin before muxing and
 * submits the first video sample before any audio. Both tracks share
 * fragment sequence numbers, not decode clocks. Separate track output
 * uses one initialization per SourceBuffer and repeats only video
 * initialization at video run boundaries.
 */
export const createAvcMuxer = (audio?: {
  readonly format: AacFormat;
  readonly origin: Mp4MediaOrigin;
  readonly separateTracks?: boolean;
}) => {
  /* Own the fixed track settings for every initialization segment. */
  const audioFormat = audio
    ? {
        ...audio.format,
        audioSpecificConfig: new Uint8Array(audio.format.audioSpecificConfig)
      }
    : undefined;
  const audioOrigin = audio ? { ...audio.origin } : undefined;
  const separateTracks = audio?.separateTracks === true;
  let audioMime: string | undefined;
  let configuration: H264Configuration | undefined;
  let mime: string | undefined;
  let origin: number | undefined;
  let decodeEnd: number | undefined;
  let audioDecodeEnd: bigint | undefined;
  let sequence = 1;

  const push = (sample: H264TrackSample): Mp4Segment[] => {
    const next = sample.unit.configuration;
    if (
      !sample.startsRun &&
      (!configuration ||
        next.sps !== configuration.sps ||
        next.pps !== configuration.pps)
    ) {
      throw new Error('MP4 AVC configuration change requires a new run');
    }
    if (sample.startsRun && !sample.unit.isIdr) {
      throw new Error('MP4 AVC run must start with an IDR');
    }
    if (
      decodeEnd !== undefined &&
      (sample.decodeTimestamp < decodeEnd ||
        (!sample.startsRun && sample.decodeTimestamp !== decodeEnd))
    ) {
      throw new Error('Inconsistent MP4 AVC decode time');
    }
    const nextOrigin =
      origin ??
      audioOrigin?.video ??
      Math.min(sample.presentationTimestamp, sample.decodeTimestamp);
    const initialization = sample.startsRun
      ? createAvcInitialization(next, separateTracks ? undefined : audioFormat)
      : undefined;
    const audioInitialization =
      separateTracks && audioFormat && !audioMime
        ? createAacInitialization(audioFormat)
        : undefined;
    const nextMime = initialization?.mime ?? mime;
    if (!nextMime) {
      throw new Error('Missing MP4 AVC initialization');
    }
    const bytes = createAvcMediaSegment(sample, sequence, nextOrigin);
    const output: Mp4Segment[] = [];
    if (initialization) {
      output.push({
        ...initialization,
        initialization: true,
        ...(separateTracks ? { track: 'video' as const } : {})
      });
    }
    if (audioInitialization) {
      output.push({
        ...audioInitialization,
        initialization: true,
        track: 'audio'
      });
    }
    output.push({
      mime: nextMime,
      initialization: false,
      bytes,
      randomAccessTime: sample.unit.isIdr
        ? (sample.presentationTimestamp - nextOrigin) / H264_CLOCK_RATE
        : undefined,
      startsRun: sample.startsRun,
      ...(separateTracks ? { track: 'video' as const } : {})
    });

    /* Update state only after all segments were constructed successfully. */
    origin = nextOrigin;
    configuration = next;
    mime = nextMime;
    audioMime = audioInitialization?.mime ?? audioMime;
    decodeEnd = sample.decodeTimestamp + sample.duration;
    sequence++;
    return output;
  };

  const pushAudio = (sample: AacTrackSample): Mp4Segment[] => {
    if (!audioFormat || !audioOrigin || !mime) {
      throw new Error('Missing MP4 AAC initialization');
    }
    const timestamp = sample.decodeTimestamp;
    if (
      timestamp < 0n ||
      sample.unit.duration !== audioFormat.frameDuration ||
      (audioDecodeEnd !== undefined &&
        (timestamp < audioDecodeEnd ||
          (!sample.unit.discontinuity && timestamp !== audioDecodeEnd)))
    ) {
      throw new Error('Inconsistent MP4 AAC decode time');
    }
    const decodeTime = timestamp - audioOrigin.audio;
    const duration = BigInt(sample.unit.duration);
    if (decodeTime < 0n || decodeTime + duration > 0xffffffffffffffffn) {
      throw new Error('MP4 AAC sample exceeds media timeline bounds');
    }
    const bytes = createAacMediaSegment(sample.unit, sequence, decodeTime);
    const segment: Mp4Segment = {
      mime: audioMime ?? mime,
      initialization: false,
      bytes
    };
    const output: Mp4Segment = separateTracks
      ? {
          ...segment,
          track: 'audio',
          randomAccessTime: Number(decodeTime) / audioFormat.sampleRate,
          startsRun: audioDecodeEnd === undefined || sample.unit.discontinuity
        }
      : segment;
    audioDecodeEnd = timestamp + duration;
    sequence++;
    return [output];
  };

  return { push, pushAudio, readOrigin: () => origin };
};
