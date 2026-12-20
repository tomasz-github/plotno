import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ClientMessage,
  ClientRole,
  NormalizedPoint,
  Participant,
  SensorMode,
  ServerMessage,
  Stroke,
} from '../../shared/types';

export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

interface UseRoomSocketOptions {
  roomId: string;
  role: ClientRole;
  onStrokeAdded?: (stroke: Stroke) => void;
  onStrokePoints?: (strokeId: string, points: NormalizedPoint[]) => void;
  onStrokeEnded?: (strokeId: string) => void;
  onStrokeRemoved?: (strokeId: string) => void;
  onCanvasCleared?: () => void;
  onStateInit?: (strokes: Stroke[]) => void;
}

function getOrCreateClientId(role: ClientRole): string {
  const key = `ruchome_plotno_cid_${role}`;
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const generated = `${role}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    sessionStorage.setItem(key, generated);
    return generated;
  } catch {
    return `${role}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }
}

export function useRoomSocket(options: UseRoomSocketOptions) {
  const { roomId, role } = options;

  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [selfId, setSelfId] = useState<string>('');
  const [hostAspectRatio, setHostAspectRatio] = useState<number>(1.5);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [strokesCount, setStrokesCount] = useState<number>(0);

  const wsRef = useRef<WebSocket | null>(null);
  const clientIdRef = useRef<string>(getOrCreateClientId(role));
  const lastHostAspectRef = useRef<number | null>(null);
  const strokesRef = useRef<Stroke[]>([]);
  const strokeMapRef = useRef<Map<string, Stroke>>(new Map());
  const participantsMapRef = useRef<Map<string, Participant>>(new Map());
  const pendingJoinRef = useRef<{
    name: string;
    color: string;
    size: number;
    sensorMode: SensorMode;
  } | null>(null);

  // Store latest callbacks in refs so socket never restarts unnecessarily
  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const syncParticipantsState = useCallback(() => {
    setParticipants(Array.from(participantsMapRef.current.values()));
  }, []);

  const sendRaw = useCallback((msg: ClientMessage): boolean => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    let disposed = false;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (disposed) return;

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${protocol}//${window.location.host}/ws?room=${encodeURIComponent(
        roomId,
      )}&role=${encodeURIComponent(role)}&clientId=${encodeURIComponent(clientIdRef.current)}`;

      setStatus(attempt === 0 ? 'connecting' : 'reconnecting');

      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed) {
          ws.close();
          return;
        }
        attempt = 0;
        setStatus('connected');

        // Auto re-join if user had already joined before reconnect
        if (pendingJoinRef.current) {
          sendRaw({
            type: 'join',
            ...pendingJoinRef.current,
          });
        }

        // Re-announce host canvas aspect ratio on connect/reconnect
        if (role === 'host' && lastHostAspectRef.current !== null) {
          sendRaw({ type: 'canvas:resize', aspectRatio: lastHostAspectRef.current });
        }

        pingTimer = window.setInterval(() => {
          sendRaw({ type: 'ping' });
        }, 20_000);
      };

      ws.onmessage = (event) => {
        let msg: ServerMessage;
        try {
          msg = JSON.parse(String(event.data)) as ServerMessage;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'state:init': {
            setSelfId(msg.selfId);
            if (Number.isFinite(msg.aspectRatio) && msg.aspectRatio > 0) {
              setHostAspectRatio(msg.aspectRatio);
            }
            participantsMapRef.current.clear();
            for (const p of msg.participants) {
              participantsMapRef.current.set(p.id, p);
            }
            syncParticipantsState();

            strokesRef.current = msg.strokes.map((s) => ({
              ...s,
              points: [...s.points],
            }));
            strokeMapRef.current.clear();
            for (const s of strokesRef.current) {
              strokeMapRef.current.set(s.id, s);
            }
            setStrokesCount(strokesRef.current.length);
            callbacksRef.current.onStateInit?.(strokesRef.current);
            break;
          }

          case 'user:joined': {
            participantsMapRef.current.set(msg.participant.id, msg.participant);
            syncParticipantsState();
            break;
          }

          case 'user:updated': {
            participantsMapRef.current.set(msg.participant.id, msg.participant);
            syncParticipantsState();
            break;
          }

          case 'user:left': {
            if (participantsMapRef.current.delete(msg.userId)) {
              syncParticipantsState();
            }
            break;
          }

          case 'cursor:moved': {
            const p = participantsMapRef.current.get(msg.userId);
            if (p) {
              const drawingChanged = p.drawing !== msg.drawing;
              p.x = msg.x;
              p.y = msg.y;
              p.drawing = msg.drawing;
              if (drawingChanged) {
                syncParticipantsState();
              }
            }
            break;
          }

          case 'stroke:started': {
            // Idempotency guard against duplicates during reconnect races
            if (strokeMapRef.current.has(msg.stroke.id)) break;
            const clone: Stroke = {
              ...msg.stroke,
              points: [...msg.stroke.points],
            };
            strokesRef.current.push(clone);
            strokeMapRef.current.set(clone.id, clone);
            setStrokesCount(strokesRef.current.length);

            const p = participantsMapRef.current.get(msg.stroke.userId);
            if (p && msg.stroke.points.length > 0) {
              const pt = msg.stroke.points[0];
              p.x = pt.x;
              p.y = pt.y;
              p.drawing = true;
              p.color = msg.stroke.color;
              p.size = msg.stroke.size;
              syncParticipantsState();
            }
            callbacksRef.current.onStrokeAdded?.(clone);
            break;
          }

          case 'stroke:points': {
            const target = strokeMapRef.current.get(msg.strokeId);
            if (!target) break;
            target.points.push(...msg.points);
            const last = msg.points[msg.points.length - 1];
            if (last) {
              const p = participantsMapRef.current.get(target.userId);
              if (p) {
                p.x = last.x;
                p.y = last.y;
                p.drawing = true;
              }
            }
            callbacksRef.current.onStrokePoints?.(msg.strokeId, msg.points);
            break;
          }

          case 'stroke:ended': {
            const target = strokeMapRef.current.get(msg.strokeId);
            if (target) {
              const p = participantsMapRef.current.get(target.userId);
              if (p && p.drawing) {
                p.drawing = false;
                syncParticipantsState();
              }
            }
            callbacksRef.current.onStrokeEnded?.(msg.strokeId);
            break;
          }

          case 'stroke:removed': {
            const idx = strokesRef.current.findIndex((s) => s.id === msg.strokeId);
            if (idx !== -1) {
              strokesRef.current.splice(idx, 1);
              strokeMapRef.current.delete(msg.strokeId);
              setStrokesCount(strokesRef.current.length);
            }
            callbacksRef.current.onStrokeRemoved?.(msg.strokeId);
            break;
          }

          case 'canvas:cleared': {
            strokesRef.current = [];
            strokeMapRef.current.clear();
            setStrokesCount(0);
            callbacksRef.current.onCanvasCleared?.();
            break;
          }

          case 'canvas:resized': {
            if (Number.isFinite(msg.aspectRatio) && msg.aspectRatio > 0) {
              setHostAspectRatio(msg.aspectRatio);
            }
            break;
          }

          case 'pong':
            break;
        }
      };

      ws.onclose = () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (disposed) {
          setStatus('disconnected');
          return;
        }
        attempt += 1;
        setStatus('reconnecting');
        const delay = Math.min(4000, 400 * Math.pow(1.6, attempt));
        reconnectTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();

    return () => {
      disposed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [roomId, role, sendRaw, syncParticipantsState]);

  const join = useCallback(
    (payload: { name: string; color: string; size: number; sensorMode: SensorMode }) => {
      pendingJoinRef.current = payload;
      sendRaw({ type: 'join', ...payload });
    },
    [sendRaw],
  );

  const leave = useCallback(() => {
    pendingJoinRef.current = null;
    sendRaw({ type: 'leave' });
  }, [sendRaw]);

  const updateUser = useCallback(
    (patch: { name?: string; color?: string; size?: number; sensorMode?: SensorMode }) => {
      if (pendingJoinRef.current) {
        pendingJoinRef.current = {
          ...pendingJoinRef.current,
          ...patch,
        };
      }
      sendRaw({ type: 'user:update', ...patch });
    },
    [sendRaw],
  );

  const sendCursor = useCallback(
    (x: number, y: number, drawing: boolean) => {
      sendRaw({ type: 'cursor', x, y, drawing });
    },
    [sendRaw],
  );

  const startStroke = useCallback(
    (strokeId: string, x: number, y: number, color: string, size: number) => {
      // Optimistically store local stroke so rendering is instantaneous
      if (!strokeMapRef.current.has(strokeId)) {
        const selfParticipant = participantsMapRef.current.get(clientIdRef.current);
        const optimistic: Stroke = {
          id: strokeId,
          userId: clientIdRef.current,
          userName: selfParticipant?.name || pendingJoinRef.current?.name || 'Ty',
          color,
          size,
          points: [{ x, y }],
          createdAt: Date.now(),
        };
        strokesRef.current.push(optimistic);
        strokeMapRef.current.set(strokeId, optimistic);
        setStrokesCount(strokesRef.current.length);
        callbacksRef.current.onStrokeAdded?.(optimistic);
      }
      sendRaw({ type: 'stroke:start', strokeId, x, y, color, size });
    },
    [sendRaw],
  );

  const sendStrokePoints = useCallback(
    (strokeId: string, points: NormalizedPoint[]) => {
      if (points.length === 0) return;
      const target = strokeMapRef.current.get(strokeId);
      if (target) {
        target.points.push(...points);
      }
      callbacksRef.current.onStrokePoints?.(strokeId, points);
      sendRaw({ type: 'stroke:point', strokeId, points });
    },
    [sendRaw],
  );

  const endStroke = useCallback(
    (strokeId: string) => {
      sendRaw({ type: 'stroke:end', strokeId });
      callbacksRef.current.onStrokeEnded?.(strokeId);
    },
    [sendRaw],
  );

  const undoStroke = useCallback(
    (strokeId?: string) => {
      sendRaw({ type: 'stroke:undo', strokeId });
    },
    [sendRaw],
  );

  const clearCanvas = useCallback(() => {
    sendRaw({ type: 'canvas:clear' });
  }, [sendRaw]);

  const sendCanvasAspectRatio = useCallback(
    (aspectRatio: number) => {
      if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) return;
      const rounded = Math.round(aspectRatio * 1000) / 1000;
      if (lastHostAspectRef.current !== null && Math.abs(lastHostAspectRef.current - rounded) < 0.005) {
        return;
      }
      lastHostAspectRef.current = rounded;
      setHostAspectRatio(rounded);
      sendRaw({ type: 'canvas:resize', aspectRatio: rounded });
    },
    [sendRaw],
  );

  return {
    status,
    selfId: selfId || clientIdRef.current,
    hostAspectRatio,
    participants,
    participantsMapRef,
    strokesRef,
    strokesCount,
    join,
    leave,
    updateUser,
    sendCursor,
    startStroke,
    sendStrokePoints,
    endStroke,
    undoStroke,
    clearCanvas,
    sendCanvasAspectRatio,
  };
}
