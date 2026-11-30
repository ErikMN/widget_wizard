/* Common MP4 media origin for synchronized AVC and AAC tracks. */
import { H264_CLOCK_RATE } from '../rtsp/h264/h264Timing';
import type { H264TimedSample } from '../rtsp/h264/h264TimedSample';
import type { AacTrackSample } from '../rtsp/aac/aacTrackTiming';

export interface Mp4MediaOrigin {
  readonly video: number;
  readonly audio: bigint;
}

const floorDivide = (value: bigint, divisor: bigint): bigint => {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
};

/* The audio offset is relative to video timeline zero, in audio ticks.
 * Choose the earliest initial presentation or decode time across tracks.
 * Round down when converting to the other timescale, leaving at most
 * one tick of additional alignment error. Later samples must not precede
 * the chosen origin. The caller supplies the first sample of each track
 * and keeps the origin for the entire session.
 */
export const createMp4MediaOrigin = (
  video: Pick<H264TimedSample, 'presentationTimestamp' | 'decodeTimestamp'>,
  audio: Pick<AacTrackSample, 'decodeTimestamp'>,
  audioRate: number,
  audioOffset: bigint
): Mp4MediaOrigin => {
  if (
    !Number.isSafeInteger(video.presentationTimestamp) ||
    !Number.isSafeInteger(video.decodeTimestamp) ||
    !Number.isSafeInteger(audioRate) ||
    audioRate < 1 ||
    audio.decodeTimestamp < 0n
  ) {
    throw new Error('Invalid MP4 media origin timing');
  }

  const videoRate = BigInt(H264_CLOCK_RATE);
  const rate = BigInt(audioRate);
  const firstVideo = BigInt(
    Math.min(video.presentationTimestamp, video.decodeTimestamp)
  );
  const firstAudio = audio.decodeTimestamp + audioOffset;
  if (firstVideo * rate <= firstAudio * videoRate) {
    return {
      video: Number(firstVideo),
      audio: floorDivide(firstVideo * rate, videoRate) - audioOffset
    };
  }

  const videoOrigin = Number(floorDivide(firstAudio * videoRate, rate));
  if (!Number.isSafeInteger(videoOrigin)) {
    throw new Error('MP4 video origin exceeds integer range');
  }
  return { video: videoOrigin, audio: audio.decodeTimestamp };
};
