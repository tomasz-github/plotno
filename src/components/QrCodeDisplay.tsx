import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

interface QrCodeDisplayProps {
  value: string;
  size?: number;
  className?: string;
}

export function QrCodeDisplay({ value, size = 220, className = '' }: QrCodeDisplayProps) {
  const [svgMarkup, setSvgMarkup] = useState<string>('');
  const [error, setError] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    if (!value) {
      setSvgMarkup('');
      return;
    }

    QRCode.toString(value, {
      type: 'svg',
      width: size,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#18181B',
        light: '#FFFFFF',
      },
    })
      .then((svg) => {
        if (!cancelled) {
          setSvgMarkup(svg);
          setError(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [value, size]);

  if (error) {
    return (
      <div
        className={`flex items-center justify-center bg-white border border-stone-200 rounded-xl text-xs text-stone-500 p-4 text-center ${className}`}
        style={{ width: size, height: size }}
      >
        Nie udało się wygenerować kodu QR
      </div>
    );
  }

  if (!svgMarkup) {
    return (
      <div
        className={`bg-stone-100 rounded-xl animate-pulse ${className}`}
        style={{ width: size, height: size }}
      />
    );
  }

  // qrcode.toString generates trusted static SVG markup from a URL string
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;

  return (
    <div
      className={`bg-white rounded-xl border border-stone-200/90 p-2 shadow-xs flex items-center justify-center ${className}`}
      style={{ width: size, height: size }}
    >
      <img
        src={dataUrl}
        alt={`Kod QR dołączenia: ${value}`}
        className="w-full h-full object-contain rounded-lg select-none"
        draggable={false}
      />
    </div>
  );
}
