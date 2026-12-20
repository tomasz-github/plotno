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
import {
  BRUSH_SIZES,
  clamp01,
  PIGMENT_PALETTE,
} from '../../shared/types';
import { useRoomSocket } from '../hooks/useRoomSocket';

interface MobileControllerViewProps {
  roomId: string;
  onBackToHost?: () => void;
}

type PermissionState = 'unknown' | 'granted' | 'denied' | 'unsupported';

interface MotionPermissionEvent {
  requestPermission?: () => Promise<'granted' | 'denied'>;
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
  const [sensorDataSeen, setSensorDataSeen] = useState<boolean>(false);
  const [sensitivity, setSensitivity] = useState<number>(1.35);
  const [lockMode, setLockMode] = useState<boolean>(false);
  const [isDrawing, setIsDrawing] = useState<boolean>(false);
  const [cursorUi, setCursorUi] = useState<NormalizedPoint>({ x: 0.5, y: 0.5 });

  const cursorRef = useRef<NormalizedPoint>({ x: 0.5, y: 0.5 });
  const isDrawingRef = useRef<boolean>(false);
  const activeStrokeIdRef = useRef<string | null>(null);
  const pendingPointsRef = useRef<NormalizedPoint[]>([]);
  const colorRef = useRef<string>(color);
  const sizeRef = useRef<number>(size);
  const sensitivityRef = useRef<number>(sensitivity);
  const sensorModeRef = useRef<SensorMode>(sensorMode);

  // Sensor calibration & integration state
  const neutralTiltRef = useRef<{ beta: number; gamma: number } | null>(null);
  const latestTiltRef = useRef<{ beta: number; gamma: number } | null>(null);
  const velocityRef = useRef<{ vx: number; vy: number }>({ vx: 0, vy: 0 });
  const gravityRef = useRef<{ gx: number; gy: number; gz: number }>({ gx: 0, gy: 0, gz: 0 });
  const lastMotionTsRef = useRef<number | null>(null);
  const sensorSeenRef = useRef<boolean>(false);
  const miniTrailRef = useRef<NormalizedPoint[]>([]);
  const [miniTrailPath, setMiniTrailPath] = useState<string>('');
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);

  colorRef.current = color;
  sizeRef.current = size;
  sensitivityRef.current = sensitivity;
  sensorModeRef.current = sensorMode;
  isDrawingRef.current = isDrawing;

  const {
    status,
    join,
    updateUser,
    sendCursor,
    startStroke,
    sendStrokePoints,
    endStroke,
    undoStroke,
  } = useRoomSocket({
    roomId,
    role: 'mobile',
    onCanvasCleared: () => {
      miniTrailRef.current = [];
      setMiniTrailPath('');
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

    // Android Chrome / desktop browsers expose events directly (if HTTPS)
    setPermissionState(window.isSecureContext ? 'granted' : 'unknown');
    return window.isSecureContext ? 'granted' : 'unknown';
  }, []);

  // Keep mobile screen awake while using it as a drawing wand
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
    velocityRef.current = { vx: 0, vy: 0 };
    cursorRef.current = { x: 0.5, y: 0.5 };
    setCursorUi({ x: 0.5, y: 0.5 });
    sendCursor(0.5, 0.5, isDrawingRef.current);
    triggerHaptic(18);
  }, [sendCursor]);

  const updateTrailPreview = useCallback((pt: NormalizedPoint) => {
    const trail = miniTrailRef.current;
    trail.push(pt);
    if (trail.length > 140) trail.shift();
    if (trail.length < 2) {
      setMiniTrailPath('');
      return;
    }
    let d = `M ${(trail[0].x * 100).toFixed(2)} ${(trail[0].y * 100).toFixed(2)}`;
    for (let i = 1; i < trail.length; i++) {
      d += ` L ${(trail[i].x * 100).toFixed(2)} ${(trail[i].y * 100).toFixed(2)}`;
    }
    setMiniTrailPath(d);
  }, []);

  const beginDraw = useCallback(() => {
    if (activeStrokeIdRef.current) return;
    const strokeId = `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    activeStrokeIdRef.current = strokeId;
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

  // Listen to DeviceOrientationEvent (Tilt mode)
  useEffect(() => {
    if (!joined) return;

    const handleOrientation = (e: DeviceOrientationEvent) => {
      if (e.beta === null || e.gamma === null) return;

      if (!sensorSeenRef.current) {
        sensorSeenRef.current = true;
        setSensorDataSeen(true);
      }

      const beta = e.beta; // front/back tilt (-180..180)
      const gamma = e.gamma; // left/right tilt (-90..90)
      latestTiltRef.current = { beta, gamma };

      if (!neutralTiltRef.current) {
        neutralTiltRef.current = { beta, gamma };
      }

      if (sensorModeRef.current !== 'tilt') return;

      const neutral = neutralTiltRef.current;
      const dGamma = gamma - neutral.gamma;
      const dBeta = beta - neutral.beta;

      // Map comfortable wrist tilt range (~±24° horizontal, ~±20° vertical) across full canvas
      const sens = sensitivityRef.current;
      const targetX = clamp01(0.5 + (dGamma / 28) * sens);
      const targetY = clamp01(0.5 + (dBeta / 22) * sens);

      // Smooth exponential low-pass filter to remove hand tremor jitter
      const prev = cursorRef.current;
      const alpha = 0.28;
      const next: NormalizedPoint = {
        x: prev.x + (targetX - prev.x) * alpha,
        y: prev.y + (targetY - prev.y) * alpha,
      };
      cursorRef.current = next;

      if (isDrawingRef.current && activeStrokeIdRef.current) {
        pendingPointsRef.current.push(next);
        updateTrailPreview(next);
      }
    };

    window.addEventListener('deviceorientation', handleOrientation, true);
    return () => window.removeEventListener('deviceorientation', handleOrientation, true);
  }, [joined, updateTrailPreview]);

  // Listen to DeviceMotionEvent (Accelerometer air-waving mode)
  useEffect(() => {
    if (!joined) return;

    const handleMotion = (e: DeviceMotionEvent) => {
      const linear = e.acceleration;
      const withGravity = e.accelerationIncludingGravity;
      const raw =
        linear && linear.x !== null && linear.y !== null
          ? linear
          : withGravity;

      if (!raw || raw.x === null || raw.y === null) return;

      if (!sensorSeenRef.current) {
        sensorSeenRef.current = true;
        setSensorDataSeen(true);
      }

      if (sensorModeRef.current !== 'motion') return;

      const now = performance.now();
      const dt = lastMotionTsRef.current ? Math.min(0.06, (now - lastMotionTsRef.current) / 1000) : 0.016;
      lastMotionTsRef.current = now;

      let ax = raw.x || 0;
      let ay = raw.y || 0;

      // High-pass filter gravity when only accelerationIncludingGravity is available
      if (raw === withGravity) {
        const g = gravityRef.current;
        const k = 0.85;
        g.gx = k * g.gx + (1 - k) * ax;
        g.gy = k * g.gy + (1 - k) * ay;
        ax = ax - g.gx;
        ay = ay - g.gy;
      }

      // Small dead-zone to suppress sensor noise when holding still
      const deadZone = 0.35;
      if (Math.abs(ax) < deadZone) ax = 0;
      if (Math.abs(ay) < deadZone) ay = 0;

      const sens = sensitivityRef.current;
      const vel = velocityRef.current;
      // Moving phone right gives negative X accel on most devices; invert Y so upward moves up
      vel.vx = vel.vx * 0.86 + (-ax * 0.16 * sens) * dt;
      vel.vy = vel.vy * 0.86 + (ay * 0.16 * sens) * dt;

      const prev = cursorRef.current;
      const next: NormalizedPoint = {
        x: clamp01(prev.x + vel.vx),
        y: clamp01(prev.y + vel.vy),
      };

      // Stop velocity cleanly at canvas edges
      if (next.x === 0 || next.x === 1) vel.vx *= 0.2;
      if (next.y === 0 || next.y === 1) vel.vy *= 0.2;

      cursorRef.current = next;

      if (isDrawingRef.current && activeStrokeIdRef.current) {
        pendingPointsRef.current.push(next);
        updateTrailPreview(next);
      }
    };

    window.addEventListener('devicemotion', handleMotion, true);
    return () => window.removeEventListener('devicemotion', handleMotion, true);
  }, [joined, updateTrailPreview]);

  // Throttled 35Hz WebSocket transmission loop + UI crosshair sync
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

  // Clean up active stroke on unmount
  useEffect(() => {
    return () => {
      if (activeStrokeIdRef.current) {
        endStroke(activeStrokeIdRef.current);
      }
    };
  }, [endStroke]);

  // Detect missing sensor events shortly after joining so we gracefully highlight touch fallback
  useEffect(() => {
    if (!joined || sensorMode === 'touch') return;
    const timeout = window.setTimeout(() => {
      if (!sensorSeenRef.current && !window.isSecureContext) {
        setSensorMode('touch');
      }
    }, 1800);
    return () => window.clearTimeout(timeout);
  }, [joined, sensorMode]);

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

    join({
      name: cleanedName,
      color,
      size,
      sensorMode: initialMode,
    });
    setJoined(true);
    triggerHaptic(20);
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
    if (nextMode !== 'touch' && permissionState !== 'granted') {
      await requestMotionPermissions();
    }
    if (nextMode === 'tilt') {
      neutralTiltRef.current = latestTiltRef.current ? { ...latestTiltRef.current } : null;
    } else if (nextMode === 'motion') {
      velocityRef.current = { vx: 0, vy: 0 };
      lastMotionTsRef.current = null;
    }
    setSensorMode(nextMode);
    updateUser({ sensorMode: nextMode });
    triggerHaptic(12);
  };

  // Direct finger drawing/aiming inside the preview pad (works in Touch mode or any time!)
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
    if (e.buttons === 0 && e.pointerType === 'mouse') return;
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    updateTouchpadCursor(e);
  };

  const handleTouchpadUp = () => {
    if (sensorMode === 'touch' && !lockMode) {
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

  // STEP 1: Join Screen
  if (!joined) {
    return (
      <div className="min-h-[100dvh] w-full bg-[#F5F4F0] text-[#18181B] flex flex-col justify-between p-5 pt-safe pb-safe">
        <div className="w-full max-w-md mx-auto flex-1 flex flex-col justify-center gap-7">
          {onBackToHost && (
            <button
              type="button"
              onClick={onBackToHost}
              className="self-start inline-flex items-center gap-1.5 text-sm font-medium text-stone-500 hover:text-[#18181B] transition-colors py-1"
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
                      className={`h-11 rounded-xl transition-transform flex items-center justify-center ${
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
              className="w-full h-14 rounded-2xl bg-[#18181B] text-white font-semibold text-base shadow-sm active:scale-[0.98] transition-transform flex items-center justify-center gap-2"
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

  const showSensorWarning =
    sensorMode !== 'touch' && !sensorDataSeen && (permissionState === 'denied' || !window.isSecureContext);

  // STEP 2: Active Thumb-First Motion Controller
  return (
    <div className="h-[100dvh] w-full bg-[#F5F4F0] text-[#18181B] flex flex-col overflow-hidden">
      {/* Compact mobile top bar (52px, strictly within 15% mobile sticky cap) */}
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
            onClick={() => {
              stopDraw();
              setJoined(false);
            }}
            className="text-xs font-medium text-stone-600 hover:text-[#18181B] px-2 py-1.5 rounded-lg"
          >
            Wyjdź
          </button>
        </div>
      </header>

      {/* Main controller stack */}
      <div className="flex-1 min-h-0 w-full max-w-lg mx-auto px-4 py-3 pb-safe flex flex-col gap-3 overflow-y-auto">
        {/* Sensor mode segmented switch */}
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
                className={`h-10 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors whitespace-nowrap ${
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

        {/* Live canvas position radar / direct touchpad */}
        <div className="flex-1 min-h-[150px] relative flex flex-col">
          <div
            onPointerDown={handleTouchpadDown}
            onPointerMove={handleTouchpadMove}
            onPointerUp={handleTouchpadUp}
            onPointerCancel={handleTouchpadUp}
            className="flex-1 w-full rounded-2xl canvas-paper-dots border border-stone-200/90 shadow-xs relative overflow-hidden no-select-touch cursor-crosshair"
            aria-label="Podgląd pozycji na głównym ekranie i pole dotykowe"
          >
            {/* Subtle SVG trail preview */}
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

            {/* Center crosshair lines */}
            <div className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-stone-200/60" />
            <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-stone-200/60" />

            {/* Live cursor indicator */}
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

            {/* Mode hint inside pad */}
            <span className="pointer-events-none absolute top-2.5 left-3 text-[11px] font-medium text-stone-400">
              {sensorMode === 'tilt'
                ? 'Przechylaj telefon jak wskaźnik'
                : sensorMode === 'motion'
                  ? 'Machaj telefonem w powietrzu'
                  : 'Przesuwaj palcem, aby rysować'}
            </span>
          </div>

          {showSensorWarning && (
            <div className="mt-2 rounded-xl bg-amber-50 border border-amber-200/80 px-3 py-2 flex items-center justify-between gap-2 text-xs text-amber-900">
              <span>
                {!window.isSecureContext
                  ? 'Czujniki ruchu wymagają HTTPS. Możesz rysować palcem na polu powyżej.'
                  : 'Brak dostępu do czujników ruchu.'}
              </span>
              {window.isSecureContext && (
                <button
                  type="button"
                  onClick={requestMotionPermissions}
                  className="font-semibold underline underline-offset-2 whitespace-nowrap shrink-0"
                >
                  Włącz
                </button>
              )}
            </div>
          )}
        </div>

        {/* Utility row: Recenter, Undo, Sensitivity */}
        <div className="flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={recalibrateCenter}
              className="h-11 px-3.5 rounded-xl bg-white border border-stone-200 text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 active:scale-95 transition-transform whitespace-nowrap"
            >
              <Crosshair className="w-4 h-4 shrink-0" />
              <span>Wyśrodkuj</span>
            </button>
            <button
              type="button"
              onClick={() => {
                undoStroke();
                miniTrailRef.current = [];
                setMiniTrailPath('');
                triggerHaptic(12);
              }}
              className="h-11 px-3.5 rounded-xl bg-white border border-stone-200 text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 active:scale-95 transition-transform whitespace-nowrap"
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

        {/* Color palette + brush size */}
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
                  className={`w-10 h-10 rounded-full shrink-0 transition-transform ${
                    selected
                      ? 'ring-2 ring-offset-2 ring-[#18181B] ring-offset-[#F5F4F0] scale-105'
                      : 'active:scale-90'
                  }`}
                  style={{ backgroundColor: swatch.hex }}
                />
              );
            })}

            {/* Custom color picker */}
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
                    className={`h-9 px-3 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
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

            <button
              type="button"
              onClick={() => {
                setLockMode((prev) => !prev);
                if (isDrawingRef.current) stopDraw();
                triggerHaptic(10);
              }}
              aria-pressed={lockMode}
              className={`h-9 px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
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
          </div>
        </div>

        {/* Giant thumb-zone primary drawing trigger */}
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
      </div>
    </div>
  );
}
