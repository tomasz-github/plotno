import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowLeft,
  Compass,
  Crosshair,
  Hand,
  Lock,
  Move,
  Paintbrush,
  Undo2,
  Unlock,
} from 'lucide-react';
import type { NormalizedPoint, SensorMode } from '../../shared/types';
import { BRUSH_SIZES, clamp01, PIGMENT_PALETTE } from '../../shared/types';
import { useRoomSocket } from '../hooks/useRoomSocket';
import { buildNormalizedSvgPath, fitAspectBox } from '../lib/formatters';
import {
  computeTiltTarget,
  createMotionState,
  smoothStepCursor,
  stepAccelerometerMotion,
} from '../lib/motionPhysics';
import type { MotionState, TiltReading } from '../lib/motionPhysics';

interface MobileControllerViewProps {
  roomId: string;
  onBackToHost?: () => void;
}

type PermissionState = 'unknown' | 'granted' | 'denied' | 'unsupported';

interface MotionPermissionEvent {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

interface GenericSensorLike {
  x?: number | null;
  y?: number | null;
  z?: number | null;
  quaternion?: number[] | null;
  start: () => void;
  stop: () => void;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

type GenericSensorCtor = new (options?: { frequency?: number; referenceFrame?: 'device' | 'screen' }) => GenericSensorLike;

function quaternionToBetaGamma(q: number[]): TiltReading {
  const [x, y, z, w] = q;
  // Convert unit quaternion to pitch (beta) and roll (gamma) in degrees
  const sinp = 2 * (w * x - y * z);
  const beta = Math.abs(sinp) >= 1 ? Math.sign(sinp) * 90 : (Math.asin(sinp) * 180) / Math.PI;
  const sinrCosp = 2 * (w * y + z * x);
  const cosrCosp = 1 - 2 * (x * x + y * y);
  const gamma = (Math.atan2(sinrCosp, cosrCosp) * 180) / Math.PI;
  return { beta, gamma };
}

const NAME_STORAGE_KEY = 'ruchome_plotno_user_name';
const COLOR_STORAGE_KEY = 'ruchome_plotno_user_color';

function triggerHaptic(ms = 14): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(ms);
    }
  } catch {
    // Ignore unsupported vibration APIs
  }
}

export function MobileControllerView({ roomId, onBackToHost }: MobileControllerViewProps) {
  const [name, setName] = useState<string>(() => {
    try {
      return localStorage.getItem(NAME_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [color, setColor] = useState<string>(() => {
    try {
      return localStorage.getItem(COLOR_STORAGE_KEY) || PIGMENT_PALETTE[1].hex;
    } catch {
      return PIGMENT_PALETTE[1].hex;
    }
  });
  const [size, setSize] = useState<number>(BRUSH_SIZES[1].value);
  const [joined, setJoined] = useState<boolean>(false);
  const [sensorMode, setSensorMode] = useState<SensorMode>('tilt');
  const [permissionState, setPermissionState] = useState<PermissionState>('unknown');
  const [orientationDataSeen, setOrientationDataSeen] = useState<boolean>(false);
  const [motionDataSeen, setMotionDataSeen] = useState<boolean>(false);
  const [sensorTimedOut, setSensorTimedOut] = useState<boolean>(false);
  const [sensorRetryNonce, setSensorRetryNonce] = useState<number>(0);
  const [browserPermBlocked, setBrowserPermBlocked] = useState<boolean>(false);
  const [sensorError, setSensorError] = useState<string>('');
  const [isCheckingSensors, setIsCheckingSensors] = useState<boolean>(false);
  const [sensitivity, setSensitivity] = useState<number>(1.35);
  const [lockMode, setLockMode] = useState<boolean>(false);
  const [isDrawing, setIsDrawing] = useState<boolean>(false);
  const [cursorUi, setCursorUi] = useState<NormalizedPoint>({ x: 0.5, y: 0.5 });
  const [miniTrailPath, setMiniTrailPath] = useState<string>('');

  const cursorRef = useRef<NormalizedPoint>({ x: 0.5, y: 0.5 });
  const isDrawingRef = useRef<boolean>(false);
  const activeStrokeIdRef = useRef<string | null>(null);
  const lastLocalStrokeIdRef = useRef<string | null>(null);
  const pendingPointsRef = useRef<NormalizedPoint[]>([]);
  const colorRef = useRef<string>(color);
  const sizeRef = useRef<number>(size);
  const sensitivityRef = useRef<number>(sensitivity);
  const sensorModeRef = useRef<SensorMode>(sensorMode);

  // Calibrated motion & orientation tracking
  const neutralTiltRef = useRef<TiltReading | null>(null);
  const latestTiltRef = useRef<TiltReading | null>(null);
  const lastOrientationTsRef = useRef<number | null>(null);
  const motionStateRef = useRef<MotionState>(createMotionState());
  const lastMotionTsRef = useRef<number | null>(null);
  const orientationSeenRef = useRef<boolean>(false);
  const motionSeenRef = useRef<boolean>(false);
  const miniTrailRef = useRef<NormalizedPoint[]>([]);
  const padWrapperRef = useRef<HTMLDivElement | null>(null);
  const [padWrapperSize, setPadWrapperSize] = useState<{ width: number; height: number }>({
    width: 320,
    height: 220,
  });
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);

  colorRef.current = color;
  sizeRef.current = size;
  sensitivityRef.current = sensitivity;
  sensorModeRef.current = sensorMode;
  isDrawingRef.current = isDrawing;

  const clearMiniTrail = useCallback(() => {
    miniTrailRef.current = [];
    setMiniTrailPath('');
  }, []);

  const {
    status,
    hostAspectRatio,
    join,
    leave,
    updateUser,
    sendCursor,
    startStroke,
    sendStrokePoints,
    endStroke,
    undoStroke,
  } = useRoomSocket({
    roomId,
    role: 'mobile',
    onCanvasCleared: clearMiniTrail,
    onStrokeRemoved: (strokeId) => {
      if (strokeId === lastLocalStrokeIdRef.current) {
        clearMiniTrail();
        lastLocalStrokeIdRef.current = null;
      }
    },
  });

  // Request iOS 13+ sensor permissions strictly inside user gesture
  const requestMotionPermissions = useCallback(async (): Promise<PermissionState> => {
    if (typeof window === 'undefined') return 'unsupported';

    const hasOrientation = 'DeviceOrientationEvent' in window;
    const hasMotion = 'DeviceMotionEvent' in window;

    if (!hasOrientation && !hasMotion) {
      setPermissionState('unsupported');
      return 'unsupported';
    }

    const OrientationCtor = window.DeviceOrientationEvent as unknown as MotionPermissionEvent | undefined;
    const MotionCtor = window.DeviceMotionEvent as unknown as MotionPermissionEvent | undefined;

    let grantedAny = false;
    let deniedAny = false;
    let requiredPermission = false;

    if (OrientationCtor && typeof OrientationCtor.requestPermission === 'function') {
      requiredPermission = true;
      try {
        const res = await OrientationCtor.requestPermission();
        if (res === 'granted') grantedAny = true;
        else deniedAny = true;
      } catch {
        deniedAny = true;
      }
    }

    if (MotionCtor && typeof MotionCtor.requestPermission === 'function') {
      requiredPermission = true;
      try {
        const res = await MotionCtor.requestPermission();
        if (res === 'granted') grantedAny = true;
        else deniedAny = true;
      } catch {
        deniedAny = true;
      }
    }

    if (requiredPermission) {
      const next: PermissionState = grantedAny ? 'granted' : deniedAny ? 'denied' : 'unknown';
      setPermissionState(next);
      return next;
    }

    const next: PermissionState = window.isSecureContext ? 'granted' : 'unknown';
    setPermissionState(next);
    return next;
  }, []);

  // Keep mobile screen awake while actively drawing
  useEffect(() => {
    if (!joined) return;
    let cancelled = false;

    const acquireWakeLock = async () => {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
        };
        if (nav.wakeLock) {
          const sentinel = await nav.wakeLock.request('screen');
          if (cancelled) {
            await sentinel.release();
          } else {
            wakeLockRef.current = sentinel;
          }
        }
      } catch {
        // Wake lock is optional
      }
    };

    acquireWakeLock();

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        acquireWakeLock();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      wakeLockRef.current?.release().catch(() => {});
      wakeLockRef.current = null;
    };
  }, [joined]);

  const recalibrateCenter = useCallback(() => {
    neutralTiltRef.current = latestTiltRef.current ? { ...latestTiltRef.current } : null;
    motionStateRef.current = createMotionState();
    lastMotionTsRef.current = null;
    cursorRef.current = { x: 0.5, y: 0.5 };
    setCursorUi({ x: 0.5, y: 0.5 });
    sendCursor(0.5, 0.5, isDrawingRef.current);
    triggerHaptic(18);
  }, [sendCursor]);

  const updateTrailPreview = useCallback((pt: NormalizedPoint) => {
    const trail = miniTrailRef.current;
    trail.push(pt);
    if (trail.length > 140) trail.shift();
    setMiniTrailPath(buildNormalizedSvgPath(trail));
  }, []);

  const beginDraw = useCallback(() => {
    if (activeStrokeIdRef.current) return;
    const strokeId = `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    activeStrokeIdRef.current = strokeId;
    lastLocalStrokeIdRef.current = strokeId;
    pendingPointsRef.current = [];
    isDrawingRef.current = true;
    setIsDrawing(true);

    const pt = cursorRef.current;
    miniTrailRef.current = [pt];
    setMiniTrailPath('');
    startStroke(strokeId, pt.x, pt.y, colorRef.current, sizeRef.current);
    triggerHaptic(14);
  }, [startStroke]);

  const stopDraw = useCallback(() => {
    const strokeId = activeStrokeIdRef.current;
    if (!strokeId) {
      setIsDrawing(false);
      isDrawingRef.current = false;
      return;
    }
    if (pendingPointsRef.current.length > 0) {
      const batch = pendingPointsRef.current.splice(0, pendingPointsRef.current.length);
      sendStrokePoints(strokeId, batch);
    }
    activeStrokeIdRef.current = null;
    isDrawingRef.current = false;
    setIsDrawing(false);
    endStroke(strokeId);
    sendCursor(cursorRef.current.x, cursorRef.current.y, false);
    triggerHaptic(10);
  }, [endStroke, sendCursor, sendStrokePoints]);

  // Query Chromium Permissions API (Chrome / Samsung Internet) to detect explicitly blocked sensors
  useEffect(() => {
    if (!joined || typeof navigator === 'undefined' || !('permissions' in navigator)) return;
    let cancelled = false;

    const checkPerms = async () => {
      try {
        const permApi = navigator.permissions as Permissions;
        const accel = await permApi.query({ name: 'accelerometer' as PermissionName });
        if (!cancelled) {
          setBrowserPermBlocked(accel.state === 'denied');
          accel.onchange = () => {
            if (!cancelled) setBrowserPermBlocked(accel.state === 'denied');
          };
        }
      } catch {
        // Older browsers / Safari throw on 'accelerometer' permission name
      }
    };
    checkPerms();
    return () => {
      cancelled = true;
    };
  }, [joined, sensorRetryNonce]);

  // Listen to DeviceOrientationEvent + deviceorientationabsolute + Generic Sensor API (Samsung/Android fallback)
  useEffect(() => {
    if (!joined) return;
    let receivedLegacyOrientation = false;
    let genericSensor: GenericSensorLike | null = null;
    let fallbackTimer: number | null = null;

    const applyOrientation = (beta: number, gamma: number) => {
      if (!orientationSeenRef.current) {
        orientationSeenRef.current = true;
        setOrientationDataSeen(true);
        if (sensorModeRef.current === 'tilt') setSensorTimedOut(false);
      }

      const current: TiltReading = { beta, gamma };
      latestTiltRef.current = current;

      if (!neutralTiltRef.current) {
        neutralTiltRef.current = { ...current };
      }

      if (sensorModeRef.current !== 'tilt') return;

      const now = performance.now();
      const dt = lastOrientationTsRef.current
        ? (now - lastOrientationTsRef.current) / 1000
        : 1 / 60;
      lastOrientationTsRef.current = now;

      const target = computeTiltTarget(current, neutralTiltRef.current, sensitivityRef.current);
      const next = smoothStepCursor(cursorRef.current, target, 0.28, dt);
      cursorRef.current = next;

      if (isDrawingRef.current && activeStrokeIdRef.current) {
        pendingPointsRef.current.push(next);
        updateTrailPreview(next);
      }
    };

    const handleOrientation = (e: DeviceOrientationEvent) => {
      if (e.beta === null || e.gamma === null) return;
      receivedLegacyOrientation = true;
      applyOrientation(e.beta, e.gamma);
    };

    const handleAbsoluteOrientation = (e: DeviceOrientationEvent) => {
      if (receivedLegacyOrientation) return;
      if (e.beta === null || e.gamma === null) return;
      applyOrientation(e.beta, e.gamma);
    };

    window.addEventListener('deviceorientation', handleOrientation, true);
    window.addEventListener(
      'deviceorientationabsolute',
      handleAbsoluteOrientation as EventListener,
      true,
    );

    // Fallback to Chromium Generic Sensor API (RelativeOrientationSensor) if legacy events stay silent
    fallbackTimer = window.setTimeout(() => {
      if (receivedLegacyOrientation || !window.isSecureContext) return;
      const Ctor = (window as unknown as { RelativeOrientationSensor?: GenericSensorCtor })
        .RelativeOrientationSensor;
      if (!Ctor) return;
      try {
        const sensor = new Ctor({ frequency: 60, referenceFrame: 'device' });
        sensor.addEventListener('reading', () => {
          if (sensor.quaternion && sensor.quaternion.length === 4) {
            const { beta, gamma } = quaternionToBetaGamma(sensor.quaternion);
            applyOrientation(beta, gamma);
          }
        });
        sensor.addEventListener('error', (evt?: Event) => {
          const errObj = (evt as unknown as { error?: { name?: string } })?.error;
          if (errObj?.name) setSensorError(errObj.name);
        });
        sensor.start();
        genericSensor = sensor;
      } catch (err) {
        if (err instanceof Error && err.name) {
          setSensorError(err.name);
        }
      }
    }, 800);

    return () => {
      window.removeEventListener('deviceorientation', handleOrientation, true);
      window.removeEventListener(
        'deviceorientationabsolute',
        handleAbsoluteOrientation as EventListener,
        true,
      );
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      try {
        genericSensor?.stop();
      } catch {
        // Ignore stop errors
      }
    };
  }, [joined, sensorRetryNonce, updateTrailPreview]);

  // Listen to DeviceMotionEvent + Generic Sensor API (LinearAccelerationSensor / Accelerometer) fallback
  useEffect(() => {
    if (!joined) return;
    let receivedLegacyMotion = false;
    let genericSensor: GenericSensorLike | null = null;
    let fallbackTimer: number | null = null;

    const applyMotion = (ax: number, ay: number, includesGravity: boolean) => {
      if (!motionSeenRef.current) {
        motionSeenRef.current = true;
        setMotionDataSeen(true);
        if (sensorModeRef.current === 'motion') setSensorTimedOut(false);
      }

      if (sensorModeRef.current !== 'motion') return;

      const now = performance.now();
      const dt = lastMotionTsRef.current ? (now - lastMotionTsRef.current) / 1000 : 1 / 60;
      lastMotionTsRef.current = now;

      const next = stepAccelerometerMotion(
        cursorRef.current,
        motionStateRef.current,
        ax,
        ay,
        includesGravity,
        sensitivityRef.current,
        dt,
      );
      cursorRef.current = next;

      if (isDrawingRef.current && activeStrokeIdRef.current) {
        pendingPointsRef.current.push(next);
        updateTrailPreview(next);
      }
    };

    const handleMotion = (e: DeviceMotionEvent) => {
      const linear = e.acceleration;
      const withGravity = e.accelerationIncludingGravity;
      const hasLinear = Boolean(linear && linear.x !== null && linear.y !== null);
      const raw = hasLinear ? linear : withGravity;

      if (!raw || raw.x === null || raw.y === null) return;
      receivedLegacyMotion = true;
      applyMotion(raw.x, raw.y, !hasLinear);
    };

    window.addEventListener('devicemotion', handleMotion, true);

    fallbackTimer = window.setTimeout(() => {
      if (receivedLegacyMotion || !window.isSecureContext) return;
      const win = window as unknown as {
        LinearAccelerationSensor?: GenericSensorCtor;
        Accelerometer?: GenericSensorCtor;
      };
      const Ctor = win.LinearAccelerationSensor || win.Accelerometer;
      if (!Ctor) return;
      const includesGravity = !win.LinearAccelerationSensor;
      try {
        const sensor = new Ctor({ frequency: 60 });
        sensor.addEventListener('reading', () => {
          if (typeof sensor.x === 'number' && typeof sensor.y === 'number') {
            applyMotion(sensor.x, sensor.y, includesGravity);
          }
        });
        sensor.addEventListener('error', (evt?: Event) => {
          const errObj = (evt as unknown as { error?: { name?: string } })?.error;
          if (errObj?.name) setSensorError(errObj.name);
        });
        sensor.start();
        genericSensor = sensor;
      } catch (err) {
        if (err instanceof Error && err.name) {
          setSensorError(err.name);
        }
      }
    }, 800);

    return () => {
      window.removeEventListener('devicemotion', handleMotion, true);
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      try {
        genericSensor?.stop();
      } catch {
        // Ignore stop errors
      }
    };
  }, [joined, sensorRetryNonce, updateTrailPreview]);

  // Throttled ~35Hz WebSocket transmission loop + UI crosshair sync
  useEffect(() => {
    if (!joined) return;
    let lastSentX = -1;
    let lastSentY = -1;
    let lastSentDrawing = false;

    const timer = window.setInterval(() => {
      const pt = cursorRef.current;
      setCursorUi((prev) =>
        Math.abs(prev.x - pt.x) > 0.002 || Math.abs(prev.y - pt.y) > 0.002 ? { ...pt } : prev,
      );

      if (isDrawingRef.current && activeStrokeIdRef.current) {
        if (pendingPointsRef.current.length > 0) {
          const batch = pendingPointsRef.current.splice(0, pendingPointsRef.current.length);
          sendStrokePoints(activeStrokeIdRef.current, batch);
        }
        lastSentX = pt.x;
        lastSentY = pt.y;
        lastSentDrawing = true;
      } else {
        const moved = Math.abs(pt.x - lastSentX) > 0.003 || Math.abs(pt.y - lastSentY) > 0.003;
        if (moved || lastSentDrawing !== false) {
          sendCursor(pt.x, pt.y, false);
          lastSentX = pt.x;
          lastSentY = pt.y;
          lastSentDrawing = false;
        }
      }
    }, 28);

    return () => window.clearInterval(timer);
  }, [joined, sendCursor, sendStrokePoints]);

  useEffect(() => {
    return () => {
      if (activeStrokeIdRef.current) {
        endStroke(activeStrokeIdRef.current);
      }
    };
  }, [endStroke]);

  // Measure the available touchpad wrapper so the pad matches desktop aspect ratio 1:1
  useEffect(() => {
    if (!joined) return;
    const el = padWrapperRef.current;
    if (!el) return;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setPadWrapperSize({ width: rect.width, height: rect.height });
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [joined, sensorMode]);

  // Detect silent/blocked sensors per active tab on Android/Samsung
  useEffect(() => {
    if (!joined || sensorMode === 'touch') return;
    const activeSeen =
      sensorMode === 'tilt' ? orientationSeenRef.current : motionSeenRef.current;
    if (activeSeen) {
      setSensorTimedOut(false);
      return;
    }
    setSensorTimedOut(false);
    const timeout = window.setTimeout(() => {
      const stillMissing =
        sensorModeRef.current === 'tilt'
          ? !orientationSeenRef.current
          : !motionSeenRef.current;
      if (stillMissing) {
        setSensorTimedOut(true);
      }
    }, 1800);
    return () => window.clearTimeout(timeout);
  }, [joined, sensorMode, sensorRetryNonce]);

  const handleJoinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedName = name.trim() || 'Gość';
    setName(cleanedName);
    try {
      localStorage.setItem(NAME_STORAGE_KEY, cleanedName);
      localStorage.setItem(COLOR_STORAGE_KEY, color);
    } catch {
      // Ignore storage errors
    }

    const perm = await requestMotionPermissions();
    const initialMode: SensorMode =
      perm === 'denied' || perm === 'unsupported' ? 'touch' : 'tilt';
    setSensorMode(initialMode);
    motionStateRef.current = createMotionState();
    lastMotionTsRef.current = null;
    lastOrientationTsRef.current = null;

    join({
      name: cleanedName,
      color,
      size,
      sensorMode: initialMode,
    });
    setJoined(true);
    triggerHaptic(20);
  };

  const handleLeave = () => {
    stopDraw();
    leave();
    setJoined(false);
    clearMiniTrail();
  };

  const handleColorChange = (newColor: string) => {
    setColor(newColor);
    colorRef.current = newColor;
    try {
      localStorage.setItem(COLOR_STORAGE_KEY, newColor);
    } catch {
      // Ignore
    }
    updateUser({ color: newColor });
    triggerHaptic(12);
  };

  const handleSizeChange = (newSize: number) => {
    setSize(newSize);
    sizeRef.current = newSize;
    updateUser({ size: newSize });
    triggerHaptic(10);
  };

  const handleModeChange = async (nextMode: SensorMode) => {
    if (isDrawingRef.current) stopDraw();
    if (nextMode !== 'touch' && permissionState !== 'granted') {
      await requestMotionPermissions();
    }
    if (nextMode === 'tilt') {
      neutralTiltRef.current = latestTiltRef.current ? { ...latestTiltRef.current } : null;
      lastOrientationTsRef.current = null;
    } else if (nextMode === 'motion') {
      motionStateRef.current = createMotionState();
      lastMotionTsRef.current = null;
    }
    setSensorMode(nextMode);
    updateUser({ sensorMode: nextMode });
    triggerHaptic(12);
  };

  const updateTouchpadCursor = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const pt: NormalizedPoint = {
      x: clamp01((e.clientX - rect.left) / Math.max(1, rect.width)),
      y: clamp01((e.clientY - rect.top) / Math.max(1, rect.height)),
    };
    cursorRef.current = pt;
    setCursorUi(pt);
    if (isDrawingRef.current && activeStrokeIdRef.current) {
      pendingPointsRef.current.push(pt);
      updateTrailPreview(pt);
    }
  };

  const handleTouchpadDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    updateTouchpadCursor(e);
    if (sensorMode === 'touch') {
      beginDraw();
    }
  };

  const handleTouchpadMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    updateTouchpadCursor(e);
  };

  const handleTouchpadUp = () => {
    if (sensorMode === 'touch') {
      stopDraw();
    }
  };

  const handleDrawButtonDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (lockMode) {
      if (isDrawingRef.current) stopDraw();
      else beginDraw();
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    beginDraw();
  };

  const handleDrawButtonUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (lockMode) return;
    stopDraw();
  };

  if (!joined) {
    return (
      <div className="min-h-[100dvh] w-full bg-[#F5F4F0] text-[#18181B] flex flex-col justify-between p-5 pt-safe pb-safe">
        <div className="w-full max-w-md mx-auto flex-1 flex flex-col justify-center gap-7">
          {onBackToHost && (
            <button
              type="button"
              onClick={onBackToHost}
              className="self-start inline-flex items-center gap-1.5 text-sm font-medium text-stone-500 hover:text-[#18181B] transition-colors py-1 touch-manipulation"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Wróć do głównego ekranu</span>
            </button>
          )}

          <div>
            <p className="text-xs font-medium text-stone-500 tabular-nums">
              Pokój <span className="font-mono font-semibold text-[#18181B]">{roomId}</span>
              <span aria-hidden="true" className="mx-1.5 text-stone-300">
                ·
              </span>
              <span>Bez instalacji aplikacji</span>
            </p>
            <h1 className="mt-2 font-display text-3xl font-bold tracking-tight text-[#18181B] text-balance">
              Dołącz do wspólnego płótna
            </h1>
            <p className="mt-2 text-sm text-stone-600 leading-relaxed">
              Wpisz swoje imię, wybierz kolor i rysuj na głównym ekranie poruszając telefonem.
            </p>
          </div>

          <form onSubmit={handleJoinSubmit} className="flex flex-col gap-6">
            <label className="flex flex-col gap-2">
              <span className="text-sm font-medium text-[#18181B]">Twoje imię</span>
              <input
                type="text"
                required
                maxLength={24}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="np. Kasia, Tomek, Ania…"
                autoComplete="given-name"
                autoFocus
                className="w-full h-13 px-4 rounded-xl bg-white border border-stone-200 text-base text-[#18181B] placeholder:text-stone-400 focus-visible:outline-2 focus-visible:outline-[#18181B]"
              />
            </label>

            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-[#18181B]">Kolor rysowania</span>
                <span className="text-xs text-stone-500 font-mono uppercase">{color}</span>
              </div>
              <div className="grid grid-cols-6 gap-2.5">
                {PIGMENT_PALETTE.map((swatch) => {
                  const active = color === swatch.hex;
                  return (
                    <button
                      key={swatch.hex}
                      type="button"
                      onClick={() => {
                        setColor(swatch.hex);
                        triggerHaptic(10);
                      }}
                      aria-label={`Wybierz kolor ${swatch.name}`}
                      aria-pressed={active}
                      className={`h-11 rounded-xl transition-transform flex items-center justify-center touch-manipulation ${
                        active
                          ? 'ring-2 ring-offset-2 ring-[#18181B] ring-offset-[#F5F4F0] scale-[1.03]'
                          : 'active:scale-95'
                      }`}
                      style={{ backgroundColor: swatch.hex }}
                    />
                  );
                })}
              </div>
            </div>

            <button
              type="submit"
              className="w-full h-14 rounded-2xl bg-[#18181B] text-white font-semibold text-base shadow-sm active:scale-[0.98] transition-transform flex items-center justify-center gap-2 touch-manipulation"
            >
              <Paintbrush className="w-5 h-5" />
              <span>Dołącz do rysowania</span>
            </button>
          </form>
        </div>

        <p className="text-center text-xs text-stone-400 mt-6">
          Ruchome Płótno · Czas rzeczywisty WebSockets
        </p>
      </div>
    );
  }

  const activeSensorDataSeen =
    sensorMode === 'tilt' ? orientationDataSeen : motionDataSeen;

  const showSensorWarning =
    sensorMode !== 'touch' &&
    !activeSensorDataSeen &&
    (permissionState === 'denied' ||
      browserPermBlocked ||
      !window.isSecureContext ||
      sensorTimedOut);

  const isInIframe = (() => {
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  })();

  const handleRetrySensors = async () => {
    setIsCheckingSensors(true);
    setSensorError('');
    orientationSeenRef.current = false;
    motionSeenRef.current = false;
    setOrientationDataSeen(false);
    setMotionDataSeen(false);
    setSensorTimedOut(false);
    neutralTiltRef.current = null;
    motionStateRef.current = createMotionState();
    await requestMotionPermissions();
    setSensorRetryNonce((n) => n + 1);
    window.setTimeout(() => {
      setIsCheckingSensors(false);
    }, 1200);
  };

  return (
    <div className="h-[100dvh] w-full bg-[#F5F4F0] text-[#18181B] flex flex-col overflow-hidden">
      <header className="h-13 shrink-0 px-4 pt-safe flex items-center justify-between gap-3 border-b border-stone-200/80 bg-[#F5F4F0]">
        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className="w-3.5 h-3.5 rounded-full shrink-0 border border-black/15"
            style={{ backgroundColor: color }}
            aria-hidden="true"
          />
          <span className="font-display font-bold text-base truncate">{name}</span>
          <span className="text-xs text-stone-400 font-mono shrink-0">{roomId}</span>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span className="text-xs text-stone-500">
            {status === 'connected' ? 'Na żywo' : 'Łączenie…'}
          </span>
          <button
            type="button"
            onClick={handleLeave}
            className="text-xs font-medium text-stone-600 hover:text-[#18181B] px-2 py-1.5 rounded-lg touch-manipulation"
          >
            Wyjdź
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 w-full max-w-lg mx-auto px-4 py-3 pb-safe flex flex-col gap-3 overflow-y-auto">
        <div
          className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-stone-200/70 shrink-0"
          role="tablist"
          aria-label="Tryb sterowania"
        >
          {(
            [
              { id: 'tilt', label: 'Przechył', Icon: Compass },
              { id: 'motion', label: 'Ruch', Icon: Move },
              { id: 'touch', label: 'Dotyk', Icon: Hand },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = sensorMode === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => handleModeChange(id)}
                className={`h-10 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap touch-manipulation ${
                  active
                    ? 'bg-white text-[#18181B] shadow-xs'
                    : 'text-stone-600 hover:text-[#18181B]'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        {/* Live canvas position radar / 1:1 aspect-matched touchpad */}
        <div
          className={`flex-1 relative flex flex-col min-h-0 ${
            sensorMode === 'touch' ? 'min-h-[240px]' : 'min-h-[150px]'
          }`}
        >
          <div
            ref={padWrapperRef}
            className="flex-1 min-h-0 w-full flex items-center justify-center"
          >
            {(() => {
              const padBox = fitAspectBox(
                padWrapperSize.width,
                padWrapperSize.height,
                hostAspectRatio,
              );
              return (
                <div
                  onPointerDown={handleTouchpadDown}
                  onPointerMove={handleTouchpadMove}
                  onPointerUp={handleTouchpadUp}
                  onPointerCancel={handleTouchpadUp}
                  style={{ width: padBox.width, height: padBox.height }}
                  className="rounded-2xl canvas-paper-dots border border-stone-200/90 shadow-xs relative overflow-hidden no-select-touch cursor-crosshair shrink-0"
                  aria-label="Podgląd pozycji na głównym ekranie i pole dotykowe o dokładnych proporcjach płótna"
                >
                  {miniTrailPath && (
                    <svg
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      className="absolute inset-0 w-full h-full pointer-events-none"
                    >
                      <path
                        d={miniTrailPath}
                        fill="none"
                        stroke={color}
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        opacity="0.7"
                      />
                    </svg>
                  )}

                  <div className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-stone-200/60" />
                  <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-stone-200/60" />

                  <div
                    className="pointer-events-none absolute w-6 h-6 -ml-3 -mt-3 rounded-full border-2 shadow-sm transition-transform duration-75"
                    style={{
                      left: `${cursorUi.x * 100}%`,
                      top: `${cursorUi.y * 100}%`,
                      backgroundColor: isDrawing ? color : '#FFFFFF',
                      borderColor: isDrawing ? '#FFFFFF' : color,
                      transform: isDrawing ? 'scale(1.25)' : 'scale(1)',
                    }}
                  />

                  <span className="pointer-events-none absolute top-2.5 left-3 text-[11px] font-medium text-stone-400">
                    {sensorMode === 'tilt'
                      ? 'Przechylaj telefon jak wskaźnik'
                      : sensorMode === 'motion'
                        ? 'Machaj telefonem w powietrzu'
                        : 'Dotknij i przesuwaj palcem (proporcje 1:1)'}
                  </span>
                </div>
              );
            })()}
          </div>

          {showSensorWarning && (
            <div className="mt-2 rounded-xl bg-amber-50 border border-amber-200/80 px-3 py-2.5 flex flex-col gap-2 text-xs text-amber-950">
              <p className="font-semibold">
                {!window.isSecureContext
                  ? 'Przeglądarka blokuje czujniki przez zwykłe HTTP.'
                  : isInIframe
                    ? 'Strona jest otwarta w ramce (podglądzie) — czujniki są zablokowane.'
                    : browserPermBlocked || permissionState === 'denied' || sensorError === 'NotAllowedError'
                      ? 'Czujniki ruchu są zablokowane w ustawieniach przeglądarki.'
                      : 'Brak odczytów z żyroskopu i akcelerometru.'}
              </p>
              <p className="leading-relaxed text-amber-900">
                {!window.isSecureContext
                  ? 'Na Androidzie i Samsung A54 otwórz stronę przez HTTPS albo w Chrome włącz flagę: chrome://flags/#unsafely-treat-insecure-origin-as-secure.'
                  : isInIframe
                    ? 'Otwórz adres /join bezpośrednio w nowej karcie Chrome (nie w oknie podglądu aplikacji ani w skanerze QR).'
                    : 'Android nie pokazuje wyskakującego okienka po kliknięciu przycisku — musisz włączyć uprawnienie ręcznie: Chrome → ikona ustawień przy pasku adresu → Uprawnienia → Czujniki ruchu → Zezwól (Samsung Internet: Ustawienia → Witryny i pobieranie → Uprawnienia → Czujniki ruchu).'}
              </p>
              <p className="text-[11px] font-mono text-amber-800/90 tabular-nums">
                {window.isSecureContext ? 'HTTPS' : 'HTTP'}
                {' · '}
                {`przechył: ${orientationDataSeen ? 'OK' : 'brak'}`}
                {' · '}
                {`ruch: ${motionDataSeen ? 'OK' : 'brak'}`}
                {sensorError ? ` · błąd: ${sensorError}` : ''}
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleRetrySensors}
                  disabled={isCheckingSensors}
                  className="px-3 py-1.5 rounded-lg bg-amber-900 text-white font-semibold whitespace-nowrap touch-manipulation disabled:opacity-60"
                >
                  {isCheckingSensors ? 'Sprawdzam…' : 'Sprawdź ponownie'}
                </button>
                <button
                  type="button"
                  onClick={() => handleModeChange('touch')}
                  className="px-3 py-1.5 rounded-lg border border-amber-300 bg-white text-amber-950 font-semibold whitespace-nowrap touch-manipulation"
                >
                  Użyj dotyku
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 shrink-0">
            {sensorMode !== 'touch' && (
              <button
                type="button"
                onClick={recalibrateCenter}
                className="h-11 px-3.5 rounded-xl bg-white border border-stone-200 text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 active:scale-95 transition-transform whitespace-nowrap touch-manipulation"
              >
                <Crosshair className="w-4 h-4 shrink-0" />
                <span>Wyśrodkuj</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                undoStroke();
                clearMiniTrail();
                triggerHaptic(12);
              }}
              className="h-11 px-3.5 rounded-xl bg-white border border-stone-200 text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 active:scale-95 transition-transform whitespace-nowrap touch-manipulation"
            >
              <Undo2 className="w-4 h-4 shrink-0" />
              <span>Cofnij</span>
            </button>
          </div>

          {sensorMode !== 'touch' && (
            <label className="flex items-center gap-2 flex-1 min-w-[100px] justify-end">
              <span className="text-[11px] font-medium text-stone-500 whitespace-nowrap">
                Czułość
              </span>
              <input
                type="range"
                min={0.6}
                max={2.4}
                step={0.1}
                value={sensitivity}
                onChange={(e) => setSensitivity(Number(e.target.value))}
                className="studio-slider w-20 sm:w-24"
                aria-label="Czułość czujnika"
              />
            </label>
          )}
        </div>

        <div className="flex flex-col gap-2 shrink-0">
          <div className="flex items-center gap-2 overflow-x-auto py-1 -mx-1 px-1">
            {PIGMENT_PALETTE.map((swatch) => {
              const selected = color === swatch.hex;
              return (
                <button
                  key={swatch.hex}
                  type="button"
                  onClick={() => handleColorChange(swatch.hex)}
                  aria-label={`Kolor ${swatch.name}`}
                  aria-pressed={selected}
                  className={`w-10 h-10 rounded-full shrink-0 transition-transform touch-manipulation ${
                    selected
                      ? 'ring-2 ring-offset-2 ring-[#18181B] ring-offset-[#F5F4F0] scale-105'
                      : 'active:scale-90'
                  }`}
                  style={{ backgroundColor: swatch.hex }}
                />
              );
            })}

            <label
              className="w-10 h-10 rounded-full shrink-0 border-2 border-dashed border-stone-400 flex items-center justify-center relative overflow-hidden cursor-pointer bg-white"
              title="Własny kolor"
            >
              <span className="text-xs font-bold text-stone-600">+</span>
              <input
                type="color"
                value={color}
                onChange={(e) => handleColorChange(e.target.value)}
                aria-label="Wybierz własny kolor"
                className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
              />
            </label>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5" role="group" aria-label="Grubość linii">
              {BRUSH_SIZES.map((b) => {
                const active = size === b.value;
                return (
                  <button
                    key={b.value}
                    type="button"
                    onClick={() => handleSizeChange(b.value)}
                    aria-pressed={active}
                    className={`h-9 px-3 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap touch-manipulation ${
                      active
                        ? 'bg-[#18181B] text-white'
                        : 'bg-white border border-stone-200 text-stone-700'
                    }`}
                  >
                    <span
                      className="rounded-full bg-current block"
                      style={{ width: b.previewPx - 1, height: b.previewPx - 1 }}
                    />
                    <span>{b.label}</span>
                  </button>
                );
              })}
            </div>

            {sensorMode !== 'touch' && (
              <button
                type="button"
                onClick={() => {
                  setLockMode((prev) => !prev);
                  if (isDrawingRef.current) stopDraw();
                  triggerHaptic(10);
                }}
                aria-pressed={lockMode}
                className={`h-9 px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap touch-manipulation ${
                  lockMode
                    ? 'bg-stone-200 text-[#18181B]'
                    : 'text-stone-600 hover:bg-stone-200/60'
                }`}
              >
                {lockMode ? (
                  <>
                    <Lock className="w-3.5 h-3.5 shrink-0" />
                    <span>Ciągłe</span>
                  </>
                ) : (
                  <>
                    <Unlock className="w-3.5 h-3.5 shrink-0" />
                    <span>Trzymaj</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {/* Show primary thumb trigger only for Tilt & Motion modes (Touch draws directly on the enlarged pad) */}
        {sensorMode !== 'touch' && (
          <button
            type="button"
            onPointerDown={handleDrawButtonDown}
            onPointerUp={handleDrawButtonUp}
            onPointerCancel={handleDrawButtonUp}
            onLostPointerCapture={() => {
              if (!lockMode) stopDraw();
            }}
            className="shrink-0 w-full h-22 rounded-2xl font-display font-bold text-lg text-white shadow-sm no-select-touch transition-transform active:scale-[0.98] flex items-center justify-center gap-2.5"
            style={{
              backgroundColor: isDrawing ? color : '#18181B',
            }}
          >
            <Paintbrush className="w-5 h-5 shrink-0" />
            <span>
              {isDrawing
                ? lockMode
                  ? 'Rysuję — dotknij, aby przerwać'
                  : 'Rysuję na żywo…'
                : lockMode
                  ? 'Dotknij, aby zacząć rysować'
                  : 'Przytrzymaj i rysuj'}
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
