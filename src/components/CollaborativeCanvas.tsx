import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react';
import type { MutableRefObject, PointerEvent as ReactPointerEvent } from 'react';
import type { NormalizedPoint, Participant, Stroke } from '../../shared/types';
import { clamp01 } from '../../shared/types';

export interface CollaborativeCanvasHandle {
  exportPng: (roomCode: string) => void;
  redraw: (fullRebuild?: boolean) => void;
}

interface CollaborativeCanvasProps {
  strokesRef: MutableRefObject<Stroke[]>;
  participantsMapRef: MutableRefObject<Map<string, Participant>>;
  selfId: string;
  showGrid: boolean;
  hostColor: string;
  hostSize: number;
  allowPointerDraw: boolean;
  onLocalStrokeStart: (strokeId: string, x: number, y: number, color: string, size: number) => void;
  onLocalStrokePoints: (strokeId: string, points: NormalizedPoint[]) => void;
  onLocalStrokeEnd: (strokeId: string) => void;
  onAspectRatioChange?: (aspectRatio: number) => void;
}

interface SmoothCursor {
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  color: string;
  name: string;
  drawing: boolean;
  size: number;
}

function drawSmoothStroke(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  width: number,
  height: number,
): void {
  const pts = stroke.points;
  if (pts.length === 0) return;

  const scaleFactor = Math.max(0.55, Math.min(1.6, Math.min(width, height) / 800));
  const lineWidth = Math.max(1.5, stroke.size * scaleFactor);

  ctx.strokeStyle = stroke.color;
  ctx.fillStyle = stroke.color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0].x * width, pts[0].y * height, lineWidth * 0.5, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(pts[0].x * width, pts[0].y * height);

  if (pts.length === 2) {
    ctx.lineTo(pts[1].x * width, pts[1].y * height);
  } else {
    for (let i = 1; i < pts.length - 1; i++) {
      const currX = pts[i].x * width;
      const currY = pts[i].y * height;
      const nextX = pts[i + 1].x * width;
      const nextY = pts[i + 1].y * height;
      const midX = (currX + nextX) * 0.5;
      const midY = (currY + nextY) * 0.5;
      ctx.quadraticCurveTo(currX, currY, midX, midY);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x * width, last.y * height);
  }

  ctx.stroke();
}

export const CollaborativeCanvas = forwardRef<CollaborativeCanvasHandle, CollaborativeCanvasProps>(
  function CollaborativeCanvas(
    {
      strokesRef,
      participantsMapRef,
      selfId,
      showGrid,
      hostColor,
      hostSize,
      allowPointerDraw,
      onLocalStrokeStart,
      onLocalStrokePoints,
      onLocalStrokeEnd,
      onAspectRatioChange,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const inkCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const cursorCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const committedCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const committedCountRef = useRef<number>(0);
    const lastCommittedStrokeIdRef = useRef<string | null>(null);
    const sizeRef = useRef<{ width: number; height: number; dpr: number }>({
      width: 1,
      height: 1,
      dpr: 1,
    });
    const smoothCursorsRef = useRef<Map<string, SmoothCursor>>(new Map());
    const inkDirtyRef = useRef<boolean>(true);
    const fullRebuildRef = useRef<boolean>(true);
    const activePointerStrokeRef = useRef<string | null>(null);
    const pendingPointsRef = useRef<NormalizedPoint[]>([]);
    const flushTimerRef = useRef<number | null>(null);

    const drawInkLayer = useCallback(() => {
      const canvas = inkCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const { width, height, dpr } = sizeRef.current;

      if (!committedCanvasRef.current) {
        committedCanvasRef.current = document.createElement('canvas');
      }
      const cache = committedCanvasRef.current;
      if (cache.width !== canvas.width || cache.height !== canvas.height) {
        cache.width = canvas.width;
        cache.height = canvas.height;
        fullRebuildRef.current = true;
      }
      const cacheCtx = cache.getContext('2d');
      if (!cacheCtx) return;

      const strokes = strokesRef.current;
      // Rebuild cache whenever strokes were cleared, undone, pruned, or resized
      const expectedLastId =
        committedCountRef.current > 0 && committedCountRef.current <= strokes.length
          ? strokes[committedCountRef.current - 1]?.id ?? null
          : null;
      const LIVE_TAIL_COUNT = 24;
      if (
        fullRebuildRef.current ||
        strokes.length < committedCountRef.current ||
        expectedLastId !== lastCommittedStrokeIdRef.current
      ) {
        cacheCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        cacheCtx.clearRect(0, 0, width, height);
        const keepLive = Math.min(strokes.length, LIVE_TAIL_COUNT);
        const commitEnd = Math.max(0, strokes.length - keepLive);
        for (let i = 0; i < commitEnd; i++) {
          drawSmoothStroke(cacheCtx, strokes[i], width, height);
        }
        committedCountRef.current = commitEnd;
        lastCommittedStrokeIdRef.current =
          commitEnd > 0 ? strokes[commitEnd - 1].id : null;
        fullRebuildRef.current = false;
      } else {
        // Incrementally bake older completed strokes into the cache
        const targetCommitEnd = Math.max(
          committedCountRef.current,
          strokes.length - LIVE_TAIL_COUNT,
        );
        if (targetCommitEnd > committedCountRef.current) {
          cacheCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
          for (let i = committedCountRef.current; i < targetCommitEnd; i++) {
            drawSmoothStroke(cacheCtx, strokes[i], width, height);
          }
          committedCountRef.current = targetCommitEnd;
          lastCommittedStrokeIdRef.current =
            targetCommitEnd > 0 ? strokes[targetCommitEnd - 1].id : null;
        }
      }

      // Composite cached layer + redraw only the newest few active strokes
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(cache, 0, 0);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (let i = committedCountRef.current; i < strokes.length; i++) {
        drawSmoothStroke(ctx, strokes[i], width, height);
      }
      inkDirtyRef.current = false;
    }, [strokesRef]);

    const resizeCanvases = useCallback(() => {
      const container = containerRef.current;
      const inkCanvas = inkCanvasRef.current;
      const cursorCanvas = cursorCanvasRef.current;
      if (!container || !inkCanvas || !cursorCanvas) return;

      const rect = container.getBoundingClientRect();
      const width = Math.max(1, Math.floor(rect.width));
      const height = Math.max(1, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      sizeRef.current = { width, height, dpr };

      for (const c of [inkCanvas, cursorCanvas]) {
        c.width = Math.floor(width * dpr);
        c.height = Math.floor(height * dpr);
      }

      fullRebuildRef.current = true;
      inkDirtyRef.current = true;
      drawInkLayer();
      if (height > 0) {
        onAspectRatioChange?.(width / height);
      }
    }, [drawInkLayer, onAspectRatioChange]);

    useImperativeHandle(
      ref,
      () => ({
        redraw: (fullRebuild = false) => {
          if (fullRebuild) {
            fullRebuildRef.current = true;
          }
          inkDirtyRef.current = true;
        },
        exportPng: (roomCode: string) => {
          const { width, height } = sizeRef.current;
          const exportWidth = Math.max(1600, Math.round(width * 2));
          const exportHeight = Math.round((exportWidth / Math.max(1, width)) * height);

          const offscreen = document.createElement('canvas');
          offscreen.width = exportWidth;
          offscreen.height = exportHeight;
          const ctx = offscreen.getContext('2d');
          if (!ctx) return;

          // Pure white gallery background
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, exportWidth, exportHeight);

          const strokes = strokesRef.current;
          for (let i = 0; i < strokes.length; i++) {
            drawSmoothStroke(ctx, strokes[i], exportWidth, exportHeight);
          }

          // Subtle studio caption bottom-right
          ctx.fillStyle = 'rgba(24, 24, 27, 0.35)';
          ctx.font = '500 22px "DM Sans", sans-serif';
          ctx.textAlign = 'right';
          ctx.fillText(`Ruchome Płótno · ${roomCode}`, exportWidth - 36, exportHeight - 28);

          const link = document.createElement('a');
          link.download = `ruchome-plotno-${roomCode.toLowerCase()}.png`;
          link.href = offscreen.toDataURL('image/png');
          link.click();
        },
      }),
      [strokesRef],
    );

    useEffect(() => {
      resizeCanvases();
      const container = containerRef.current;
      if (!container) return;

      const observer = new ResizeObserver(() => resizeCanvases());
      observer.observe(container);
      return () => observer.disconnect();
    }, [resizeCanvases]);

    // Smooth animation loop for cursors and dirty ink layer redraws
    useEffect(() => {
      let rafId = 0;

      const renderFrame = () => {
        if (inkDirtyRef.current) {
          drawInkLayer();
        }

        const cursorCanvas = cursorCanvasRef.current;
        if (cursorCanvas) {
          const ctx = cursorCanvas.getContext('2d');
          if (ctx) {
            const { width, height, dpr } = sizeRef.current;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, width, height);

            const participants = participantsMapRef.current;
            const smoothMap = smoothCursorsRef.current;

            // Remove departed participants
            for (const id of smoothMap.keys()) {
              if (!participants.has(id)) {
                smoothMap.delete(id);
              }
            }

            // Update & render active mobile/remote cursors
            for (const [id, p] of participants.entries()) {
              if (id === selfId || p.role === 'host') continue;
              let cursor = smoothMap.get(id);
              if (!cursor) {
                cursor = {
                  x: p.x,
                  y: p.y,
                  targetX: p.x,
                  targetY: p.y,
                  color: p.color,
                  name: p.name,
                  drawing: p.drawing,
                  size: p.size,
                };
                smoothMap.set(id, cursor);
              } else {
                cursor.targetX = p.x;
                cursor.targetY = p.y;
                cursor.color = p.color;
                cursor.name = p.name;
                cursor.drawing = p.drawing;
                cursor.size = p.size;
                // Smooth low-latency spring interpolation
                cursor.x += (cursor.targetX - cursor.x) * 0.34;
                cursor.y += (cursor.targetY - cursor.y) * 0.34;
              }

              const cx = cursor.x * width;
              const cy = cursor.y * height;
              const scaleFactor = Math.max(0.55, Math.min(1.6, Math.min(width, height) / 800));
              const nibRadius = Math.max(5, (cursor.size * scaleFactor) * 0.55);

              // Halo ring when actively drawing
              if (cursor.drawing) {
                ctx.beginPath();
                ctx.arc(cx, cy, nibRadius + 7, 0, Math.PI * 2);
                ctx.fillStyle = `${cursor.color}28`;
                ctx.fill();
              }

              // Main nib dot with crisp white stroke
              ctx.beginPath();
              ctx.arc(cx, cy, cursor.drawing ? nibRadius + 1 : 6, 0, Math.PI * 2);
              ctx.fillStyle = cursor.drawing ? cursor.color : '#FFFFFF';
              ctx.fill();
              ctx.lineWidth = cursor.drawing ? 2.5 : 2.5;
              ctx.strokeStyle = cursor.drawing ? '#FFFFFF' : cursor.color;
              ctx.stroke();

              // Crisp participant name label next to cursor
              const labelText = cursor.name;
              ctx.font = '600 12px "DM Sans", ui-sans-serif, system-ui, sans-serif';
              const textMetrics = ctx.measureText(labelText);
              const padX = 8;
              const pillW = textMetrics.width + padX * 2;
              const pillH = 22;

              // Flip label left/up near edges so it never clips outside the canvas
              let lx = cx + nibRadius + 10;
              let ly = cy - pillH - 6;
              if (lx + pillW > width - 8) lx = cx - pillW - nibRadius - 10;
              if (ly < 8) ly = cy + nibRadius + 10;

              ctx.save();
              ctx.shadowColor = 'rgba(0, 0, 0, 0.14)';
              ctx.shadowBlur = 8;
              ctx.shadowOffsetY = 2;
              ctx.fillStyle = cursor.drawing ? cursor.color : '#18181B';
              ctx.beginPath();
              ctx.roundRect(lx, ly, pillW, pillH, 6);
              ctx.fill();
              ctx.restore();

              ctx.fillStyle = '#FFFFFF';
              ctx.textBaseline = 'middle';
              ctx.textAlign = 'left';
              ctx.fillText(labelText, lx + padX, ly + pillH / 2 + 0.5);
            }
          }
        }

        rafId = window.requestAnimationFrame(renderFrame);
      };

      rafId = window.requestAnimationFrame(renderFrame);
      return () => window.cancelAnimationFrame(rafId);
    }, [drawInkLayer, participantsMapRef, selfId]);

    const getNormalizedCoords = (e: ReactPointerEvent<HTMLCanvasElement>): NormalizedPoint => {
      const rect = e.currentTarget.getBoundingClientRect();
      return {
        x: clamp01((e.clientX - rect.left) / Math.max(1, rect.width)),
        y: clamp01((e.clientY - rect.top) / Math.max(1, rect.height)),
      };
    };

    const flushPendingPoints = useCallback(() => {
      const strokeId = activePointerStrokeRef.current;
      if (!strokeId || pendingPointsRef.current.length === 0) return;
      const batch = pendingPointsRef.current.splice(0, pendingPointsRef.current.length);
      onLocalStrokePoints(strokeId, batch);
      inkDirtyRef.current = true;
    }, [onLocalStrokePoints]);

    const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
      if (!allowPointerDraw || e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const pt = getNormalizedCoords(e);
      const strokeId = `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      activePointerStrokeRef.current = strokeId;
      pendingPointsRef.current = [];
      onLocalStrokeStart(strokeId, pt.x, pt.y, hostColor, hostSize);
      inkDirtyRef.current = true;

      flushTimerRef.current = window.setInterval(flushPendingPoints, 25);
    };

    const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
      if (!activePointerStrokeRef.current) return;
      const pt = getNormalizedCoords(e);
      pendingPointsRef.current.push(pt);
    };

    const finishPointerStroke = () => {
      if (!activePointerStrokeRef.current) return;
      flushPendingPoints();
      if (flushTimerRef.current !== null) {
        window.clearInterval(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      const strokeId = activePointerStrokeRef.current;
      activePointerStrokeRef.current = null;
      onLocalStrokeEnd(strokeId);
    };

    useEffect(() => {
      return () => {
        if (flushTimerRef.current !== null) {
          window.clearInterval(flushTimerRef.current);
        }
      };
    }, []);

    return (
      <div
        ref={containerRef}
        className={`relative w-full h-full overflow-hidden rounded-2xl border border-stone-200/90 shadow-[0_2px_20px_rgba(24,24,27,0.04)] ${
          showGrid ? 'canvas-paper-dots' : 'bg-white'
        }`}
      >
        <canvas
          ref={inkCanvasRef}
          className="absolute inset-0 w-full h-full pointer-events-none"
        />
        <canvas
          ref={cursorCanvasRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishPointerStroke}
          onPointerCancel={finishPointerStroke}
          className={`absolute inset-0 w-full h-full no-select-touch ${
            allowPointerDraw ? 'cursor-crosshair' : 'cursor-default'
          }`}
        />
      </div>
    );
  },
);
