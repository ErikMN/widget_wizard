/*
 * PrivacyMaskContext: Shared state and actions for the privacy mask page.
 *
 * Mask points are kept in sensor coordinates (see privacyMaskUtils.ts). The
 * canvas converts them to match the video frame size and rotation.
 *
 * After every change the mask list is read back from the camera, so the page
 * always shows what the camera actually stored.
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  ReactNode
} from 'react';
import { log } from '../../helpers/logger';
import { playSound } from '../../helpers/utils';
import newSoundUrl from '../../assets/audio/new.oga';
import trashSoundUrl from '../../assets/audio/trash.oga';
import {
  useAlertActionsContext,
  useChannelContext
} from '../context/AppContext';
import { useParameters } from '../context/ParametersContext';
import {
  MASK_COLORS,
  MaskColor,
  MaskPoint,
  MaskReferenceFrame,
  PrivacyMask,
  PrivacyMaskAppearance,
  PrivacyMaskCapabilities,
  StreamRotation
} from './privacyMaskInterfaces';
import {
  apiAddPrivacyMask,
  apiGetMosaicScaleRange,
  apiGetPrivacyMaskAppearance,
  apiGetSourceRotation,
  apiListPrivacyMasks,
  apiRemovePrivacyMask,
  apiRenamePrivacyMask,
  apiSetPrivacyMaskAppearance,
  apiSetPrivacyMaskEnabled,
  apiUpdatePrivacyMask
} from './privacyMaskApi';
import {
  MIN_MASK_CORNERS,
  createDefaultPolygon,
  generateMaskName,
  getMaxResolution,
  normalizeRotation,
  parseResolution,
  getFrameBounds,
  getVisibleBounds,
  translatePolygon
} from './privacyMaskUtils';

export const MAX_MASK_NAME_LENGTH = 64;

interface PrivacyMaskContextProps {
  /* What the camera supports (max masks, max corners) */
  capabilities: PrivacyMaskCapabilities;
  /* The camera's full image size, used for all mask coordinates */
  frame: MaskReferenceFrame | null;
  /* Rotation of the video being played */
  rotation: StreamRotation;
  rotationReady: boolean;
  appearance: PrivacyMaskAppearance;
  masks: PrivacyMask[];
  masksUnavailable: boolean;
  selectedMaskId: number | null;
  setSelectedMaskId: (id: number | null) => void;
  /* Size of the video being played, reported by the canvas */
  streamSize: { width: number; height: number } | null;
  setStreamSize: (size: { width: number; height: number } | null) => void;
  /* Keep outlines hidden until the stopped camera's mask points are loaded */
  ptzMoving: boolean;
  setPtzMoving: (moving: boolean) => void;
  ptzRefreshRequest: number;
  requestPtzRefresh: () => void;
  saving: boolean;
  listMasks: (signal?: AbortSignal) => Promise<void>;
  /* Re-read masks, rotation and mask color from the camera */
  refresh: () => Promise<void>;
  /* nameFor picks a free name, by default "Mask N" */
  addMask: (
    points?: MaskPoint[],
    nameFor?: (takenNames: string[]) => string
  ) => Promise<boolean>;
  duplicateMask: (mask: PrivacyMask) => Promise<boolean>;
  updateMaskPoints: (id: number, points: MaskPoint[]) => Promise<boolean>;
  removeMask: (id: number) => Promise<boolean>;
  removeAllMasks: () => Promise<void>;
  renameMask: (id: number, name: string) => Promise<boolean>;
  setMaskEnabled: (id: number, enabled: boolean) => Promise<boolean>;
  setAppearance: (values: {
    color?: MaskColor;
    mosaicScale?: number;
  }) => Promise<boolean>;
  validateMaskName: (name: string, id?: number) => string | null;
}

interface PrivacyMaskChannelState {
  source: number;
  masks: PrivacyMask[];
  masksUnavailable: boolean;
  reservedNames: Set<string>;
  pendingSelectName: string | null;
  mutationCounter: number;
  listRequestId: number;
  updateQueue: Map<number, Promise<unknown>>;
  addQueue: Promise<unknown>;
  appearanceQueue: Promise<unknown>;
}

const PrivacyMaskContext = createContext<PrivacyMaskContextProps | undefined>(
  undefined
);

const errorMessage = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback;

export const PrivacyMaskProvider: React.FC<{ children: ReactNode }> = ({
  children
}) => {
  /* Global context */
  const { handleOpenAlert } = useAlertActionsContext();
  const { currentChannel } = useChannelContext();
  const { parameters } = useParameters();

  /* Local state */
  const [masks, setMasks] = useState<PrivacyMask[]>([]);
  const [masksUnavailable, setMasksUnavailable] = useState(false);
  const [selectedMaskId, setSelectedMaskId] = useState<number | null>(null);
  const [ptzMoving, setPtzMovingState] = useState(false);
  const ptzViewRef = useRef({ moving: false, revision: 0 });
  const setPtzMoving = useCallback((moving: boolean) => {
    const view = ptzViewRef.current;
    if (moving && !view.moving) {
      view.revision++;
    }
    view.moving = moving;
    setPtzMovingState(moving);
  }, []);
  const [ptzRefreshRequest, setPtzRefreshRequest] = useState(0);
  const requestPtzRefresh = useCallback(() => {
    setPtzRefreshRequest((current) => current + 1);
  }, []);
  const [pendingWrites, setPendingWrites] = useState(0);
  const [streamSize, setStreamSizeState] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [color, setColor] = useState<MaskColor>('black');
  const [mosaicScale, setMosaicScale] = useState<number>(5);
  const [mosaicRange, setMosaicRange] = useState({ min: 5, max: 8 });

  /* Image settings use zero-based channel indices. View areas do not
   * necessarily have a corresponding privacy-mask image source.
   */
  const source = Math.max(0, (parseInt(currentChannel, 10) || 1) - 1);
  /* Pending writes keep their original channel's names and queues, but only
   * the active channel may publish its results to the editor.
   */
  const channelsRef = useRef(new Map<number, PrivacyMaskChannelState>());
  const channelState = useMemo<PrivacyMaskChannelState>(() => {
    let state = channelsRef.current.get(source);
    if (!state) {
      state = {
        source,
        masks: [],
        masksUnavailable: false,
        reservedNames: new Set(),
        pendingSelectName: null,
        mutationCounter: 0,
        listRequestId: 0,
        updateQueue: new Map(),
        addQueue: Promise.resolve(),
        appearanceQueue: Promise.resolve()
      };
      channelsRef.current.set(source, state);
    }
    return state;
  }, [source]);
  const activeChannelRef = useRef(channelState);
  const channelVisitRef = useRef(0);

  /* Only store a new size when it actually changed, to avoid re-renders */
  const setStreamSize = useCallback(
    (size: { width: number; height: number } | null) => {
      setStreamSizeState((current) =>
        current?.width === size?.width && current?.height === size?.height
          ? current
          : size
      );
    },
    []
  );

  /* The fallback limits are only used if the camera does not report them */
  const capabilities = useMemo<PrivacyMaskCapabilities>(
    () => ({
      supported:
        parameters?.['root.Properties.PrivacyMask.PrivacyMask'] === 'yes' &&
        parameters?.['root.Properties.PrivacyMask.Polygon'] === 'yes' &&
        Object.keys(parameters).some((key) =>
          key.startsWith(`root.Image.I${source}.Overlay.MaskWindows.`)
        ),
      maxMasks:
        parseInt(
          parameters?.['root.Properties.PrivacyMask.MaxNbrOfPrivacyMasks'] ??
            '',
          10
        ) || 32,
      maxCorners:
        parseInt(
          parameters?.['root.Properties.PrivacyMask.MaxNbrOfCorners'] ?? '',
          10
        ) || 10
    }),
    [parameters, source]
  );

  /* The camera's full image size: its largest supported resolution */
  const frame = useMemo<MaskReferenceFrame | null>(() => {
    if (!capabilities.supported) {
      return null;
    }
    const resolution =
      getMaxResolution(
        parameters?.[`root.Properties.Image.I${source}.Resolution`]
      ) ??
      getMaxResolution(parameters?.['root.Properties.Image.Resolution']) ??
      parseResolution(
        parameters?.[`root.Image.I${source}.Appearance.Resolution`]
      );
    return resolution ? { source, ...resolution } : null;
  }, [parameters, source, capabilities.supported]);

  /* Rotation of the video being played
   *
   * Most cameras rotate the image for all streams with one camera setting, and
   * then ignore the rotation chosen in the player settings. Older cameras use
   * the player setting instead.
   *
   * The camera setting can be changed outside this app, so it is read again
   * whenever the video size changes (a new stream started).
   */
  const [rotation, setRotation] = useState<StreamRotation>(0);
  const [rotationSource, setRotationSource] = useState<number | null>(null);
  const rotationSourceRef = useRef<number | null>(null);
  const rotationRequestIdRef = useRef(0);

  const refreshRotation = useCallback(async () => {
    if (!capabilities.supported || channelState !== activeChannelRef.current) {
      return;
    }
    rotationSourceRef.current = null;
    setRotationSource(null);
    const requestId = ++rotationRequestIdRef.current;
    /* Fall back to the parameters read at app start if the request fails */
    const info = (await apiGetSourceRotation(source)) ?? {
      sourceRotation:
        parameters?.[`root.ImageSource.I${source}.SourceRotation`] === 'yes',
      rotation: parameters?.[`root.ImageSource.I${source}.Rotation`] ?? '0'
    };
    if (requestId !== rotationRequestIdRef.current) {
      return;
    }
    /* Camera-wide rotation applies to every stream */
    if (info.sourceRotation) {
      setRotation(normalizeRotation(info.rotation));
      rotationSourceRef.current = source;
      setRotationSource(source);
      return;
    }
    /* Otherwise use the player setting, or the camera's default stream rotation */
    let streamRotation: unknown =
      parameters?.[`root.Image.I${source}.Appearance.Rotation`];
    try {
      const vapix = JSON.parse(window.localStorage.getItem('vapix') ?? '{}');
      if (vapix?.rotation !== undefined && vapix.rotation !== '') {
        streamRotation = vapix.rotation;
      }
    } catch {
      /* Ignore invalid stored stream settings */
    }
    setRotation(normalizeRotation(streamRotation));
    rotationSourceRef.current = source;
    setRotationSource(source);
  }, [parameters, source, channelState, capabilities.supported]);

  const streamWidth = streamSize?.width ?? 0;
  const streamHeight = streamSize?.height ?? 0;

  useEffect(() => {
    if (capabilities.supported && streamWidth > 0 && streamHeight > 0) {
      refreshRotation();
    }
  }, [capabilities.supported, refreshRotation, streamWidth, streamHeight]);

  /* Start with the mask color read at app start, until loadAppearance runs */
  useEffect(() => {
    const group = `root.Image.I${source}.Overlay.MaskWindows`;
    const paramColor = parameters?.[`${group}.Color`] as MaskColor | undefined;
    if (paramColor && MASK_COLORS.includes(paramColor)) {
      setColor(paramColor);
    }
    const paramScale = parseInt(parameters?.[`${group}.MosaicScale`] ?? '', 10);
    if (Number.isFinite(paramScale)) {
      setMosaicScale(paramScale);
    }
  }, [parameters, source]);

  /* Read the current mask color and mosaic sizes from the camera.
   * Called when the page opens rather than at app start, since this provider
   * wraps the whole app and should not cost anything on other pages.
   */
  const appearanceRequestIdRef = useRef(0);
  const loadAppearance = useCallback(async () => {
    if (!capabilities.supported || channelState !== activeChannelRef.current) {
      return;
    }
    const requestId = ++appearanceRequestIdRef.current;
    await channelState.appearanceQueue;
    if (requestId !== appearanceRequestIdRef.current) {
      return;
    }
    const [current, range] = await Promise.all([
      apiGetPrivacyMaskAppearance(source),
      apiGetMosaicScaleRange(source)
    ]);
    if (requestId !== appearanceRequestIdRef.current) {
      return;
    }
    if (current && MASK_COLORS.includes(current.color as MaskColor)) {
      setColor(current.color as MaskColor);
      setMosaicScale(current.mosaicScale);
    }
    if (range) {
      setMosaicRange(range);
    }
  }, [capabilities.supported, source, channelState]);

  const appearance = useMemo<PrivacyMaskAppearance>(
    () => ({
      color,
      mosaicScale,
      mosaicScaleMin: mosaicRange.min,
      mosaicScaleMax: mosaicRange.max
    }),
    [color, mosaicScale, mosaicRange]
  );
  const rotationReady = rotationSource === source;

  /* Select a newly added mask once it appears in the list */
  useEffect(() => {
    const pendingName = channelState.pendingSelectName;
    if (!pendingName) {
      return;
    }
    const added = masks.find((mask) => mask.name === pendingName);
    if (added) {
      channelState.pendingSelectName = null;
      setSelectedMaskId(added.id);
    }
  }, [masks, channelState]);

  /* Invalidate the previous channel before the page starts its new reads. */
  useLayoutEffect(() => {
    activeChannelRef.current = channelState;
    channelVisitRef.current++;
    rotationRequestIdRef.current++;
    rotationSourceRef.current = null;
    appearanceRequestIdRef.current++;
    setRotationSource(null);
    setMasks([]);
    setMasksUnavailable(channelState.masksUnavailable);
    setSelectedMaskId(null);
  }, [channelState]);

  /* Actions */

  /* Read the mask list from the camera */
  const listMasks = useCallback(
    async (signal?: AbortSignal) => {
      if (!frame || !capabilities.supported) {
        if (signal) {
          throw new Error('Privacy mask list is unavailable');
        }
        return;
      }
      const requestId = ++channelState.listRequestId;
      const mutationAtStart = channelState.mutationCounter;
      const visitAtStart = channelVisitRef.current;
      try {
        const list = await apiListPrivacyMasks(frame, signal);
        /* Ignore the answer if a newer list request or a change was started */
        if (
          signal?.aborted ||
          requestId !== channelState.listRequestId ||
          mutationAtStart !== channelState.mutationCounter
        ) {
          if (signal) {
            throw new DOMException(
              'Privacy mask list was superseded',
              'AbortError'
            );
          }
          return;
        }
        log('[PrivacyMask] list:', list);
        channelState.masks = list;
        channelState.masksUnavailable = false;
        /* Names now in the list no longer need to be reserved */
        list.forEach((mask) => channelState.reservedNames.delete(mask.name));
        if (
          channelState !== activeChannelRef.current ||
          visitAtStart !== channelVisitRef.current
        ) {
          if (signal) {
            throw new DOMException(
              'Privacy mask channel changed',
              'AbortError'
            );
          }
          return;
        }
        setMasks(list);
        setMasksUnavailable(false);
        setSelectedMaskId((current) =>
          current !== null && list.some((mask) => mask.id === current)
            ? current
            : null
        );
      } catch (err) {
        const active = channelState === activeChannelRef.current;
        if (
          !signal?.aborted &&
          requestId === channelState.listRequestId &&
          mutationAtStart === channelState.mutationCounter &&
          (!active || visitAtStart === channelVisitRef.current)
        ) {
          /* Do not show unconfirmed mask settings or accept edits until refreshed. */
          channelState.masksUnavailable = true;
          if (active) {
            setMasks([]);
            setMasksUnavailable(true);
            setSelectedMaskId(null);
          }
        }
        /* PTZ tracking reports its own list errors. */
        if (signal) {
          throw err;
        }
        if (
          requestId !== channelState.listRequestId ||
          !active ||
          visitAtStart !== channelVisitRef.current
        ) {
          return;
        }
        console.error('Failed to list privacy masks:', err);
        handleOpenAlert(
          errorMessage(err, 'Failed to list privacy masks'),
          'error'
        );
      }
    },
    [frame, capabilities.supported, handleOpenAlert, channelState]
  );

  const refresh = useCallback(async () => {
    await Promise.all([refreshRotation(), listMasks(), loadAppearance()]);
  }, [refreshRotation, listMasks, loadAppearance]);

  /* Send a change to the camera, show the result to the user and read the
   * mask list again. Returns true if the change succeeded.
   */
  const runMutation = useCallback(
    async (
      action: () => Promise<void>,
      failMessage: string,
      successMessage?: string
    ): Promise<boolean> => {
      if (channelState.masksUnavailable) {
        return false;
      }
      channelState.mutationCounter++;
      try {
        setPendingWrites((current) => current + 1);
        await action();
        if (successMessage) {
          handleOpenAlert(successMessage, 'success');
        }
        return true;
      } catch (err) {
        console.error(`${failMessage}:`, err);
        handleOpenAlert(`${failMessage}: ${errorMessage(err, '')}`, 'error');
        return false;
      } finally {
        channelState.mutationCounter++;
        try {
          await listMasks();
        } finally {
          setPendingWrites((current) => current - 1);
        }
      }
    },
    [channelState, handleOpenAlert, listMasks]
  );

  /* Returns an error message, or null if the name can be used */
  const validateMaskName = useCallback(
    (name: string, id?: number): string | null => {
      const trimmed = name.trim();
      if (!trimmed) {
        return 'Name is required';
      }
      if (trimmed.length > MAX_MASK_NAME_LENGTH) {
        return `Name must be at most ${MAX_MASK_NAME_LENGTH} characters`;
      }
      if (masks.some((mask) => mask.name === trimmed && mask.id !== id)) {
        return 'Name is already in use';
      }
      return null;
    },
    [masks]
  );

  /* The part of the image visible in the video being played (the whole image
   * until the video size is known). New and moved masks are kept inside it.
   */
  const visibleBounds = useMemo(
    () =>
      frame
        ? streamSize
          ? getVisibleBounds(
              frame,
              rotation,
              streamSize.width,
              streamSize.height
            )
          : getFrameBounds(frame)
        : null,
    [frame, rotation, streamSize]
  );

  /* Adds wait for each other and reserve names until the camera lists them. */
  const addMask = useCallback(
    (
      points?: MaskPoint[],
      nameFor: (takenNames: string[]) => string = generateMaskName
    ): Promise<boolean> => {
      /* A queued copy cannot reuse coordinates from before a PTZ move. */
      const view = ptzViewRef.current;
      const revision = view.revision;
      const startedWhileMoving = view.moving;
      const rotationRequestId = rotationRequestIdRef.current;
      const task = async () => {
        if (
          !frame ||
          !visibleBounds ||
          channelState.masksUnavailable ||
          !rotationReady ||
          rotationSourceRef.current !== source ||
          rotationRequestId !== rotationRequestIdRef.current ||
          channelState !== activeChannelRef.current
        ) {
          return false;
        }
        if (startedWhileMoving || view.moving || revision !== view.revision) {
          handleOpenAlert(
            'Mask positions changed. Wait for them to refresh before adding',
            'warning'
          );
          return false;
        }
        /* Decide the name only now, when earlier adds have finished */
        const reserved = channelState.reservedNames;
        const takenNames = [
          ...channelState.masks.map((mask) => mask.name),
          ...reserved
        ];
        if (takenNames.length >= capabilities.maxMasks) {
          handleOpenAlert(
            `Maximum number of privacy masks (${capabilities.maxMasks}) reached`,
            'warning'
          );
          return false;
        }
        const maskName = nameFor(takenNames);
        const maskPoints = points ?? createDefaultPolygon(visibleBounds);
        reserved.add(maskName);
        const ok = await runMutation(
          () => apiAddPrivacyMask(frame, maskName, maskPoints),
          'Failed to add privacy mask',
          `Added privacy mask "${maskName}"`
        );
        if (ok) {
          playSound(newSoundUrl);
          channelState.pendingSelectName = maskName;
        } else {
          reserved.delete(maskName);
        }
        return ok;
      };
      /* Run after the previous add, even if that one failed */
      const next = channelState.addQueue.catch(() => undefined).then(task);
      channelState.addQueue = next;
      return next;
    },
    [
      frame,
      visibleBounds,
      rotationReady,
      capabilities.maxMasks,
      handleOpenAlert,
      runMutation,
      channelState
    ]
  );

  /* Add a copy of a mask, slightly moved so both are visible */
  const duplicateMask = useCallback(
    async (mask: PrivacyMask) => {
      if (!frame || !visibleBounds) {
        return false;
      }
      const offset = Math.round(Math.min(frame.width, frame.height) * 0.03);
      return addMask(
        translatePolygon(mask.points, offset, offset, visibleBounds),
        (takenNames) => {
          for (let i = 1; ; i++) {
            const suffix = i === 1 ? ' copy' : ` copy ${i}`;
            const name =
              mask.name.slice(0, MAX_MASK_NAME_LENGTH - suffix.length) + suffix;
            if (!takenNames.includes(name)) {
              return name;
            }
          }
        }
      );
    },
    [frame, visibleBounds, addMask]
  );

  /* Run changes to the same mask one after another, in the order they were
   * made, even if an earlier one failed.
   */
  const enqueueForMask = useCallback(
    (id: number, task: () => Promise<boolean>): Promise<boolean> => {
      const previous = channelState.updateQueue.get(id) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(task);
      channelState.updateQueue.set(id, next);
      const cleanup = () => {
        if (channelState.updateQueue.get(id) === next) {
          channelState.updateQueue.delete(id);
        }
      };
      void next.then(cleanup, cleanup);
      return next;
    },
    [channelState]
  );

  /* The camera identifies masks by name, and a rename may have finished
   * while a change was waiting its turn. Look the name up when it is needed.
   */
  const currentMaskName = useCallback(
    (id: number): string | null =>
      channelState.masks.find((m) => m.id === id)?.name ?? null,
    [channelState]
  );
  const warnMissingMask = useCallback(
    () =>
      handleOpenAlert(
        'Privacy mask no longer exists. Refresh the mask list before editing.',
        'warning'
      ),
    [handleOpenAlert]
  );

  /* Change the shape or position of a mask */
  const updateMaskPoints = useCallback(
    async (id: number, points: MaskPoint[]) => {
      const mask = masks.find((m) => m.id === id);
      const view = ptzViewRef.current;
      const revision = view.revision;
      if (!frame || !mask || view.moving) {
        return false;
      }
      if (
        points.length < MIN_MASK_CORNERS ||
        points.length > capabilities.maxCorners
      ) {
        handleOpenAlert(
          `A mask needs ${MIN_MASK_CORNERS}-${capabilities.maxCorners} corners`,
          'warning'
        );
        return false;
      }
      /* PTZ masks can have corners outside the current view.
       * Keep their coordinates so editing a visible corner does not clip the mask.
       */
      /* Show the new shape right away instead of waiting for the camera, so
       * the mask does not jump back while saving. If saving fails, the list
       * read afterwards restores the camera's version.
       */
      setMasks((current) =>
        current.map((m) => (m.id === id ? { ...m, points } : m))
      );
      return enqueueForMask(id, async () => {
        if (view.moving || revision !== view.revision) {
          handleOpenAlert(
            'Mask positions changed. Wait for them to refresh before editing',
            'warning'
          );
          return false;
        }
        const name = currentMaskName(id);
        if (!name) {
          warnMissingMask();
          return false;
        }
        return runMutation(
          () => apiUpdatePrivacyMask(frame, name, points),
          'Failed to update privacy mask'
        );
      });
    },
    [
      frame,
      masks,
      capabilities.maxCorners,
      handleOpenAlert,
      runMutation,
      enqueueForMask,
      currentMaskName,
      warnMissingMask
    ]
  );

  /* Remove one mask, after any changes to it still waiting to be sent */
  const removeMask = useCallback(
    async (id: number) => {
      const mask = masks.find((m) => m.id === id);
      if (!mask) {
        return false;
      }
      const ok = await enqueueForMask(id, async () => {
        const name = currentMaskName(id);
        if (!name) {
          warnMissingMask();
          return false;
        }
        return runMutation(
          () => apiRemovePrivacyMask(channelState.source, name),
          'Failed to remove privacy mask',
          `Removed privacy mask "${name}"`
        );
      });
      if (ok) {
        playSound(trashSoundUrl);
        if (channelState === activeChannelRef.current) {
          setSelectedMaskId((current) => (current === id ? null : current));
        }
      }
      return ok;
    },
    [
      masks,
      runMutation,
      enqueueForMask,
      currentMaskName,
      warnMissingMask,
      channelState
    ]
  );

  /* Remove all masks one by one (the camera has no "remove all" request) */
  const removeAllMasks = useCallback(async () => {
    if (masks.length === 0) {
      return;
    }
    const ok = await runMutation(
      async () => {
        /* Reserve every mask's place in its queue before waiting for any. */
        let previous = Promise.resolve(true);
        const removals = masks.map((mask) => {
          const preceding = previous;
          previous = enqueueForMask(mask.id, async () => {
            await preceding;
            const name = currentMaskName(mask.id);
            if (name) {
              await apiRemovePrivacyMask(channelState.source, name);
            }
            return true;
          });
          return previous;
        });
        const results = await Promise.allSettled(removals);
        const failed = results.find((result) => result.status === 'rejected');
        if (failed?.status === 'rejected') {
          throw failed.reason;
        }
      },
      'Failed to remove all privacy masks',
      'Removed all privacy masks'
    );
    if (ok) {
      playSound(trashSoundUrl);
      if (channelState === activeChannelRef.current) {
        setSelectedMaskId(null);
      }
    }
  }, [masks, runMutation, channelState, enqueueForMask, currentMaskName]);

  /* Rename a mask. Waits for earlier changes to the same mask. */
  const renameMask = useCallback(
    async (id: number, name: string) => {
      const mask = masks.find((m) => m.id === id);
      const trimmed = name.trim();
      if (!mask || mask.name === trimmed) {
        return false;
      }
      const validationError = validateMaskName(trimmed, id);
      if (validationError) {
        handleOpenAlert(validationError, 'warning');
        return false;
      }
      return enqueueForMask(id, async () => {
        if (!currentMaskName(id)) {
          warnMissingMask();
          return false;
        }
        const ok = await runMutation(async () => {
          await apiRenamePrivacyMask(channelState.source, id, trimmed);
          channelState.masks = channelState.masks.map((current) =>
            current.id === id ? { ...current, name: trimmed } : current
          );
          if (channelState === activeChannelRef.current) {
            setMasks((current) =>
              current.map((item) =>
                item.id === id ? { ...item, name: trimmed } : item
              )
            );
          }
        }, 'Failed to rename privacy mask');
        return ok;
      });
    },
    [
      masks,
      channelState,
      validateMaskName,
      handleOpenAlert,
      runMutation,
      enqueueForMask,
      currentMaskName,
      warnMissingMask
    ]
  );

  /* Turn a mask on or off without removing it */
  const setMaskEnabled = useCallback(
    async (id: number, enabled: boolean) => {
      if (channelState.masksUnavailable) {
        return false;
      }
      /* Update the switch right away and confirm it with the next list read */
      setMasks((current) =>
        current.map((m) => (m.id === id ? { ...m, enabled } : m))
      );
      return enqueueForMask(id, async () => {
        if (!channelState.masks.some((mask) => mask.id === id)) {
          warnMissingMask();
          return false;
        }
        return runMutation(
          () => apiSetPrivacyMaskEnabled(channelState.source, id, enabled),
          `Failed to ${enabled ? 'enable' : 'disable'} privacy mask`
        );
      });
    },
    [channelState, runMutation, enqueueForMask, warnMissingMask]
  );

  /* Change the color or mosaic size, which applies to all masks */
  const setAppearance = useCallback(
    (values: { color?: MaskColor; mosaicScale?: number }): Promise<boolean> => {
      if (channelState.masksUnavailable) {
        return Promise.resolve(false);
      }
      if (channelState === activeChannelRef.current) {
        appearanceRequestIdRef.current++;
      }
      const task = async () => {
        if (channelState.masksUnavailable) {
          return false;
        }
        try {
          setPendingWrites((current) => current + 1);
          await apiSetPrivacyMaskAppearance(source, values);
          if (channelState === activeChannelRef.current) {
            if (values.color !== undefined) {
              setColor(values.color);
            }
            if (values.mosaicScale !== undefined) {
              setMosaicScale(values.mosaicScale);
            }
          }
          return true;
        } catch (err) {
          console.error('Failed to update mask appearance:', err);
          handleOpenAlert(
            `Failed to update mask appearance: ${errorMessage(err, '')}`,
            'error'
          );
          return false;
        } finally {
          setPendingWrites((current) => current - 1);
        }
      };
      const next = channelState.appearanceQueue
        .catch(() => undefined)
        .then(task);
      channelState.appearanceQueue = next;
      return next;
    },
    [source, handleOpenAlert, channelState]
  );

  const value = useMemo(
    () => ({
      capabilities,
      frame,
      rotation,
      rotationReady,
      appearance,
      masks,
      masksUnavailable,
      selectedMaskId,
      setSelectedMaskId,
      streamSize,
      setStreamSize,
      ptzMoving,
      setPtzMoving,
      ptzRefreshRequest,
      requestPtzRefresh,
      saving: pendingWrites > 0,
      listMasks,
      refresh,
      addMask,
      duplicateMask,
      updateMaskPoints,
      removeMask,
      removeAllMasks,
      renameMask,
      setMaskEnabled,
      setAppearance,
      validateMaskName
    }),
    [
      capabilities,
      frame,
      rotation,
      rotationReady,
      appearance,
      masks,
      masksUnavailable,
      selectedMaskId,
      streamSize,
      setStreamSize,
      ptzMoving,
      setPtzMoving,
      ptzRefreshRequest,
      requestPtzRefresh,
      pendingWrites,
      listMasks,
      refresh,
      addMask,
      duplicateMask,
      updateMaskPoints,
      removeMask,
      removeAllMasks,
      renameMask,
      setMaskEnabled,
      setAppearance,
      validateMaskName
    ]
  );

  return (
    <PrivacyMaskContext.Provider value={value}>
      {children}
    </PrivacyMaskContext.Provider>
  );
};

export const usePrivacyMaskContext = (): PrivacyMaskContextProps => {
  const context = useContext(PrivacyMaskContext);
  if (!context) {
    throw new Error(
      'usePrivacyMaskContext must be used within a PrivacyMaskProvider'
    );
  }
  return context;
};
