/**
 * Proactive memory: a plain markdown file of facts the agent learned on its
 * own, one bullet per fact. Written by the `remember` / `forget` MCP tools and
 * injected into the system prompt on every query, so the agent "just knows"
 * things across sessions without having to go looking.
 *
 * Line format (kept human-editable):
 *   - [m-k3x9q2] 2026-12-09 (about: Josh) Starts at Google in Mountain View in January
 */
import fs from 'fs';
import path from 'path';

export const MEMORY_FILE = '/workspace/group/learned-memory.md';
export const MAX_ENTRIES = 300;
export const MAX_FACT_CHARS = 400;
export const PROMPT_BUDGET_CHARS = 14_000;

const HEADER = `# Learned memory

Facts I picked up in conversation and saved on my own. Managed with the
remember / forget tools (one bullet per fact; safe to edit by hand).

`;

const LINE_RE = /^- \[(m-[a-z0-9]+)\] (\d{4}-\d{2}-\d{2})(?: \(about: ([^)]*)\))? (.+)$/;

export interface MemoryEntry {
  id: string;
  date: string;
  about?: string;
  fact: string;
}

export function parseMemory(text: string): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(LINE_RE);
    if (m) out.push({ id: m[1], date: m[2], about: m[3] || undefined, fact: m[4] });
  }
  return out;
}

export function formatEntry(e: MemoryEntry): string {
  const about = e.about ? ` (about: ${e.about})` : '';
  return `- [${e.id}] ${e.date}${about} ${e.fact}`;
}

export function readEntries(file = MEMORY_FILE): MemoryEntry[] {
  try {
    return parseMemory(fs.readFileSync(file, 'utf-8'));
  } catch {
    return [];
  }
}

function writeEntries(entries: MemoryEntry[], file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, HEADER + entries.map(formatEntry).join('\n') + '\n');
  fs.renameSync(tmp, file);
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function cleanOneLine(s: string, max: number): string {
  return s.replace(/\s+/g, ' ').replace(/[()[\]]/g, '').trim().slice(0, max);
}

export type AddResult =
  | { status: 'added'; entry: MemoryEntry; total: number }
  | { status: 'duplicate'; entry: MemoryEntry; total: number }
  | { status: 'full'; total: number }
  | { status: 'invalid'; reason: string };

export function addMemory(
  fact: string,
  about?: string,
  opts: { file?: string; now?: Date; replaces?: string } = {},
): AddResult {
  const file = opts.file ?? MEMORY_FILE;
  const clean = fact.replace(/\s+/g, ' ').trim().slice(0, MAX_FACT_CHARS);
  if (clean.length < 3) return { status: 'invalid', reason: 'Fact is empty' };
  const aboutClean = about ? cleanOneLine(about, 60) : undefined;

  let entries = readEntries(file);
  if (opts.replaces) entries = entries.filter((e) => e.id !== opts.replaces);

  const key = normalize(clean);
  const dup = entries.find((e) => normalize(e.fact) === key);
  if (dup) return { status: 'duplicate', entry: dup, total: entries.length };
  if (entries.length >= MAX_ENTRIES) return { status: 'full', total: entries.length };

  const now = opts.now ?? new Date();
  const entry: MemoryEntry = {
    id: `m-${now.getTime().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 5)}`,
    date: now.toISOString().slice(0, 10),
    about: aboutClean || undefined,
    fact: clean,
  };
  entries.push(entry);
  writeEntries(entries, file);
  return { status: 'added', entry, total: entries.length };
}

/** Remove entries by id, or every entry whose fact contains the given text. */
export function forgetMemory(idOrText: string, file = MEMORY_FILE): MemoryEntry[] {
  const entries = readEntries(file);
  const needle = idOrText.trim();
  if (!needle) return [];
  const byId = entries.filter((e) => e.id === needle);
  const removed = byId.length
    ? byId
    : entries.filter((e) => normalize(e.fact).includes(normalize(needle)));
  if (removed.length === 0) return [];
  const ids = new Set(removed.map((e) => e.id));
  writeEntries(entries.filter((e) => !ids.has(e.id)), file);
  return removed;
}

/**
 * Render memory for the system prompt. Newest facts win when over budget
 * (older ones are still in the file and greppable).
 */
export function renderForPrompt(file = MEMORY_FILE, budget = PROMPT_BUDGET_CHARS): string {
  const entries = readEntries(file);
  if (entries.length === 0) return '(nothing saved yet)';
  const lines: string[] = [];
  let used = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = formatEntry(entries[i]);
    if (used + line.length + 1 > budget) {
      lines.push(`(…${i + 1} older facts not shown — grep ${file} if needed)`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return lines.reverse().join('\n');
}
