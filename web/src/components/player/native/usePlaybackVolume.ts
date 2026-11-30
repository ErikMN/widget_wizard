import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useLocalStorage } from '../../../helpers/hooks';

/* Keep user volume and mute preferences separate from autoplay restrictions. */
export const usePlaybackVolume = (
  video: HTMLVideoElement | undefined,
  preferredVolume: number | undefined,
  saveVolume: (value: number) => void
) => {
  const activeAttempt = useRef<
    | {
        readonly video: HTMLVideoElement;
        readonly volume: number;
        readonly muted: boolean;
      }
    | undefined
  >(undefined);
  const [blockedVideo, setBlockedVideo] = useState<HTMLVideoElement>();
  const [savedMute, setSavedMute] = useLocalStorage('streamMuted', false) as [
    unknown,
    (value: boolean) => void
  ];
  const preferredMuted = savedMute === true || preferredVolume === 0;

  const applyVolume = useCallback(
    (value: number, muted: boolean) => {
      if (!video) {
        return;
      }
      const attempt = { video, volume: value, muted };
      activeAttempt.current = attempt;
      setBlockedVideo(undefined);
      video.volume = value;
      video.muted = muted;

      const reportError = (error: unknown) => {
        if (
          activeAttempt.current === attempt &&
          !(error instanceof DOMException && error.name === 'AbortError')
        ) {
          console.error('Video playback failed:', error);
        }
      };

      video.play().catch((error: unknown) => {
        if (activeAttempt.current !== attempt) {
          return;
        }
        if (
          !muted &&
          error instanceof DOMException &&
          error.name === 'NotAllowedError'
        ) {
          /* Unmuting a video without user activation can pause playback.
           * Resume muted without overwriting the user's preference.
           */
          video.muted = true;
          setBlockedVideo(video);
          video.play().catch(reportError);
        } else {
          reportError(error);
        }
      });
    },
    [video]
  );

  /* Ignore pending play results after the stream is replaced or stopped. */
  useLayoutEffect(() => {
    setBlockedVideo(undefined);
    return () => {
      activeAttempt.current = undefined;
    };
  }, [video]);

  useLayoutEffect(() => {
    const current = activeAttempt.current;
    if (
      video &&
      preferredVolume !== undefined &&
      (current?.video !== video ||
        current.volume !== preferredVolume ||
        current.muted !== preferredMuted)
    ) {
      applyVolume(preferredVolume, preferredMuted);
    }
  }, [video, preferredVolume, preferredMuted, applyVolume]);

  const setVolume = useCallback(
    (value: number) => {
      if (!video || !Number.isFinite(value) || value < 0 || value > 1) {
        return;
      }
      saveVolume(value);
      setSavedMute(false);
      /* Attempt unmuting during the slider interaction, not in an effect. */
      applyVolume(value, value === 0);
    },
    [video, saveVolume, setSavedMute, applyVolume]
  );

  const audioBlocked = video !== undefined && blockedVideo === video;
  const muted = preferredMuted || audioBlocked;
  const toggleMute = useCallback(() => {
    if (!video || preferredVolume === undefined) {
      return;
    }

    if (muted) {
      /* With the slider at zero there is no audible level to restore. */
      const value = preferredVolume === 0 ? 1 : preferredVolume;
      if (value !== preferredVolume) {
        saveVolume(value);
      }
      setSavedMute(false);
      applyVolume(value, false);
    } else {
      setSavedMute(true);
      applyVolume(preferredVolume, true);
    }
  }, [video, preferredVolume, muted, saveVolume, setSavedMute, applyVolume]);

  return {
    volume: video ? preferredVolume : undefined,
    muted,
    audioBlocked,
    toggleMute,
    setVolume
  };
};
