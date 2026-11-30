/* Start as soon as playback is possible, rather than waiting for autoplay
 * to decide that enough media has been buffered.
 */
export const startVideoOnCanPlay = (video: HTMLVideoElement): (() => void) => {
  let active = true;
  const onCanPlay = () => {
    if (!active || !video.paused) {
      return;
    }
    video.play().catch((error: unknown) => {
      if (
        active &&
        !(error instanceof DOMException && error.name === 'AbortError')
      ) {
        console.error('Video playback failed:', error);
      }
    });
  };
  video.addEventListener('canplay', onCanPlay);

  return () => {
    active = false;
    video.removeEventListener('canplay', onCanPlay);
  };
};
