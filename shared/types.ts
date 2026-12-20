export type ClientRole = 'host' | 'mobile';

export type SensorMode = 'tilt' | 'motion' | 'touch';

export interface NormalizedPoint {
  x: number; // 0..1
  y: number; // 0..1
}

export interface Stroke {
  id: string;
  userId: string;
  userName: string;
  color: string;
  size: number; // stroke width in base 1000px reference canvas units (e.g. 3..24)
  points: NormalizedPoint[];
  createdAt: number;
}

export interface Participant {
  id: string;
  name: string;
  role: ClientRole;
  color: string;
  size: number;
  x: number; // 0..1
  y: number; // 0..1
  drawing: boolean;
  sensorMode: SensorMode;
  connectedAt: number;
}

export interface NetworkCandidate {
  label: string;
  url: string;
  kind: 'lan' | 'public' | 'current';
  isSecure: boolean;
}

export interface NetworkInfoResponse {
  port: number;
  lanUrls: NetworkCandidate[];
  appUrl: string | null;
}

// Color palette curated for high contrast and rich pigment clarity on gallery white paper
export interface PigmentSwatch {
  name: string;
  hex: string;
}

export const PIGMENT_PALETTE: PigmentSwatch[] = [
  { name: 'Grafit', hex: '#18181B' },
  { name: 'Kobalt', hex: '#1D4ED8' },
  { name: 'Cynober', hex: '#DC2626' },
  { name: 'Szmaragd', hex: '#059669' },
  { name: 'Bursztyn', hex: '#D97706' },
  { name: 'Fiolet', hex: '#7C3AED' },
  { name: 'Turkus', hex: '#0D9488' },
  { name: 'Koral', hex: '#E11D48' },
  { name: 'Granat', hex: '#1E3A8A' },
  { name: 'Oliwkowy', hex: '#4D7C0F' },
  { name: 'Magenta', hex: '#C026D3' },
  { name: 'Sienna', hex: '#B45309' },
];

export const BRUSH_SIZES = [
  { label: 'Cienki', value: 4, previewPx: 6 },
  { label: 'Średni', value: 8, previewPx: 11 },
  { label: 'Gruby', value: 16, previewPx: 18 },
] as const;

export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRoomCode(length = 4): string {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += ROOM_CODE_ALPHABET[Math.floor(Math.random() * ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

export function sanitizeRoomCode(raw: string | null | undefined): string {
  if (!raw) return 'RYS1';
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return cleaned.length >= 2 ? cleaned : 'RYS1';
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

export function isValidHexColor(color: string): boolean {
  return /^#[0-9A-Fa-f]{6}$/.test(color);
}

// Client -> Server WebSocket messages
export type ClientMessage =
  | {
      type: 'join';
      name: string;
      color: string;
      size: number;
      sensorMode: SensorMode;
    }
  | {
      type: 'cursor';
      x: number;
      y: number;
      drawing: boolean;
    }
  | {
      type: 'stroke:start';
      strokeId: string;
      x: number;
      y: number;
      color: string;
      size: number;
    }
  | {
      type: 'stroke:point';
      strokeId: string;
      points: NormalizedPoint[];
    }
  | {
      type: 'stroke:end';
      strokeId: string;
    }
  | {
      type: 'user:update';
      name?: string;
      color?: string;
      size?: number;
      sensorMode?: SensorMode;
    }
  | {
      type: 'stroke:undo';
      strokeId?: string;
    }
  | {
      type: 'canvas:clear';
    }
  | {
      type: 'canvas:resize';
      aspectRatio: number;
    }
  | {
      type: 'leave';
    }
  | {
      type: 'ping';
    };

// Server -> Client WebSocket messages
export type ServerMessage =
  | {
      type: 'state:init';
      roomId: string;
      selfId: string;
      aspectRatio: number;
      participants: Participant[];
      strokes: Stroke[];
    }
  | {
      type: 'user:joined';
      participant: Participant;
    }
  | {
      type: 'user:left';
      userId: string;
    }
  | {
      type: 'user:updated';
      participant: Participant;
    }
  | {
      type: 'cursor:moved';
      userId: string;
      x: number;
      y: number;
      drawing: boolean;
    }
  | {
      type: 'stroke:started';
      stroke: Stroke;
    }
  | {
      type: 'stroke:points';
      strokeId: string;
      points: NormalizedPoint[];
    }
  | {
      type: 'stroke:ended';
      strokeId: string;
    }
  | {
      type: 'stroke:removed';
      strokeId: string;
    }
  | {
      type: 'canvas:cleared';
    }
  | {
      type: 'canvas:resized';
      aspectRatio: number;
    }
  | {
      type: 'pong';
    };
