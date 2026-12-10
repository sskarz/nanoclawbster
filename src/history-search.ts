/**
 * Chat history search for agents (the search_history tool).
 *
 * Keyword search with SQLite FTS5 (BM25 ranking) over the message DB — no
 * embeddings, no extra services, negligible CPU — plus time-window browsing
 * ("what did we say around 2pm"). Results are scoped to one chat by the host
 * and printed in Pacific time with a little surrounding context.
 */
import { ASSISTANT_NAME } from './config.js';
import {
  getMessageHistoryAround,
  getMessageHistoryRange,
  HistoryRow,
  searchMessageHistory,
} from './db.js';
import { formatLocalTime, localDate, parseLocalTimestamp } from './time.js';

export interface HistorySearchParams {
  query?: string;
  /** Local (PST/PDT) time or date, e.g. "2026-12-09" or "2026-12-09T14:00". */
  from?: string;
  to?: string;
  /** Centre of a ±window_minutes window (local time). */
  around?: string;
  window_minutes?: number;
  sender?: string;
  order?: 'relevance' | 'recent';
  limit?: number;
  /** Messages of context before and after each hit (0–5). */
  context?: number;
}

const MAX_HITS = 25;
const MAX_RANGE_ROWS = 80;
const MAX_LINE_CHARS = 400;
const MAX_OUTPUT_CHARS = 12_000;

/** Turn free text into a safe FTS5 query. Returns null when nothing searchable. */
export function buildFtsQuery(text: string, mode: 'all' | 'any'): string | null {
  const tokens = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (tokens.length === 0) return null;
  // Quote every token (no FTS operators can be injected); prefix-match words
  // of 3+ chars so "laker" finds "lakers".
  const terms = [...new Set(tokens)].map((t) => (t.length >= 3 ? `"${t}"*` : `"${t}"`));
  return terms.join(mode === 'all' ? ' ' : ' OR ');
}

/** Parse a local date/time bound. Dates expand to start/end of that day. */
export function parseBound(value: string | undefined, end: boolean): string | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return parseLocalTimestamp(`${v}T${end ? '23:59:59' : '00:00:00'}`);
  }
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(v)) {
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  return parseLocalTimestamp(v.length === 16 ? `${v}:00` : v);
}

function speaker(row: HistoryRow): string {
  return row.is_bot_message ? `${ASSISTANT_NAME} (you)` : row.sender_name;
}

function line(row: HistoryRow, hit: boolean): string {
  let text = row.content.replace(/\s+/g, ' ').trim();
  if (text.length > MAX_LINE_CHARS) text = `${text.slice(0, MAX_LINE_CHARS)}…`;
  return `${hit ? '►' : ' '} [${formatLocalTime(row.timestamp)}] ${speaker(row)}: ${text}`;
}

/** Group hits with their context, merging overlapping windows, oldest first. */
function withContext(chatJid: string, hits: HistoryRow[], context: number): string[] {
  const hitIds = new Set(hits.map((h) => h.rowid));
  const byRow = new Map<number, HistoryRow>();
  for (const h of hits) {
    byRow.set(h.rowid, h);
    if (context > 0) {
      for (const r of getMessageHistoryAround(chatJid, h.timestamp, context, context)) byRow.set(r.rowid, r);
    }
  }
  const rows = [...byRow.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.rowid - b.rowid);
  const out: string[] = [];
  let prevDay = '';
  rows.forEach((r, i) => {
    const day = localDate(r.timestamp);
    if (day !== prevDay) {
      out.push(`— ${day} —`);
      prevDay = day;
    } else if (context > 0 && i > 0 && !isAdjacent(rows[i - 1], r, chatJid)) {
      out.push('  …');
    }
    out.push(line(r, hitIds.has(r.rowid)));
  });
  return out;
}

function isAdjacent(a: HistoryRow, b: HistoryRow, chatJid: string): boolean {
  const next = getMessageHistoryAround(chatJid, a.timestamp, 0, 1)[0];
  return !next || next.rowid === b.rowid;
}

function cap(lines: string[], header: string): string {
  let out = header;
  for (const l of lines) {
    if (out.length + l.length + 1 > MAX_OUTPUT_CHARS) {
      out += '\n(…more results cut off — narrow the search with from/to, sender or a more specific query)';
      break;
    }
    out += `\n${l}`;
  }
  return out;
}

export function runHistorySearch(chatJid: string, p: HistorySearchParams): string {
  const limit = Math.max(1, Math.min(p.limit ?? 10, MAX_HITS));
  const context = Math.max(0, Math.min(p.context ?? 2, 5));
  const sender = p.sender?.trim() || undefined;

  let fromIso = parseBound(p.from, false) ?? undefined;
  let toIso = parseBound(p.to, true) ?? undefined;
  if (p.around) {
    const centre = parseBound(p.around, false);
    if (!centre) return `Couldn't understand around="${p.around}". Use local time like "2026-12-09T14:00".`;
    const w = Math.max(5, Math.min(p.window_minutes ?? 30, 24 * 60)) * 60_000;
    fromIso = new Date(new Date(centre).getTime() - w).toISOString();
    toIso = new Date(new Date(centre).getTime() + w).toISOString();
  }
  if ((p.from && !fromIso) || (p.to && !toIso)) {
    return 'Couldn\'t understand from/to. Use local dates/times like "2026-12-09" or "2026-12-09T14:00".';
  }

  const query = p.query?.trim();
  if (!query) {
    if (!fromIso && !toIso) return 'Give a query, or a time window (from/to or around).';
    const rows = getMessageHistoryRange({
      chatJid,
      fromIso: fromIso ?? '0000',
      toIso: toIso ?? new Date().toISOString(),
      senderLike: sender,
      limit: MAX_RANGE_ROWS,
    });
    if (rows.length === 0) return 'No messages in that time window.';
    const lines: string[] = [];
    let day = '';
    for (const r of rows) {
      const d = localDate(r.timestamp);
      if (d !== day) {
        lines.push(`— ${d} —`);
        day = d;
      }
      lines.push(line(r, false));
    }
    const more = rows.length === MAX_RANGE_ROWS ? ` (first ${MAX_RANGE_ROWS}; narrow the window to see more)` : '';
    return cap(lines, `${rows.length} messages${more}:`);
  }

  const order = p.order === 'recent' ? 'recent' : 'relevance';
  let note = '';
  let hits: HistoryRow[] = [];
  for (const mode of ['all', 'any'] as const) {
    const match = buildFtsQuery(query, mode);
    if (!match) return `Nothing searchable in "${query}". Use words, names or numbers.`;
    hits = searchMessageHistory({ chatJid, match, fromIso, toIso, senderLike: sender, order, limit });
    if (hits.length > 0) {
      if (mode === 'any') note = ' (no message had every word; showing messages with some of them)';
      break;
    }
  }
  if (hits.length === 0) {
    return `No messages match "${query}". Try other words (synonyms, names, nicknames), a wider time window, or check conversations/ archives for older history.`;
  }
  const header = `${hits.length} match${hits.length === 1 ? '' : 'es'} for "${query}"${note}, ${
    order === 'recent' ? 'most recent' : 'best'
  } first, shown in time order (► = match):`;
  return cap(withContext(chatJid, hits, context), header);
}
