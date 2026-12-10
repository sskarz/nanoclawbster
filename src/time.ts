import { TIMEZONE } from './config.js';

/**
 * Parse a naive local timestamp ("2026-02-01T15:30:00", no zone) as TIMEZONE
 * (PST/PDT) rather than the host's system timezone. Returns ISO UTC or null.
 */
export function parseLocalTimestamp(value: string): string | null {
  // Treat the value as UTC first, then shift by the TZ offset at that moment.
  const sv = value.replace(/Z$/i, '');
  const naiveUtc = new Date(sv + 'Z');
  if (isNaN(naiveUtc.getTime())) return null;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(naiveUtc);
    const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    const hour = p.hour === '24' ? '00' : p.hour;
    const localFromUtc = new Date(`${p.year}-${p.month}-${p.day}T${hour}:${p.minute}:${p.second}Z`);
    const offsetMs = naiveUtc.getTime() - localFromUtc.getTime();
    return new Date(naiveUtc.getTime() + offsetMs).toISOString();
  } catch {
    return null;
  }
}

/** Format an ISO timestamp for people/agents, in TIMEZONE: "Tue Dec 9, 2:03 PM". */
export function formatLocalTime(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-US', {
    timeZone: TIMEZONE,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** Local calendar date (YYYY-MM-DD) of an ISO timestamp in TIMEZONE. */
export function localDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-CA', { timeZone: TIMEZONE });
}
