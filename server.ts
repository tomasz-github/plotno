import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  ClientMessage,
  ClientRole,
  NetworkCandidate,
  NetworkInfoResponse,
  NormalizedPoint,
  Participant,
  SensorMode,
  ServerMessage,
  Stroke,
} from './shared/types.ts';
import {
  clamp01,
  isValidHexColor,
  sanitizeRoomCode,
} from './shared/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const MAX_STROKES_PER_ROOM = 3000;
const MAX_POINTS_PER_STROKE = 2000;
const ROOM_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const EMPTY_ROOM_TTL_MS = 30 * 60 * 1000;

interface ConnectedClient {
  id: string;
  roomId: string;
  role: ClientRole;
  ws: WebSocket;
  isAlive: boolean;
  participant: Participant | null;
}

interface RoomState {
  id: string;
  clients: Map<string, ConnectedClient>;
  strokes: Stroke[];
  strokeMap: Map<string, Stroke>;
  lastActiveAt: number;
}

const rooms = new Map<string, RoomState>();

function getOrCreateRoom(roomId: string): RoomState {
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      id: roomId,
      clients: new Map(),
      strokes: [],
      strokeMap: new Map(),
      lastActiveAt: Date.now(),
    };
    rooms.set(roomId, room);
  }
  room.lastActiveAt = Date.now();
  return room;
}

function getRoomParticipants(room: RoomState): Participant[] {
  const list: Participant[] = [];
  for (const client of room.clients.values()) {
    if (client.participant) {
      list.push(client.participant);
    }
  }
  return list;
}

function sendJson(ws: WebSocket, message: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function broadcast(room: RoomState, message: ServerMessage, excludeClientId?: string): void {
  const serialized = JSON.stringify(message);
  for (const client of room.clients.values()) {
    if (excludeClientId && client.id === excludeClientId) continue;
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(serialized);
    }
  }
}

function sanitizeName(raw: unknown): string {
  if (typeof raw !== 'string') return 'Gość';
  const trimmed = raw.trim().replace(/\s+/g, ' ').slice(0, 24);
  return trimmed.length > 0 ? trimmed : 'Gość';
}

function sanitizeSensorMode(raw: unknown): SensorMode {
  if (raw === 'tilt' || raw === 'motion' || raw === 'touch') return raw;
  return 'tilt';
}

function sanitizeSize(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 8;
  return Math.max(2, Math.min(32, Math.round(num)));
}

function sanitizeColor(raw: unknown): string {
  if (typeof raw === 'string' && isValidHexColor(raw)) return raw;
  return '#1D4ED8';
}

function sanitizePoint(raw: unknown): NormalizedPoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as { x?: unknown; y?: unknown };
  const x = Number(candidate.x);
  const y = Number(candidate.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x: clamp01(x), y: clamp01(y) };
}

function sanitizeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

function collectLanUrls(port: number): NetworkCandidate[] {
  const candidates: NetworkCandidate[] = [];
  const interfaces = os.networkInterfaces();

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      // Prioritize typical home/office Wi-Fi LAN ranges
      const isPrivate =
        entry.address.startsWith('192.168.') ||
        entry.address.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(entry.address);
      if (!isPrivate) continue;

      candidates.push({
        label: `Wi-Fi (${ifaceName}) · ${entry.address}`,
        url: `http://${entry.address}:${port}`,
        kind: 'lan',
        isSecure: false,
      });
    }
  }

  return candidates;
}

function pruneOldStrokes(room: RoomState): void {
  while (room.strokes.length > MAX_STROKES_PER_ROOM) {
    const oldest = room.strokes.shift();
    if (oldest) {
      room.strokeMap.delete(oldest.id);
    }
  }
}

async function startServer(): Promise<void> {
  const app = express();
  const server = http.createServer(app);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/network-info', (_req, res) => {
    const rawAppUrl = process.env.APP_URL?.trim();
    const validAppUrl =
      rawAppUrl && rawAppUrl !== 'MY_APP_URL' && /^https?:\/\//i.test(rawAppUrl)
        ? rawAppUrl.replace(/\/+$/, '')
        : null;

    const payload: NetworkInfoResponse = {
      port: PORT,
      lanUrls: collectLanUrls(PORT),
      appUrl: validAppUrl,
    };
    res.json(payload);
  });

  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const reqUrl = new URL(req.url || '/ws', `http://localhost:${PORT}`);
    const roomId = sanitizeRoomCode(reqUrl.searchParams.get('room'));
    const roleParam = reqUrl.searchParams.get('role');
    const role: ClientRole = roleParam === 'mobile' ? 'mobile' : 'host';
    const clientId =
      sanitizeId(reqUrl.searchParams.get('clientId')) ||
      `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

    const room = getOrCreateRoom(roomId);

    // Replace existing socket cleanly if same clientId reconnects
    const existing = room.clients.get(clientId);
    if (existing && existing.ws !== ws) {
      existing.ws.terminate();
      room.clients.delete(clientId);
    }

    const client: ConnectedClient = {
      id: clientId,
      roomId,
      role,
      ws,
      isAlive: true,
      participant: null,
    };
    room.clients.set(clientId, client);

    // Immediately send authoritative room snapshot
    sendJson(ws, {
      type: 'state:init',
      roomId,
      selfId: clientId,
      participants: getRoomParticipants(room),
      strokes: room.strokes,
    });

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', (data) => {
      client.isAlive = true;
      room.lastActiveAt = Date.now();

      let parsed: ClientMessage;
      try {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        if (text.length > 64_000) return;
        parsed = JSON.parse(text) as ClientMessage;
      } catch {
        return;
      }

      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        return;
      }

      switch (parsed.type) {
        case 'ping': {
          sendJson(ws, { type: 'pong' });
          break;
        }

        case 'join': {
          const participant: Participant = {
            id: clientId,
            name: sanitizeName(parsed.name),
            role,
            color: sanitizeColor(parsed.color),
            size: sanitizeSize(parsed.size),
            x: 0.5,
            y: 0.5,
            drawing: false,
            sensorMode: sanitizeSensorMode(parsed.sensorMode),
            connectedAt: Date.now(),
          };
          client.participant = participant;
          broadcast(room, { type: 'user:joined', participant });
          break;
        }

        case 'user:update': {
          if (!client.participant) break;
          if (parsed.name !== undefined) {
            client.participant.name = sanitizeName(parsed.name);
          }
          if (parsed.color !== undefined) {
            client.participant.color = sanitizeColor(parsed.color);
          }
          if (parsed.size !== undefined) {
            client.participant.size = sanitizeSize(parsed.size);
          }
          if (parsed.sensorMode !== undefined) {
            client.participant.sensorMode = sanitizeSensorMode(parsed.sensorMode);
          }
          broadcast(room, { type: 'user:updated', participant: client.participant });
          break;
        }

        case 'cursor': {
          const x = clamp01(Number(parsed.x));
          const y = clamp01(Number(parsed.y));
          const drawing = Boolean(parsed.drawing);
          if (client.participant) {
            client.participant.x = x;
            client.participant.y = y;
            client.participant.drawing = drawing;
          }
          broadcast(
            room,
            {
              type: 'cursor:moved',
              userId: clientId,
              x,
              y,
              drawing,
            },
            clientId,
          );
          break;
        }

        case 'stroke:start': {
          const strokeId = sanitizeId(parsed.strokeId);
          if (!strokeId) break;
          // Idempotency guard: ignore duplicate stroke starts
          if (room.strokeMap.has(strokeId)) break;

          const startPoint: NormalizedPoint = {
            x: clamp01(Number(parsed.x)),
            y: clamp01(Number(parsed.y)),
          };
          const color = sanitizeColor(parsed.color || client.participant?.color);
          const size = sanitizeSize(parsed.size ?? client.participant?.size ?? 8);
          const userName = client.participant?.name || (role === 'host' ? 'Ekran' : 'Gość');

          const stroke: Stroke = {
            id: strokeId,
            userId: clientId,
            userName,
            color,
            size,
            points: [startPoint],
            createdAt: Date.now(),
          };

          room.strokes.push(stroke);
          room.strokeMap.set(strokeId, stroke);
          pruneOldStrokes(room);

          if (client.participant) {
            client.participant.x = startPoint.x;
            client.participant.y = startPoint.y;
            client.participant.drawing = true;
            client.participant.color = color;
            client.participant.size = size;
          }

          broadcast(room, { type: 'stroke:started', stroke });
          break;
        }

        case 'stroke:point': {
          const strokeId = sanitizeId(parsed.strokeId);
          if (!strokeId || !Array.isArray(parsed.points)) break;
          const stroke = room.strokeMap.get(strokeId);
          if (!stroke || stroke.userId !== clientId) break;
          if (stroke.points.length >= MAX_POINTS_PER_STROKE) break;

          const accepted: NormalizedPoint[] = [];
          const remaining = MAX_POINTS_PER_STROKE - stroke.points.length;
          const batch = parsed.points.slice(0, Math.min(60, remaining));
          for (const rawPt of batch) {
            const pt = sanitizePoint(rawPt);
            if (pt) {
              stroke.points.push(pt);
              accepted.push(pt);
            }
          }

          if (accepted.length > 0) {
            const last = accepted[accepted.length - 1];
            if (client.participant) {
              client.participant.x = last.x;
              client.participant.y = last.y;
              client.participant.drawing = true;
            }
            broadcast(
              room,
              { type: 'stroke:points', strokeId, points: accepted },
              clientId,
            );
          }
          break;
        }

        case 'stroke:end': {
          const strokeId = sanitizeId(parsed.strokeId);
          if (!strokeId) break;
          if (client.participant) {
            client.participant.drawing = false;
          }
          broadcast(room, { type: 'stroke:ended', strokeId }, clientId);
          break;
        }

        case 'stroke:undo': {
          const requestedId = sanitizeId(parsed.strokeId);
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

          if (targetIndex !== -1) {
            const [removed] = room.strokes.splice(targetIndex, 1);
            room.strokeMap.delete(removed.id);
            broadcast(room, { type: 'stroke:removed', strokeId: removed.id });
          }
          break;
        }

        case 'canvas:clear': {
          room.strokes = [];
          room.strokeMap.clear();
          broadcast(room, { type: 'canvas:cleared' });
          break;
        }
      }
    });

    ws.on('close', () => {
      const current = room.clients.get(clientId);
      if (current && current.ws === ws) {
        room.clients.delete(clientId);
        if (current.participant) {
          broadcast(room, { type: 'user:left', userId: clientId });
        }
      }
      room.lastActiveAt = Date.now();
    });

    ws.on('error', () => {
      ws.terminate();
    });
  });

  // Periodic heartbeat to purge disconnected mobile devices cleanly
  const heartbeatInterval = setInterval(() => {
    for (const room of rooms.values()) {
      for (const client of room.clients.values()) {
        if (!client.isAlive) {
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.ping();
        }
      }
    }
  }, 25_000);

  // Clean up empty stale rooms
  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [roomId, room] of rooms.entries()) {
      if (room.clients.size === 0 && now - room.lastActiveAt > EMPTY_ROOM_TTL_MS) {
        rooms.delete(roomId);
      }
    }
  }, ROOM_CLEANUP_INTERVAL_MS);

  server.on('close', () => {
    clearInterval(heartbeatInterval);
    clearInterval(cleanupInterval);
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build not found');
      }
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    const lanUrls = collectLanUrls(PORT);
    console.log(`Ruchome Płótno nasłuchuje na http://localhost:${PORT}`);
    if (lanUrls.length > 0) {
      console.log(`Adresy w sieci lokalnej Wi-Fi: ${lanUrls.map((c) => c.url).join(', ')}`);
    }
  });
}

startServer().catch((err) => {
  console.error('Błąd uruchamiania serwera:', err);
  process.exit(1);
});
