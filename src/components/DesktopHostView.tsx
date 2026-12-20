import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Eraser,
  Grid,
  QrCode,
  Smartphone,
  Undo2,
  X,
} from 'lucide-react';
import type { NetworkCandidate, NetworkInfoResponse, SensorMode } from '../../shared/types';
import { BRUSH_SIZES, PIGMENT_PALETTE } from '../../shared/types';
import { useRoomSocket } from '../hooks/useRoomSocket';
import { formatPeopleCount, isLocalhostOrigin } from '../lib/formatters';
import { CollaborativeCanvas } from './CollaborativeCanvas';
import type { CollaborativeCanvasHandle } from './CollaborativeCanvas';
import { QrCodeDisplay } from './QrCodeDisplay';

interface DesktopHostViewProps {
  roomId: string;
  onOpenMobilePreview: () => void;
  onNewRoom: () => void;
}

const SENSOR_MODE_LABEL: Record<SensorMode, string> = {
  tilt: 'Przechył',
  motion: 'Ruch',
  touch: 'Dotyk',
};

export function DesktopHostView({
  roomId,
  onOpenMobilePreview,
  onNewRoom,
}: DesktopHostViewProps) {
  const canvasRef = useRef<CollaborativeCanvasHandle | null>(null);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(true);
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [hostColor, setHostColor] = useState<string>(PIGMENT_PALETTE[0].hex);
  const [hostSize, setHostSize] = useState<number>(BRUSH_SIZES[1].value);
  const [copied, setCopied] = useState<boolean>(false);
  const [confirmClear, setConfirmClear] = useState<boolean>(false);
  const confirmTimerRef = useRef<number | null>(null);
  const [networkInfo, setNetworkInfo] = useState<NetworkInfoResponse | null>(null);
  const [selectedBaseUrl, setSelectedBaseUrl] = useState<string>('');

  const {
    status,
    selfId,
    participants,
    participantsMapRef,
    strokesRef,
    strokesCount,
    startStroke,
    sendStrokePoints,
    endStroke,
    undoStroke,
    clearCanvas,
    sendCanvasAspectRatio,
  } = useRoomSocket({
    roomId,
    role: 'host',
    onStateInit: () => canvasRef.current?.redraw(true),
    onStrokeAdded: () => canvasRef.current?.redraw(false),
    onStrokePoints: () => canvasRef.current?.redraw(false),
    onStrokeRemoved: () => canvasRef.current?.redraw(true),
    onCanvasCleared: () => canvasRef.current?.redraw(true),
  });

  useEffect(() => {
    let active = true;
    fetch('/api/network-info')
      .then((res) => (res.ok ? (res.json() as Promise<NetworkInfoResponse>) : null))
      .then((info) => {
        if (!active || !info) return;
        setNetworkInfo(info);
      })
      .catch(() => {
        // Fallback to window.location.origin gracefully
      });
    return () => {
      active = false;
    };
  }, []);

  const urlCandidates = useMemo<NetworkCandidate[]>(() => {
    const list: NetworkCandidate[] = [];
    const seen = new Set<string>();
    const currentOrigin = window.location.origin.replace(/\/+$/, '');
    const isLocalhost = isLocalhostOrigin(currentOrigin);

    const pushUnique = (candidate: NetworkCandidate) => {
      const normalized = candidate.url.replace(/\/+$/, '');
      if (seen.has(normalized)) return;
      seen.add(normalized);
      list.push({ ...candidate, url: normalized });
    };

    // If running locally on a computer, prefer the real Wi-Fi LAN IP so phones can connect!
    if (isLocalhost && networkInfo?.lanUrls?.length) {
      for (const lan of networkInfo.lanUrls) {
        pushUnique(lan);
      }
    }

    // Current browser origin (HTTPS public URL in cloud deployments)
    pushUnique({
      label: isLocalhost
        ? `Ten komputer (${window.location.host})`
        : window.location.protocol === 'https:'
          ? 'Adres publiczny HTTPS (zalecany dla czujników)'
          : `Bieżący adres (${window.location.host})`,
      url: currentOrigin,
      kind: 'current',
      isSecure: window.location.protocol === 'https:',
    });

    // Server APP_URL if different
    if (networkInfo?.appUrl) {
      pushUnique({
        label: 'Adres aplikacji HTTPS',
        url: networkInfo.appUrl,
        kind: 'public',
        isSecure: networkInfo.appUrl.startsWith('https://'),
      });
    }

    // Remaining LAN candidates if not already added
    if (!isLocalhost && networkInfo?.lanUrls?.length) {
      for (const lan of networkInfo.lanUrls) {
        pushUnique(lan);
      }
    }

    return list;
  }, [networkInfo]);

  useEffect(() => {
    if (!selectedBaseUrl && urlCandidates.length > 0) {
      setSelectedBaseUrl(urlCandidates[0].url);
    }
  }, [selectedBaseUrl, urlCandidates]);

  const effectiveBaseUrl = selectedBaseUrl || window.location.origin;
  const joinUrl = `${effectiveBaseUrl}/join?room=${encodeURIComponent(roomId)}`;
  const activeCandidate = urlCandidates.find((c) => c.url === effectiveBaseUrl);
  const mobileParticipants = participants.filter((p) => p.role === 'mobile');

  const handleCopyUrl = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(joinUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be blocked in insecure iframes
    }
  }, [joinUrl]);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) {
        window.clearTimeout(confirmTimerRef.current);
      }
    };
  }, []);

  const handleClearClick = () => {
    if (strokesCount === 0) return;
    if (!confirmClear) {
      setConfirmClear(true);
      if (confirmTimerRef.current !== null) {
        window.clearTimeout(confirmTimerRef.current);
      }
      confirmTimerRef.current = window.setTimeout(() => {
        setConfirmClear(false);
        confirmTimerRef.current = null;
      }, 3000);
      return;
    }
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    clearCanvas();
    setConfirmClear(false);
  };

  const handleExport = () => {
    canvasRef.current?.exportPng(roomId);
  };

  const connectionLabel =
    status === 'connected'
      ? 'Połączono'
      : status === 'reconnecting'
        ? 'Łączenie ponownie…'
        : 'Łączenie…';

  const peopleCountLabel = formatPeopleCount(mobileParticipants.length);

  return (
    <div className="h-[100dvh] w-full flex flex-col bg-[#F5F4F0] text-[#18181B] overflow-hidden">
      {/* Slim single-row top bar: Brand — Quiet room metadata — Primary action */}
      <header className="h-14 shrink-0 px-5 lg:px-6 flex items-center justify-between gap-8 border-b border-stone-200/80 bg-[#F5F4F0]">
        <a
          href={`/?room=${encodeURIComponent(roomId)}`}
          className="font-display text-lg font-bold tracking-tight text-[#18181B] whitespace-nowrap shrink-0"
        >
          Ruchome Płótno
        </a>

        <div className="hidden sm:flex items-center gap-2.5 text-sm text-stone-600 tabular-nums whitespace-nowrap shrink-0">
          <span>
            Pokój <span className="font-mono font-semibold text-[#18181B]">{roomId}</span>
          </span>
          <span aria-hidden="true" className="text-stone-300">
            ·
          </span>
          <span>{peopleCountLabel}</span>
          <span aria-hidden="true" className="text-stone-300">
            ·
          </span>
          <span className="inline-flex items-center gap-1.5">
            {status === 'connected' && (
              <span
                className="w-1.5 h-1.5 rounded-full bg-emerald-600 shrink-0"
                aria-hidden="true"
              />
            )}
            <span className={status === 'connected' ? 'text-stone-700' : 'text-amber-700'}>
              {connectionLabel}
            </span>
          </span>
        </div>

        <button
          type="button"
          onClick={() => setDrawerOpen((prev) => !prev)}
          className={`px-4 py-2 rounded-lg text-sm font-medium inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 ${
            drawerOpen
              ? 'bg-stone-200/80 text-[#18181B] hover:bg-stone-300/70'
              : 'bg-[#18181B] text-white hover:bg-stone-800'
          }`}
        >
          <QrCode className="w-4 h-4 shrink-0" />
          <span>{drawerOpen ? 'Ukryj QR' : 'Pokaż QR'}</span>
        </button>
      </header>

      {/* Main studio workspace */}
      <div className="flex-1 min-h-0 flex relative overflow-hidden">
        {/* Canvas area */}
        <main className="flex-1 min-w-0 flex flex-col p-3 sm:p-5 gap-3">
          <div className="flex-1 min-h-0 relative">
            <CollaborativeCanvas
              ref={canvasRef}
              strokesRef={strokesRef}
              participantsMapRef={participantsMapRef}
              selfId={selfId}
              showGrid={showGrid}
              hostColor={hostColor}
              hostSize={hostSize}
              allowPointerDraw
              onLocalStrokeStart={startStroke}
              onLocalStrokePoints={sendStrokePoints}
              onLocalStrokeEnd={endStroke}
              onAspectRatioChange={sendCanvasAspectRatio}
            />

            {/* Quiet welcome hint only when canvas is completely blank and no phones have joined */}
            {strokesCount === 0 && mobileParticipants.length === 0 && (
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center p-6 text-center">
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-stone-800 max-w-md text-balance">
                  Rysujcie razem ruchem telefonów
                </h1>
                <p className="mt-2 text-sm sm:text-base text-stone-500 max-w-sm">
                  Zeskanuj kod QR po prawej stronie, wpisz swoje imię i poruszaj telefonem, aby zostawić ślad na płótnie.
                </p>
              </div>
            )}
          </div>

          {/* Slim bottom workspace toolbar */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-3 px-1">
            {/* Quick host mouse/stylus ink picker */}
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1.5" role="group" aria-label="Kolor myszy">
                {PIGMENT_PALETTE.slice(0, 6).map((swatch) => {
                  const selected = hostColor === swatch.hex;
                  return (
                    <button
                      key={swatch.hex}
                      type="button"
                      onClick={() => setHostColor(swatch.hex)}
                      title={`Rysuj myszą: ${swatch.name}`}
                      aria-label={`Kolor ${swatch.name}`}
                      aria-pressed={selected}
                      className={`w-6 h-6 rounded-full transition-transform shrink-0 ${
                        selected
                          ? 'ring-2 ring-offset-2 ring-[#18181B] ring-offset-[#F5F4F0] scale-105'
                          : 'hover:scale-110'
                      }`}
                      style={{ backgroundColor: swatch.hex }}
                    />
                  );
                })}
              </div>

              <span className="h-4 w-px bg-stone-300 hidden sm:block" aria-hidden="true" />

              <div className="hidden sm:flex items-center gap-1" role="group" aria-label="Grubość linii">
                {BRUSH_SIZES.map((b) => (
                  <button
                    key={b.value}
                    type="button"
                    onClick={() => setHostSize(b.value)}
                    title={`Grubość: ${b.label}`}
                    aria-label={b.label}
                    aria-pressed={hostSize === b.value}
                    className={`w-7 h-7 rounded-md flex items-center justify-center transition-colors ${
                      hostSize === b.value
                        ? 'bg-stone-200 text-[#18181B]'
                        : 'text-stone-500 hover:bg-stone-200/60'
                    }`}
                  >
                    <span
                      className="rounded-full bg-current block"
                      style={{ width: b.previewPx, height: b.previewPx }}
                    />
                  </button>
                ))}
              </div>
            </div>

            {/* Canvas actions */}
            <div className="flex items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={() => setShowGrid((prev) => !prev)}
                className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                  showGrid
                    ? 'bg-stone-200/80 text-[#18181B]'
                    : 'text-stone-600 hover:bg-stone-200/60'
                }`}
              >
                <Grid className="w-3.5 h-3.5 shrink-0" />
                <span>Siatka</span>
              </button>

              <button
                type="button"
                onClick={() => undoStroke()}
                disabled={strokesCount === 0}
                className="px-3 py-1.5 rounded-lg text-xs sm:text-sm font-medium text-stone-700 hover:bg-stone-200/60 disabled:opacity-40 disabled:pointer-events-none inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <Undo2 className="w-3.5 h-3.5 shrink-0" />
                <span>Cofnij</span>
              </button>

              <button
                type="button"
                onClick={handleClearClick}
                disabled={strokesCount === 0}
                className={`px-3 py-1.5 rounded-lg text-xs sm:text-sm font-medium disabled:opacity-40 disabled:pointer-events-none inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                  confirmClear
                    ? 'bg-red-600 text-white hover:bg-red-700'
                    : 'text-stone-700 hover:bg-stone-200/60'
                }`}
              >
                <Eraser className="w-3.5 h-3.5 shrink-0" />
                <span>{confirmClear ? 'Na pewno?' : 'Wyczyść'}</span>
              </button>

              <button
                type="button"
                onClick={handleExport}
                disabled={strokesCount === 0}
                className="px-3 py-1.5 rounded-lg text-xs sm:text-sm font-medium text-[#18181B] bg-white border border-stone-200 hover:bg-stone-50 disabled:opacity-40 disabled:pointer-events-none inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>Zapisz PNG</span>
              </button>
            </div>
          </div>
        </main>

        {/* Collapsible right QR & participants panel */}
        {drawerOpen && (
          <aside className="fixed inset-y-14 right-0 z-30 w-full max-w-[340px] lg:static lg:inset-auto lg:w-[332px] lg:shrink-0 bg-white border-l border-stone-200/90 flex flex-col overflow-y-auto shadow-xl lg:shadow-none">
            <div className="p-5 flex flex-col gap-5">
              {/* Panel title */}
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h2 className="font-display text-lg font-bold tracking-tight text-[#18181B]">
                    Połącz telefon
                  </h2>
                  <p className="text-xs text-stone-500 mt-0.5">
                    Bez instalacji aplikacji, prosto w przeglądarce
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  aria-label="Zamknij panel QR"
                  className="p-1.5 rounded-md text-stone-400 hover:text-stone-700 hover:bg-stone-100 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Scannable QR Code */}
              <div className="flex flex-col items-center gap-3">
                <QrCodeDisplay value={joinUrl} size={216} />

                <div className="w-full flex items-center justify-between gap-2 text-xs text-stone-500 px-1">
                  <span>
                    Kod pokoju:{' '}
                    <span className="font-mono font-semibold text-sm text-[#18181B] tracking-wider">
                      {roomId}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={onNewRoom}
                    className="text-stone-500 hover:text-[#18181B] underline underline-offset-2 transition-colors whitespace-nowrap"
                  >
                    Nowy pokój
                  </button>
                </div>
              </div>

              {/* Join URL copy + network selector */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={joinUrl}
                    aria-label="Adres dołączenia dla telefonu"
                    className="flex-1 min-w-0 px-2.5 py-2 rounded-lg bg-[#F5F4F0] text-xs font-mono text-stone-700 truncate border border-stone-200/80"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <button
                    type="button"
                    onClick={handleCopyUrl}
                    className="px-3 py-2 rounded-lg bg-[#18181B] text-white text-xs font-medium inline-flex items-center gap-1.5 hover:bg-stone-800 transition-colors whitespace-nowrap shrink-0"
                  >
                    {copied ? (
                      <>
                        <Check className="w-3.5 h-3.5 shrink-0" />
                        <span>Skopiowano</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5 shrink-0" />
                        <span>Kopiuj</span>
                      </>
                    )}
                  </button>
                </div>

                {urlCandidates.length > 1 && (
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium text-stone-500">
                      Adres sieciowy dla kodu QR
                    </span>
                    <select
                      value={effectiveBaseUrl}
                      onChange={(e) => setSelectedBaseUrl(e.target.value)}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-white border border-stone-200 text-xs text-stone-700 focus-visible:outline-2 focus-visible:outline-[#18181B]"
                    >
                      {urlCandidates.map((c) => (
                        <option key={c.url} value={c.url}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {activeCandidate && !activeCandidate.isSecure && (
                  <p className="text-[11px] leading-relaxed text-amber-800 bg-amber-50/90 border border-amber-200/70 rounded-lg px-2.5 py-2">
                    Połączenia HTTP w lokalnej sieci Wi-Fi mogą blokować akcelerometr na iPhone i części telefonów z Androidem. Użyj adresu HTTPS lub rysuj palcem w trybie dotyku.
                  </p>
                )}

                <button
                  type="button"
                  onClick={onOpenMobilePreview}
                  className="mt-1 w-full px-3 py-2 rounded-lg border border-stone-200 bg-white text-xs font-medium text-stone-700 hover:bg-stone-50 inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
                >
                  <Smartphone className="w-3.5 h-3.5 shrink-0" />
                  <span>Otwórz kontroler na tym ekranie</span>
                </button>
              </div>

              <div className="h-px bg-stone-200/70" />

              {/* Clean 3-step instructions */}
              <ol className="flex flex-col gap-2 text-xs text-stone-600 leading-relaxed">
                <li>
                  <span className="font-mono font-semibold text-[#18181B] mr-1.5">1.</span>
                  Połącz telefon z tą samą siecią Wi-Fi i zeskanuj kod QR aparatem.
                </li>
                <li>
                  <span className="font-mono font-semibold text-[#18181B] mr-1.5">2.</span>
                  Wpisz swoje imię, wybierz kolor i zezwól na dostęp do czujników ruchu.
                </li>
                <li>
                  <span className="font-mono font-semibold text-[#18181B] mr-1.5">3.</span>
                  Przytrzymaj przycisk na ekranie telefonu i poruszaj nim, aby rysować.
                </li>
              </ol>

              <div className="h-px bg-stone-200/70" />

              {/* Active participants list */}
              <section className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between text-xs">
                  <h3 className="font-semibold text-[#18181B]">Uczestnicy</h3>
                  <span className="text-stone-500 tabular-nums">{mobileParticipants.length}</span>
                </div>

                {mobileParticipants.length === 0 ? (
                  <p className="text-xs text-stone-400 py-2">
                    Nikt jeszcze nie dołączył. Lista pojawi się natychmiast po zeskanowaniu kodu.
                  </p>
                ) : (
                  <ul className="flex flex-col divide-y divide-stone-100">
                    {mobileParticipants.map((p) => (
                      <li
                        key={p.id}
                        className="py-2 flex items-center justify-between gap-2 text-sm"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <span
                            className="w-3 h-3 rounded-full shrink-0 border border-black/10"
                            style={{ backgroundColor: p.color }}
                            aria-hidden="true"
                          />
                          <span className="font-medium text-[#18181B] truncate">{p.name}</span>
                        </div>
                        <span
                          className={`text-xs whitespace-nowrap shrink-0 ${
                            p.drawing ? 'font-semibold text-[#18181B]' : 'text-stone-400'
                          }`}
                        >
                          {p.drawing ? 'rysuje' : SENSOR_MODE_LABEL[p.sensorMode]}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
