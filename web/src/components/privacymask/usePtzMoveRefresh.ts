import { useEffect, useRef } from 'react';
import {
  confirmPtzStopped,
  subscribePtzMovement
} from '../../helpers/ptzControl';
import { apiGetPtzPosition, PtzPosition } from './privacyMaskApi';
import { subscribeCameraPtzEvents } from './ptzEvents';

const SETTLE_INTERVAL_MS = 100;
const MAX_POSITION_READS = 5;
const REQUEST_TIMEOUT_MS = 5000;
const SUPERSEDED_RETRY_MS = 100;
const MAX_SUPERSEDED_RETRIES = 5;

interface UsePtzMoveRefreshOptions {
  enabled: boolean;
  channel: string;
  retryRequest?: number;
  refresh: (signal: AbortSignal) => Promise<void>;
  onError: (message: string) => void;
  onMovingChange: (moving: boolean) => void;
}

/* Local controls hide mask outlines immediately. Camera events detect movement
 * from other clients. Mask points are reloaded after the camera stops.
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
    let localMoving = false;
    let localStartedWhileClean = false;
    let cameraMovedDuringLocalControl = false;
    let cameraMoving: boolean | null = null;
    let cameraWasObservedMoving = false;
    let needsRefresh = true;
    let needsPosition = false;
    let timer: number | undefined;
    let timeout: number | undefined;
    let supersededRetries = 0;
    let controller: AbortController | undefined;

    const cancel = () => {
      window.clearTimeout(timer);
      window.clearTimeout(timeout);
      controller?.abort();
      controller = undefined;
    };

    const refreshStoppedView = () => {
      if (
        stopped ||
        localMoving ||
        cameraMoving !== false ||
        !needsRefresh ||
        document.hidden ||
        controller
      ) {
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
          if (needsPosition) {
            const position = await apiGetPtzPosition(channel, request.signal);
            request.signal.throwIfAborted();
            reads++;
            if (
              !previous ||
              position.pan !== previous.pan ||
              position.tilt !== previous.tilt ||
              position.zoom !== previous.zoom
            ) {
              if (reads >= MAX_POSITION_READS) {
                throw new Error('The camera did not settle after the PTZ stop');
              }
              previous = position;
              timer = window.setTimeout(readPosition, SETTLE_INTERVAL_MS);
              return;
            }
          }
          await refresh(request.signal);
          request.signal.throwIfAborted();
          needsRefresh = false;
          needsPosition = false;
          supersededRetries = 0;
          cancel();
          onMovingChange(false);
        } catch (error) {
          if (stopped || controller !== request) {
            return;
          }
          cancel();
          if (
            error instanceof DOMException &&
            error.name === 'AbortError' &&
            supersededRetries < MAX_SUPERSEDED_RETRIES
          ) {
            supersededRetries++;
            timer = window.setTimeout(refreshStoppedView, SUPERSEDED_RETRY_MS);
            return;
          }
          console.error('Privacy mask PTZ refresh failed:', error);
          onError(
            error instanceof Error ? error.message : 'PTZ refresh failed'
          );
        }
      };

      void readPosition();
    };

    onMovingChange(true);

    const unsubscribe = subscribePtzMovement(
      channel,
      (active, error, startCommand) => {
        if (startCommand && cameraMoving === null) {
          cameraWasObservedMoving = false;
        }
        const wasLocalMoving = localMoving;
        if (active && !localMoving) {
          localStartedWhileClean = !needsRefresh;
          cameraMovedDuringLocalControl = false;
        }
        localMoving = active;
        if (error) {
          if (
            wasLocalMoving &&
            !localMoving &&
            cameraMoving === false &&
            localStartedWhileClean &&
            !cameraMovedDuringLocalControl
          ) {
            needsRefresh = false;
            needsPosition = false;
            onMovingChange(false);
          } else {
            refreshStoppedView();
          }
          onError(error.message);
          return;
        }
        if (localMoving) {
          needsRefresh = true;
          needsPosition = true;
          cancel();
          onMovingChange(true);
        } else {
          refreshStoppedView();
        }
      }
    );

    const unsubscribeEvents = subscribeCameraPtzEvents(
      channel,
      (moving) => {
        const previous = cameraMoving;
        cameraMoving = moving;
        if (moving) {
          cameraWasObservedMoving = true;
        } else if (cameraWasObservedMoving) {
          cameraWasObservedMoving = false;
          confirmPtzStopped(channel);
        }
        if (moving) {
          if (localMoving) {
            cameraMovedDuringLocalControl = true;
          }
          needsRefresh = true;
          needsPosition = true;
          cancel();
          onMovingChange(true);
        } else if (previous !== false) {
          refreshStoppedView();
        }
      },
      (error) => {
        cameraMoving = null;
        localStartedWhileClean = false;
        needsRefresh = true;
        needsPosition = true;
        cancel();
        onMovingChange(true);
        onError(error.message);
      }
    );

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
      unsubscribeEvents();
      cancel();
      onMovingChange(false);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [enabled, channel, refresh, onError, onMovingChange]);

  useEffect(() => {
    retryRef.current?.();
  }, [retryRequest]);
};
