/**
 * Formats participant count naturally in Polish ("0 osób", "1 osoba", "2 osoby", "5 osób").
 */
export function formatPeopleCount(count: number): string {
  const n = Math.max(0, Math.floor(count));
  if (n === 1) return '1 osoba';
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${n} osoby`;
  }
  return `${n} osób`;
}

/**
 * Formats stroke count naturally in Polish ("0 kresek", "1 kreska", "2 kreski", "5 kresek").
 */
export function formatStrokeCount(count: number): string {
  const n = Math.max(0, Math.floor(count));
  if (n === 1) return '1 kreska';
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${n} kreski`;
  }
  return `${n} kresek`;
}

/**
 * Detects localhost hostnames including IPv4 loopback and IPv6 loopback [::1].
 */
export function isLocalhostOrigin(origin: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin.trim());
}

/**
 * Builds an SVG path string from normalized [0..1] points mapped to viewBox 0..100.
 */
export function buildNormalizedSvgPath(points: Array<{ x: number; y: number }>): string {
  if (points.length < 2) return '';
  let d = `M ${(points[0].x * 100).toFixed(2)} ${(points[0].y * 100).toFixed(2)}`;
  for (let i = 1; i < points.length; i++) {
    d += ` L ${(points[i].x * 100).toFixed(2)} ${(points[i].y * 100).toFixed(2)}`;
  }
  return d;
}
