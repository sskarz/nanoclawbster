/**
 * Inbound media helpers for the Discord channel:
 *  - voice/audio/video transcription (local faster-whisper, no API key)
 *  - GIF link resolution (Tenor, Klipy, Giphy, direct image URLs)
 *  - animated-image previews (contact sheet of frames the agent can "see")
 *  - pruning of old downloaded files
 *
 * Heavy lifting is done by scripts/media_tools.py running in a dedicated
 * Python venv (MEDIA_PYTHON). If that venv is missing, everything degrades
 * gracefully: audio is described without a transcript and GIFs are passed
 * through as-is.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

import { MEDIA_PYTHON, MEDIA_TOOLS_SCRIPT, WHISPER_MODEL, WHISPER_MODEL_DIR } from './config.js';
import { logger } from './logger.js';

const TRANSCRIBE_TIMEOUT_MS = 120_000;
const PREVIEW_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 15_000;
export const MAX_MEDIA_BYTES = 15 * 1024 * 1024;

// Discord unfurls links with this UA; GIF sites serve full OpenGraph tags to it.
const UNFURL_UA = 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)';

export interface TranscriptResult {
  text: string;
  language: string | null;
  duration: number;
  truncated: boolean;
  /** Whisper was unsure (mumbled/noisy/very short audio) — text may be wrong. */
  lowConfidence?: boolean;
}

export function mediaToolsAvailable(): boolean {
  return fs.existsSync(MEDIA_PYTHON) && fs.existsSync(MEDIA_TOOLS_SCRIPT);
}

function runMediaTool(args: string[], timeoutMs: number): Promise<Record<string, unknown> | null> {
  if (!mediaToolsAvailable()) return Promise.resolve(null);
  return new Promise((resolve) => {
    // -I: isolated mode, so nothing in the cwd or the media file's directory
    // can shadow a module import.
    execFile(
      MEDIA_PYTHON,
      ['-I', MEDIA_TOOLS_SCRIPT, ...args],
      {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        // Minimal env: the helper needs nothing else from the host process.
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: process.env.HOME ?? '/root',
          WHISPER_MODEL,
          WHISPER_MODEL_DIR,
          HF_HUB_DISABLE_TELEMETRY: '1',
        },
      },
      (err, stdout) => {
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(stdout.trim() || 'null');
        } catch {
          /* fall through */
        }
        if (err || !parsed || parsed.ok !== true) {
          logger.warn(
            { args: args[0], err: err?.message, result: parsed },
            'media tool failed',
          );
          resolve(null);
          return;
        }
        resolve(parsed);
      },
    );
  });
}

export async function transcribeAudio(filePath: string): Promise<TranscriptResult | null> {
  const r = await runMediaTool(['transcribe', filePath], TRANSCRIBE_TIMEOUT_MS);
  if (!r) return null;
  return {
    text: String(r.text ?? '').trim(),
    language: (r.language as string | null) ?? null,
    duration: Number(r.duration ?? 0),
    truncated: r.truncated === true,
    lowConfidence: r.low_confidence === true,
  };
}

export async function makeImagePreview(
  inPath: string,
  outPath: string,
): Promise<{ frames: number; animated: boolean } | null> {
  const r = await runMediaTool(['preview', inPath, outPath], PREVIEW_TIMEOUT_MS);
  if (!r || !fs.existsSync(outPath)) return null;
  return { frames: Number(r.frames ?? 1), animated: r.animated === true };
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Build the line the agent sees for a voice message / audio / video. */
export function describeAudio(
  kind: 'Voice message' | 'Audio' | 'Video',
  name: string,
  result: TranscriptResult | null,
  fallbackDurationSec?: number | null,
): string {
  const dur = result?.duration || fallbackDurationSec || 0;
  const durStr = dur > 0 ? ` (${formatDuration(dur)})` : '';
  const label = kind === 'Voice message' ? kind : `${kind}: ${name}`;
  if (!result) return `[${label}${durStr} — could not be transcribed]`;
  if (!result.text) return `[${label}${durStr} — no speech detected]`;
  const cut = result.truncated ? ' (transcript covers the first 10 minutes)' : '';
  const unsure = result.lowConfidence ? ' (unclear audio — transcript may be wrong)' : '';
  return `[${label}${durStr}${cut} — transcript${unsure}: "${result.text}"]`;
}

// --- GIF / image link resolution -------------------------------------------

const GIF_PAGE_RE =
  /^https?:\/\/(?:www\.)?(?:tenor\.com\/(?:[a-z-]+\/)?view\/|klipy\.com\/(?:gifs|stickers|clips)\/|giphy\.com\/(?:gifs|stickers)\/|imgur\.com\/)/i;
const DIRECT_IMAGE_RE = /^https?:\/\/\S+?\.(?:gif|png|jpe?g|webp)(?:\?\S*)?$/i;
const URL_RE = /https?:\/\/[^\s<>()]+/gi;

export interface MediaLink {
  url: string;
  kind: 'gif-page' | 'direct-image';
}

/** Find GIF-provider links and direct image URLs in message text (max `limit`). */
export function findMediaLinks(text: string, limit = 3): MediaLink[] {
  const out: MediaLink[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(URL_RE)) {
    const url = m[0].replace(/[.,!?;:'"]+$/, '');
    if (seen.has(url)) continue;
    seen.add(url);
    if (GIF_PAGE_RE.test(url)) out.push({ url, kind: 'gif-page' });
    else if (DIRECT_IMAGE_RE.test(url)) out.push({ url, kind: 'direct-image' });
    if (out.length >= limit) break;
  }
  return out;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** Read all values of an OpenGraph/Twitter meta tag (either attribute order). */
export function metaValues(html: string, prop: string): string[] {
  const vals: string[] = [];
  const re = /<meta\b[^>]*>/gi;
  for (const m of html.matchAll(re)) {
    const tag = m[0];
    const key = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1];
    if (key?.toLowerCase() !== prop.toLowerCase()) continue;
    const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1];
    if (content) vals.push(decodeEntities(content));
  }
  return vals;
}

/** Turn "KLIPY: Tiger Tiger Woods GIF – View & Share" / "X GIF - Y - Discover…" into "Tiger Tiger Woods". */
export function cleanGifTitle(raw: string): string {
  let t = raw.replace(/^KLIPY:\s*/i, '').replace(/^GIPHY:\s*/i, '');
  t = t.split(/\s+[-–|]\s+/)[0];
  t = t.replace(/\s+(GIF|Sticker|Clip)$/i, '').trim();
  return t.slice(0, 120);
}

/** Title from the URL slug, e.g. tenor.com/view/komaru-explode-nuke-button-cat-gif-123 → "komaru explode nuke button cat". */
export function titleFromSlug(url: string): string {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const slug = parts[parts.length - 1] || '';
    return slug
      .replace(/-gif-\d+$/i, '')
      .replace(/-\d+$/, '')
      .replace(/[-_]+/g, ' ')
      .trim()
      .slice(0, 120);
  } catch {
    return '';
  }
}

/** Pick the best animated image from a GIF page's OpenGraph tags. */
export function pickGifMedia(html: string): string | null {
  const candidates = [
    ...metaValues(html, 'og:image'),
    ...metaValues(html, 'twitter:image'),
  ];
  const gif = candidates.find((u) => /\.gif(\?|$)/i.test(u));
  return gif || candidates.find((u) => /\.(webp|png|jpe?g)(\?|$)/i.test(u)) || null;
}

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal, redirect: 'follow' });
  } finally {
    clearTimeout(t);
  }
}

export async function resolveGifPage(url: string): Promise<{ mediaUrl: string; title: string } | null> {
  try {
    const resp = await fetchWithTimeout(url, { headers: { 'User-Agent': UNFURL_UA } });
    if (!resp.ok) return null;
    const html = (await resp.text()).slice(0, 2_000_000);
    const mediaUrl = pickGifMedia(html);
    if (!mediaUrl) return null;
    const rawTitle = metaValues(html, 'og:title')[0] || '';
    const title = cleanGifTitle(rawTitle) || titleFromSlug(url);
    return { mediaUrl, title };
  } catch (err) {
    logger.debug({ url, err }, 'GIF page resolution failed');
    return null;
  }
}

const IMAGE_MAGIC: Array<[string, (b: Buffer) => boolean]> = [
  ['gif', (b) => b.subarray(0, 4).toString('ascii') === 'GIF8'],
  ['png', (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['jpg', (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['webp', (b) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP'],
];

export function sniffImageType(buf: Buffer): string | null {
  for (const [ext, test] of IMAGE_MAGIC) if (buf.length >= 12 && test(buf)) return ext;
  return null;
}

/** Download an image (≤ MAX_MEDIA_BYTES). Returns bytes + sniffed extension, or null. */
export async function downloadImage(url: string): Promise<{ data: Buffer; ext: string } | null> {
  try {
    const resp = await fetchWithTimeout(url, { headers: { 'User-Agent': UNFURL_UA } });
    if (!resp.ok) return null;
    const len = Number(resp.headers.get('content-length') || 0);
    if (len > MAX_MEDIA_BYTES) return null;
    const data = Buffer.from(await resp.arrayBuffer());
    if (data.length > MAX_MEDIA_BYTES) return null;
    const ext = sniffImageType(data);
    return ext ? { data, ext } : null;
  } catch (err) {
    logger.debug({ url, err }, 'image download failed');
    return null;
  }
}

// --- cleanup ---------------------------------------------------------------

/** Delete files older than maxAgeMs in dir. Returns count removed. */
export function pruneOldFiles(dir: string, maxAgeMs: number, now = Date.now()): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
        fs.unlinkSync(p);
        removed++;
      }
    } catch {
      /* ignore */
    }
  }
  return removed;
}
