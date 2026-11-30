import type { StreamMetrics } from './types';

/* Only count playable media in the range containing the current position. */
export const readBufferAhead = (video: HTMLMediaElement): number => {
  const buffered = video.buffered;
  const currentTime = video.currentTime;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime < buffered.end(i)) {
      return buffered.end(i) - currentTime;
    }
  }
  return 0;
};

/* Measure browser playback independently of the encoded stream.
 * Times are seconds. Startup is measured until the first playback report.
 */
export const createPlaybackMetrics = (now = () => performance.now()) => {
  const started = now();
  let playingAt: number | undefined;
  let video: HTMLVideoElement | undefined;
  let previous: { time: number; total: number; dropped: number } | undefined;

  const markPlaying = (element: HTMLVideoElement | undefined) => {
    if (playingAt === undefined) {
      playingAt = now();
      video = element;
    }
  };

  const read = (): StreamMetrics => {
    if (playingAt === undefined) {
      return {};
    }

    const time = now();
    const timing = {
      startupTime: (playingAt - started) / 1000,
      uptime: (time - playingAt) / 1000
    };
    if (!video) {
      return timing;
    }

    const bufferAhead = readBufferAhead(video);

    if (typeof video.getVideoPlaybackQuality !== 'function') {
      return { ...timing, bufferAhead };
    }

    const { totalVideoFrames, droppedVideoFrames } =
      video.getVideoPlaybackQuality();
    if (
      !Number.isSafeInteger(totalVideoFrames) ||
      totalVideoFrames < 0 ||
      !Number.isSafeInteger(droppedVideoFrames) ||
      droppedVideoFrames < 0 ||
      droppedVideoFrames > totalVideoFrames
    ) {
      previous = undefined;
      return { ...timing, bufferAhead };
    }
    let playbackFrameRate: number | undefined;
    if (
      previous &&
      time > previous.time &&
      totalVideoFrames >= previous.total &&
      droppedVideoFrames >= previous.dropped
    ) {
      const presented =
        totalVideoFrames -
        previous.total -
        (droppedVideoFrames - previous.dropped);
      if (presented >= 0) {
        playbackFrameRate = (presented * 1000) / (time - previous.time);
      }
    }
    previous = { time, total: totalVideoFrames, dropped: droppedVideoFrames };

    return {
      ...timing,
      bufferAhead,
      totalFrames: totalVideoFrames,
      droppedFrames: droppedVideoFrames,
      droppedFramePercent:
        totalVideoFrames > 0
          ? (droppedVideoFrames * 100) / totalVideoFrames
          : undefined,
      playbackFrameRate
    };
  };

  return { markPlaying, read };
};
