import { useCallback, useLayoutEffect, useRef } from 'react';

const MAX_RETRIES = 3;
const RETRY_DELAY = 1000;

/* Bound consecutive unsuccessful starts. Reset after playback starts
 * or the user requests a different stream. Cancellation preserves the
 * budget while an automatic retry replaces its playback request.
 */
export const usePlaybackRetry = (enabled: boolean, onRetry: () => void) => {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retries = useRef(0);

  const cancel = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, []);

  const reset = useCallback(() => {
    cancel();
    retries.current = 0;
  }, [cancel]);

  const schedule = useCallback(() => {
    if (
      !enabled ||
      timer.current !== undefined ||
      retries.current >= MAX_RETRIES
    ) {
      return;
    }
    retries.current++;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      onRetry();
    }, RETRY_DELAY);
  }, [enabled, onRetry]);

  useLayoutEffect(() => cancel, [cancel, enabled, onRetry]);

  return { schedule, reset, cancel };
};
