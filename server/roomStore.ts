import type {
  ClientRole,
  NormalizedPoint,
  Participant,
  SensorMode,
  Stroke,
} from '../shared/types.ts';
import { clamp01, isValidHexColor } from '../shared/types.ts';

export const DEFAULT_MAX_STROKES_PER_ROOM = 3000;
export const DEFAULT_MAX_POINTS_PER_STROKE = 2000;
export const DEFAULT_MAX_POINTS_PER_BATCH = 60;

export function sanitizeName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Gość';
  const trimmed = raw.trim().replace(/\s+/g, ' ').slice(0, 24);
  return trimmed.length > 0 ? trimmed : 'Gość';
}

export function sanitizeSensorMode(raw: unknown): SensorMode {
  if (raw === 'tilt' || raw === 'motion' || raw === 'touch') return raw;
  return 'tilt';
}

export function sanitizeSize(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 8;
  return Math.max(2, Math.min(32, Math.round(num)));
}

export function sanitizeColor(raw: unknown): string {
  if (typeof raw === 'string' && isValidHexColor(raw)) return raw;
  return '#1D4ED8';
}

export function sanitizePoint(raw: unknown): NormalizedPoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as { x?: unknown; y?: unknown };
  if (typeof candidate.x !== 'number' && typeof candidate.x !== 'string') return null;
  if (typeof candidate.y !== 'number' && typeof candidate.y !== 'string') return null;
  const x = Number(candidate.x);
  const y = Number(candidate.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: clamp01(x), y: clamp01(y) };
}

export function sanitizeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

export const DEFAULT_ASPECT_RATIO = 1.5;

export function sanitizeAspectRatio(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_ASPECT_RATIO;
  return Math.max(0.4, Math.min(3.5, Math.round(num * 1000) / 1000));
}

export interface RoomData {
  id: string;
  aspectRatio: number;
  participants: Map<string, Participant>;
  strokes: Stroke[];
  strokeMap: Map<string, Stroke>;
  lastActiveAt: number;
}

export interface RoomStoreOptions {
  maxStrokesPerRoom?: number;
  maxPointsPerStroke?: number;
  maxPointsPerBatch?: number;
}

export class RoomStore {
  private readonly maxStrokes: number;
  private readonly maxPointsPerStroke: number;
  private readonly maxPointsPerBatch: number;
  private readonly rooms = new Map<string, RoomData>();

  constructor(options: RoomStoreOptions = {}) {
    this.maxStrokes = options.maxStrokesPerRoom ?? DEFAULT_MAX_STROKES_PER_ROOM;
    this.maxPointsPerStroke = options.maxPointsPerStroke ?? DEFAULT_MAX_POINTS_PER_STROKE;
    this.maxPointsPerBatch = options.maxPointsPerBatch ?? DEFAULT_MAX_POINTS_PER_BATCH;
  }

  getOrCreateRoom(roomId: string, now = Date.now()): RoomData {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = {
        id: roomId,
        aspectRatio: DEFAULT_ASPECT_RATIO,
        participants: new Map(),
        strokes: [],
        strokeMap: new Map(),
        lastActiveAt: now,
      };
      this.rooms.set(roomId, room);
    }
    room.lastActiveAt = now;
    return room;
  }

  getAspectRatio(roomId: string): number {
    const room = this.rooms.get(roomId);
    return room ? room.aspectRatio : DEFAULT_ASPECT_RATIO;
  }

  setAspectRatio(roomId: string, rawRatio: unknown, now = Date.now()): number {
    const room = this.getOrCreateRoom(roomId, now);
    room.aspectRatio = sanitizeAspectRatio(rawRatio);
    room.lastActiveAt = now;
    return room.aspectRatio;
  }

  getRoom(roomId: string): RoomData | undefined {
    return this.rooms.get(roomId);
  }

  getParticipants(roomId: string): Participant[] {
    const room = this.rooms.get(roomId);
    if (!room) return [];
    return Array.from(room.participants.values());
  }

  getStrokes(roomId: string): Stroke[] {
    const room = this.rooms.get(roomId);
    if (!room) return [];
    return room.strokes;
  }

  joinParticipant(
    roomId: string,
    clientId: string,
    role: ClientRole,
    input: { name: unknown; color: unknown; size: unknown; sensorMode: unknown },
    now = Date.now(),
  ): Participant {
    const room = this.getOrCreateRoom(roomId, now);
    const participant: Participant = {
      id: clientId,
      name: sanitizeName(input.name),
      role,
      color: sanitizeColor(input.color),
      size: sanitizeSize(input.size),
      x: 0.5,
      y: 0.5,
      drawing: false,
      sensorMode: sanitizeSensorMode(input.sensorMode),
      connectedAt: now,
    };
    room.participants.set(clientId, participant);
    return participant;
  }

  updateParticipant(
    roomId: string,
    clientId: string,
    patch: { name?: unknown; color?: unknown; size?: unknown; sensorMode?: unknown },
    now = Date.now(),
  ): Participant | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const p = room.participants.get(clientId);
    if (!p) return null;

    if (patch.name !== undefined) p.name = sanitizeName(patch.name);
    if (patch.color !== undefined) p.color = sanitizeColor(patch.color);
    if (patch.size !== undefined) p.size = sanitizeSize(patch.size);
    if (patch.sensorMode !== undefined) p.sensorMode = sanitizeSensorMode(patch.sensorMode);
    room.lastActiveAt = now;
    return p;
  }

  removeParticipant(roomId: string, clientId: string, now = Date.now()): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    room.lastActiveAt = now;
    return room.participants.delete(clientId);
  }

  moveCursor(
    roomId: string,
    clientId: string,
    xRaw: unknown,
    yRaw: unknown,
    drawingRaw: unknown,
    now = Date.now(),
  ): { x: number; y: number; drawing: boolean } {
    const room = this.getOrCreateRoom(roomId, now);
    const x = clamp01(Number(xRaw));
    const y = clamp01(Number(yRaw));
    const drawing = Boolean(drawingRaw);
    const p = room.participants.get(clientId);
    if (p) {
      p.x = x;
      p.y = y;
      p.drawing = drawing;
    }
    return { x, y, drawing };
  }

  startStroke(
    roomId: string,
    clientId: string,
    role: ClientRole,
    input: { strokeId: unknown; x: unknown; y: unknown; color: unknown; size: unknown },
    now = Date.now(),
  ): Stroke | null {
    const strokeId = sanitizeId(input.strokeId);
    if (!strokeId) return null;

    const room = this.getOrCreateRoom(roomId, now);
    // Idempotency guard against duplicate stroke starts
    if (room.strokeMap.has(strokeId)) return null;

    const p = room.participants.get(clientId);
    const startPoint: NormalizedPoint = {
      x: clamp01(Number(input.x)),
      y: clamp01(Number(input.y)),
    };
    const color = sanitizeColor(input.color ?? p?.color);
    const size = sanitizeSize(input.size ?? p?.size ?? 8);
    const userName = p?.name || (role === 'host' ? 'Ekran' : 'Gość');

    const stroke: Stroke = {
      id: strokeId,
      userId: clientId,
      userName,
      color,
      size,
      points: [startPoint],
      createdAt: now,
    };

    room.strokes.push(stroke);
    room.strokeMap.set(strokeId, stroke);

    while (room.strokes.length > this.maxStrokes) {
      const oldest = room.strokes.shift();
      if (oldest) {
        room.strokeMap.delete(oldest.id);
      }
    }

    if (p) {
      p.x = startPoint.x;
      p.y = startPoint.y;
      p.drawing = true;
      p.color = color;
      p.size = size;
    }

    return stroke;
  }

  appendStrokePoints(
    roomId: string,
    clientId: string,
    strokeIdRaw: unknown,
    pointsRaw: unknown,
    now = Date.now(),
  ): { strokeId: string; points: NormalizedPoint[] } | null {
    const strokeId = sanitizeId(strokeIdRaw);
    if (!strokeId || !Array.isArray(pointsRaw)) return null;
    const room = this.rooms.get(roomId);
    if (!room) return null;

    const stroke = room.strokeMap.get(strokeId);
    // Strict ownership enforcement: clients can only append to their own stroke
    if (!stroke || stroke.userId !== clientId) return null;
    if (stroke.points.length >= this.maxPointsPerStroke) return null;

    const remaining = this.maxPointsPerStroke - stroke.points.length;
    const batch = pointsRaw.slice(0, Math.min(this.maxPointsPerBatch, remaining));
    const accepted: NormalizedPoint[] = [];

    for (const rawPt of batch) {
      const pt = sanitizePoint(rawPt);
      if (pt) {
        stroke.points.push(pt);
        accepted.push(pt);
      }
    }

    if (accepted.length === 0) return null;

    const last = accepted[accepted.length - 1];
    const p = room.participants.get(clientId);
    if (p) {
      p.x = last.x;
      p.y = last.y;
      p.drawing = true;
    }
    room.lastActiveAt = now;
    return { strokeId, points: accepted };
  }

  endStroke(roomId: string, clientId: string, strokeIdRaw: unknown, now = Date.now()): string | null {
    const strokeId = sanitizeId(strokeIdRaw);
    if (!strokeId) return null;
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const p = room.participants.get(clientId);
    if (p) {
      p.drawing = false;
    }
    room.lastActiveAt = now;
    return strokeId;
  }

  undoStroke(
    roomId: string,
    clientId: string,
    role: ClientRole,
    requestedIdRaw?: unknown,
    now = Date.now(),
  ): Stroke | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;

    const requestedId = sanitizeId(requestedIdRaw);
    let targetIndex = -1;

    if (requestedId) {
      const foundIdx = room.strokes.findIndex((s) => s.id === requestedId);
      if (foundIdx !== -1 && (role === 'host' || room.strokes[foundIdx].userId === clientId)) {
        targetIndex = foundIdx;
      }
    } else {
      for (let i = room.strokes.length - 1; i >= 0; i--) {
        if (role === 'host' || room.strokes[i].userId === clientId) {
          targetIndex = i;
          break;
        }
      }
    }

    if (targetIndex === -1) return null;
    const [removed] = room.strokes.splice(targetIndex, 1);
    room.strokeMap.delete(removed.id);
    room.lastActiveAt = now;
    return removed;
  }

  clearRoom(roomId: string, now = Date.now()): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    room.strokes = [];
    room.strokeMap.clear();
    room.lastActiveAt = now;
    return true;
  }

  pruneEmptyRooms(ttlMs: number, activeRoomIds: Set<string>, now = Date.now()): number {
    let deleted = 0;
    for (const [roomId, room] of this.rooms.entries()) {
      if (!activeRoomIds.has(roomId) && now - room.lastActiveAt > ttlMs) {
        this.rooms.delete(roomId);
        deleted += 1;
      }
    }
    return deleted;
  }
}
