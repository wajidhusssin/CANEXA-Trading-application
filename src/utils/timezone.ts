export const NY_TIMEZONE = 'America/New_York';

export interface NewYorkZoneInfo {
  abbr: 'EDT' | 'EST';
  offsetLabel: 'UTC-4' | 'UTC-5';
  offsetHours: -4 | -5;
}

const nyPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: NY_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'shortOffset',
});

const utcPartsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function toDate(input: number | string | Date | null | undefined): Date | null {
  if (input === null || input === undefined) return null;
  const d = input instanceof Date ? input : new Date(input);
  return Number.isNaN(d.getTime()) ? null : d;
}

function extractParts(formatter: Intl.DateTimeFormat, date: Date): Record<string, string> {
  const map: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  return map;
}

export function getNewYorkZoneInfo(input?: number | string | Date | null): NewYorkZoneInfo {
  const date = toDate(input ?? Date.now()) ?? new Date();
  const parts = extractParts(nyPartsFormatter, date);
  const tzName = parts.timeZoneName || '';
  // Intl emits "GMT-4" or "GMT-04:00" during EDT, "GMT-5" or "GMT-05:00" during EST
  const isEdt = tzName.includes('-4') || tzName.includes('-04');
  return isEdt
    ? { abbr: 'EDT', offsetLabel: 'UTC-4', offsetHours: -4 }
    : { abbr: 'EST', offsetLabel: 'UTC-5', offsetHours: -5 };
}

export function formatNyHms(input: number | string | Date | null | undefined, includeZone = false): string {
  const d = toDate(input);
  if (!d) return '--:--:--';
  const p = extractParts(nyPartsFormatter, d);
  const base = `${p.hour}:${p.minute}:${p.second}`;
  if (!includeZone) return base;
  const zone = getNewYorkZoneInfo(d);
  return `${base} ${zone.abbr} (${zone.offsetLabel})`;
}

export function formatNyHmsMs(input: number | string | Date | null | undefined, includeZone = false): string {
  const d = toDate(input);
  if (!d) return '--:--:--.---';
  const p = extractParts(nyPartsFormatter, d);
  const ms = String(d.getUTCMilliseconds()).padStart(3, '0');
  const base = `${p.hour}:${p.minute}:${p.second}.${ms}`;
  if (!includeZone) return base;
  const zone = getNewYorkZoneInfo(d);
  return `${base} ${zone.abbr}`;
}

export function formatNyDateTime(
  input: number | string | Date | null | undefined,
  options?: { includeSeconds?: boolean; includeOffset?: boolean }
): string {
  const d = toDate(input);
  if (!d) return '—';
  const p = extractParts(nyPartsFormatter, d);
  const zone = getNewYorkZoneInfo(d);
  const hm = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}${
    options?.includeSeconds !== false ? `:${p.second}` : ''
  }`;
  if (options?.includeOffset) {
    return `${hm} ${zone.abbr} (${zone.offsetLabel})`;
  }
  return `${hm} ${zone.abbr}`;
}

export function formatNyBarTime(utcSec: number): string {
  const d = toDate(utcSec * 1000);
  if (!d) return '—';
  const p = extractParts(nyPartsFormatter, d);
  const zone = getNewYorkZoneInfo(d);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${zone.abbr}`;
}

export function formatUtcHms(input: number | string | Date | null | undefined, includeZone = false): string {
  const d = toDate(input);
  if (!d) return '--:--:--';
  const p = extractParts(utcPartsFormatter, d);
  const base = `${p.hour}:${p.minute}:${p.second}`;
  return includeZone ? `${base} UTC` : base;
}

export function formatUtcHmsMs(input: number | string | Date | null | undefined): string {
  const d = toDate(input);
  if (!d) return '--:--:--.---';
  const p = extractParts(utcPartsFormatter, d);
  const ms = String(d.getUTCMilliseconds()).padStart(3, '0');
  return `${p.hour}:${p.minute}:${p.second}.${ms}`;
}

export function formatUtcBarTime(utcSec: number): string {
  const d = toDate(utcSec * 1000);
  if (!d) return '—';
  const p = extractParts(utcPartsFormatter, d);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} UTC`;
}

export function formatUtcDateTime(input: number | string | Date | null | undefined): string {
  const d = toDate(input);
  if (!d) return '—';
  const p = extractParts(utcPartsFormatter, d);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} UTC`;
}

export function formatChartAxisTickNy(utcSec: number, includeSeconds = false): string {
  const d = toDate(utcSec * 1000);
  if (!d) return '';
  const p = extractParts(nyPartsFormatter, d);
  if (p.hour === '00' && p.minute === '00' && p.second === '00') {
    return `${p.month}/${p.day}`;
  }
  return includeSeconds ? `${p.hour}:${p.minute}:${p.second}` : `${p.hour}:${p.minute}`;
}

export function formatChartCrosshairNy(utcSec: number): string {
  const d = toDate(utcSec * 1000);
  if (!d) return '';
  const p = extractParts(nyPartsFormatter, d);
  const u = extractParts(utcPartsFormatter, d);
  const zone = getNewYorkZoneInfo(d);
  return `${p.month}-${p.day} ${p.hour}:${p.minute} ${zone.abbr} (${u.hour}:${u.minute} UTC)`;
}
