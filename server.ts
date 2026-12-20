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
  ServerMessage,
} from './shared/types.ts';
import { sanitizeRoomCode } from './shared/types.ts';
import { RoomStore, sanitizeId } from './server/roomStore.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const ROOM_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const EMPTY_ROOM_TTL_MS = 30 * 60 * 1000;

interface ConnectedClient {
  id: string;
  roomId: string;
  role: ClientRole;
  ws: WebSocket;
  isAlive: boolean;
}

const roomStore = new RoomStore();
const roomSockets = new Map<string, Map<string, ConnectedClient>>();

function getOrCreateSocketMap(roomId: string): Map<string, ConnectedClient> {
  let sockets = roomSockets.get(roomId);
  if (!sockets) {
    sockets = new Map();
    roomSockets.set(roomId, sockets);
  }
  return sockets;
}

function sendJson(ws: WebSocket, message: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function broadcast(roomId: string, message: ServerMessage, excludeClientId?: string): void {
  const sockets = roomSockets.get(roomId);
  if (!sockets) return;
  const serialized = JSON.stringify(message);
  for (const client of sockets.values()) {
    if (excludeClientId && client.id === excludeClientId) continue;
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(serialized);
    }
  }
}

function collectLanUrls(port: number): NetworkCandidate[] {
  const candidates: NetworkCandidate[] = [];
  const interfaces = os.networkInterfaces();

  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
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

async function startServer(): Promise<void> {
  const app = express();
  const server = http.createServer(app);

  // Explicitly allow motion sensors for mobile browsers (Chrome/Samsung Internet)
  app.use((_req, res, next) => {
    res.setHeader(
      'Permissions-Policy',
      'accelerometer=(self), gyroscope=(self), magnetometer=(self)',
    );
    next();
  });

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

    roomStore.getOrCreateRoom(roomId);
    const sockets = getOrCreateSocketMap(roomId);

    // Replace existing socket cleanly if same clientId reconnects
    const existing = sockets.get(clientId);
    if (existing && existing.ws !== ws) {
      existing.ws.terminate();
      sockets.delete(clientId);
    }

    const client: ConnectedClient = {
      id: clientId,
      roomId,
      role,
      ws,
      isAlive: true,
    };
    sockets.set(clientId, client);

    sendJson(ws, {
      type: 'state:init',
      roomId,
      selfId: clientId,
      aspectRatio: roomStore.getAspectRatio(roomId),
      participants: roomStore.getParticipants(roomId),
      strokes: roomStore.getStrokes(roomId),
    });

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', (data) => {
      client.isAlive = true;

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
          const participant = roomStore.joinParticipant(roomId, clientId, role, parsed);
          broadcast(roomId, { type: 'user:joined', participant });
          break;
        }

        case 'leave': {
          if (roomStore.removeParticipant(roomId, clientId)) {
            broadcast(roomId, { type: 'user:left', userId: clientId });
          }
          break;
        }

        case 'user:update': {
          const updated = roomStore.updateParticipant(roomId, clientId, parsed);
          if (updated) {
            broadcast(roomId, { type: 'user:updated', participant: updated });
          }
          break;
        }

        case 'cursor': {
          const cursor = roomStore.moveCursor(
            roomId,
            clientId,
            parsed.x,
            parsed.y,
            parsed.drawing,
          );
          broadcast(
            roomId,
            {
              type: 'cursor:moved',
              userId: clientId,
              x: cursor.x,
              y: cursor.y,
              drawing: cursor.drawing,
            },
            clientId,
          );
          break;
        }

        case 'stroke:start': {
          const stroke = roomStore.startStroke(roomId, clientId, role, parsed);
          if (stroke) {
            broadcast(roomId, { type: 'stroke:started', stroke });
          }
          break;
        }

        case 'stroke:point': {
          const result = roomStore.appendStrokePoints(
            roomId,
            clientId,
            parsed.strokeId,
            parsed.points,
          );
          if (result) {
            broadcast(
              roomId,
              { type: 'stroke:points', strokeId: result.strokeId, points: result.points },
              clientId,
            );
          }
          break;
        }

        case 'stroke:end': {
          const strokeId = roomStore.endStroke(roomId, clientId, parsed.strokeId);
          if (strokeId) {
            broadcast(roomId, { type: 'stroke:ended', strokeId }, clientId);
          }
          break;
        }

        case 'stroke:undo': {
          const removed = roomStore.undoStroke(roomId, clientId, role, parsed.strokeId);
          if (removed) {
            broadcast(roomId, { type: 'stroke:removed', strokeId: removed.id });
          }
          break;
        }

        case 'canvas:clear': {
          if (roomStore.clearRoom(roomId)) {
            broadcast(roomId, { type: 'canvas:cleared' });
          }
          break;
        }

        case 'canvas:resize': {
          if (role !== 'host') break;
          const aspectRatio = roomStore.setAspectRatio(roomId, parsed.aspectRatio);
          broadcast(roomId, { type: 'canvas:resized', aspectRatio }, clientId);
          break;
        }
      }
    });

    ws.on('close', () => {
      const current = sockets.get(clientId);
      if (current && current.ws === ws) {
        sockets.delete(clientId);
        if (roomStore.removeParticipant(roomId, clientId)) {
          broadcast(roomId, { type: 'user:left', userId: clientId });
        }
        if (sockets.size === 0) {
          roomSockets.delete(roomId);
        }
      }
    });

    ws.on('error', () => {
      ws.terminate();
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const sockets of roomSockets.values()) {
      for (const client of sockets.values()) {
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

  const cleanupInterval = setInterval(() => {
    const activeRoomIds = new Set(roomSockets.keys());
    roomStore.pruneEmptyRooms(EMPTY_ROOM_TTL_MS, activeRoomIds);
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
