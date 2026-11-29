/* HTTP MP4 playback
 *
 * Read fragmented MP4 from the device and append it to a MediaSource for
 * browser decoding. Keep the buffer small by removing played media and
 * slowing reads when enough video is available ahead of the playhead.
 *
 * Each stream owns its request, media source and cancellation. The caller
 * is notified when playback ends or fails and decides whether to reconnect.
 */
/* Keep ten seconds of played media and limit how far reading can run ahead. */
const BUFFER_BEHIND = 10;
const BUFFER_AHEAD = 10;
const QUOTA_BUFFER_BEHIND = 5;
const PROGRESS_TIMEOUT = 30000;

const waitForEvent = (
  target: EventTarget,
  event: string,
  signal: AbortSignal,
  operation?: () => void
): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }

    const cleanup = () => {
      target.removeEventListener(event, onEvent);
      target.removeEventListener('error', onError);
      target.removeEventListener('abort', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(`Media operation failed while waiting for ${event}`));
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };

    target.addEventListener(event, onEvent);
    target.addEventListener('error', onError);
    target.addEventListener('abort', onError);
    signal.addEventListener('abort', onAbort);
    try {
      operation?.();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });

const bufferAhead = (buffered: TimeRanges, time: number): number => {
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= time && time < buffered.end(i)) {
      return buffered.end(i) - time;
    }
  }
  return 0;
};

/* Own one HTTP request and its MediaSource for the lifetime of the stream. */
export const startHttpMp4Stream = (
  video: HTMLVideoElement,
  src: string,
  onEnded: (retry: boolean) => void,
  metrics?: {
    readonly onMime: (mime: string) => void;
    readonly onBytes: (bytes: number) => void;
  }
): (() => void) => {
  const controller = new AbortController();
  const { signal } = controller;
  let mediaSource: MediaSource | undefined;
  let objectUrl: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastTime = video.currentTime;
  let completed = false;

  const revokeUrl = () => {
    if (objectUrl !== undefined) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = undefined;
    }
  };

  const stop = () => {
    if (signal.aborted) {
      return;
    }
    clearTimeout(timer);
    controller.abort();
    video.removeEventListener('timeupdate', progress);
    video.removeEventListener('error', onVideoError);
    mediaSource?.removeEventListener('sourceclose', onSourceClose);
    video.pause();
    video.removeAttribute('src');
    video.load();
    revokeUrl();
  };

  const fail = (error: unknown, retry = false) => {
    if (!signal.aborted && !completed) {
      console.error('HTTP MP4 playback failed:', error);
      stop();
      onEnded(retry);
    }
  };
  const onVideoError = () => fail(video.error);
  const onSourceClose = () => fail(new Error('MediaSource closed'));
  const armDeadline = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => fail(new Error('HTTP MP4 playback did not advance'), true),
      PROGRESS_TIMEOUT
    );
  };
  const progress = () => {
    if (!completed && video.currentTime > lastTime) {
      lastTime = video.currentTime;
      armDeadline();
    }
  };
  video.addEventListener('error', onVideoError);
  video.addEventListener('timeupdate', progress);

  const run = async () => {
    if (typeof MediaSource === 'undefined') {
      throw new Error('MediaSource is unavailable');
    }
    let response: Response;
    try {
      response = await fetch(src, { credentials: 'include', signal });
    } catch (error) {
      fail(error, true);
      return;
    }
    signal.throwIfAborted();
    if (!response.ok || !response.body) {
      throw new Error(`HTTP MP4 request failed (${response.status})`);
    }

    const mime = response.headers.get('Content-Type');
    if (
      !mime ||
      mime.split(';')[0].trim().toLowerCase() !== 'video/mp4' ||
      !MediaSource.isTypeSupported(mime)
    ) {
      throw new Error(`Unsupported HTTP MP4 media type: ${mime}`);
    }

    metrics?.onMime(mime);
    const reader = response.body.getReader();
    try {
      const source = new MediaSource();
      mediaSource = source;
      source.addEventListener('sourceclose', onSourceClose);
      const url = URL.createObjectURL(source);
      objectUrl = url;
      await waitForEvent(source, 'sourceopen', signal, () => {
        video.src = url;
      });
      revokeUrl();
      signal.throwIfAborted();
      const buffer = source.addSourceBuffer(mime);

      while (!signal.aborted) {
        /* Do not accumulate media indefinitely if playback cannot keep up. */
        while (bufferAhead(buffer.buffered, video.currentTime) > BUFFER_AHEAD) {
          await waitForEvent(video, 'timeupdate', signal);
          signal.throwIfAborted();
        }

        const removeUntil = video.currentTime - BUFFER_BEHIND;
        if (
          buffer.buffered.length &&
          removeUntil - buffer.buffered.start(0) >= 1
        ) {
          await waitForEvent(buffer, 'updateend', signal, () => {
            buffer.remove(0, removeUntil);
          });
        }

        signal.throwIfAborted();
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (error) {
          if (!signal.aborted) {
            fail(error, true);
          }
          return;
        }
        signal.throwIfAborted();
        if (chunk.done) {
          source.endOfStream();
          completed = true;
          clearTimeout(timer);
          video.removeEventListener('timeupdate', progress);
          onEnded(true);
          return;
        }
        if (chunk.value.byteLength > 0) {
          metrics?.onBytes(chunk.value.byteLength);
          const append = () =>
            waitForEvent(buffer, 'updateend', signal, () => {
              buffer.appendBuffer(chunk.value);
            });
          try {
            await append();
          } catch (error) {
            signal.throwIfAborted();
            const reclaimUntil = video.currentTime - QUOTA_BUFFER_BEHIND;
            if (
              !(error instanceof DOMException) ||
              error.name !== 'QuotaExceededError' ||
              !buffer.buffered.length ||
              reclaimUntil <= buffer.buffered.start(0)
            ) {
              throw error;
            }

            /* Reclaim older played media once before retrying the same chunk. */
            await waitForEvent(buffer, 'updateend', signal, () => {
              buffer.remove(0, reclaimUntil);
            });
            await append();
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  };

  armDeadline();
  run().catch(fail);
  return stop;
};
