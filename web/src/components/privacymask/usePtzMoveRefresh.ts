import { useEffect, useRef } from 'react';
import { subscribePtzMovement } from '../../helpers/ptzControl';
import { apiGetPtzPosition, PtzPosition } from './privacyMaskApi';

const SETTLE_INTERVAL_MS = 100;
const MAX_POSITION_READS = 5;
const REQUEST_TIMEOUT_MS = 5000;

interface UsePtzMoveRefreshOptions {
  enabled: boolean;
  channel: string;
  retryRequest?: number;
  refresh: (signal: AbortSignal) => Promise<void>;
  onError: (message: string) => void;
  onMovingChange: (moving: boolean) => void;
}

/* Local controls hide the editor immediately. Only after a stop reply do we
 * check that the camera has settled and load its final mask points.
 */
export const usePtzMoveRefresh = ({
  enabled,
  channel,
  retryRequest,
  refresh,
  onError,
  onMovingChange
}: UsePtzMoveRefreshOptions): void => {
  const retryRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) {
      onMovingChange(false);
      return;
    }

    let stopped = false;
    let moving = false;
    let needsRefresh = false;
    let timer: number | undefined;
    let timeout: number | undefined;
    let controller: AbortController | undefined;

    const cancel = () => {
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
      controller?.abort();
      controller = undefined;
    };

    const refreshStoppedView = () => {
      if (stopped || moving || !needsRefresh || document.hidden || controller) {
        return;
      }
      const request = new AbortController();
      controller = request;
      timeout = window.setTimeout(
        () => request.abort(new Error('PTZ position refresh timed out')),
        REQUEST_TIMEOUT_MS
      );
      let previous: PtzPosition | null = null;
      let reads = 0;

      const readPosition = async () => {
        try {
          const position = await apiGetPtzPosition(channel, request.signal);
          request.signal.throwIfAborted();
          reads++;
          if (
            previous &&
            position.pan === previous.pan &&
            position.tilt === previous.tilt &&
            position.zoom === previous.zoom
          ) {
            await refresh(request.signal);
            request.signal.throwIfAborted();
            needsRefresh = false;
            cancel();
            onMovingChange(false);
          } else {
            if (reads >= MAX_POSITION_READS) {
              throw new Error('The camera did not settle after the PTZ stop');
            }
            previous = position;
            timer = window.setTimeout(readPosition, SETTLE_INTERVAL_MS);
          }
        } catch (error) {
          if (stopped || controller !== request) {
            return;
          }
          cancel();
          console.error('Privacy mask PTZ refresh failed:', error);
          onError(
            error instanceof Error ? error.message : 'PTZ refresh failed'
          );
        }
      };

      void readPosition();
    };

    const unsubscribe = subscribePtzMovement(channel, (active, error) => {
      moving = active;
      if (error) {
        cancel();
        needsRefresh = moving;
        onMovingChange(moving);
        onError(error.message);
        return;
      }
      if (moving) {
        needsRefresh = true;
        cancel();
        onMovingChange(true);
      } else {
        refreshStoppedView();
      }
    });

    retryRef.current = refreshStoppedView;

    const handleVisibility = () => {
      if (document.hidden) {
        cancel();
      } else {
        refreshStoppedView();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      stopped = true;
      retryRef.current = null;
      unsubscribe();
      cancel();
      onMovingChange(false);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [enabled, channel, refresh, onError, onMovingChange]);

  useEffect(() => {
    retryRef.current?.();
  }, [retryRequest]);
};
