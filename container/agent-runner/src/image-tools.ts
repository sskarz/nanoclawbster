/**
 * Image helpers for the send_image / generate_image MCP tools.
 *
 * - fetchImage: download an image from a direct URL, or from a web page by
 *   following its og:image / twitter:image tag (so "pull the image from this
 *   article" works with a normal page link).
 * - generateImage: text-to-image via Pollinations (free, no API key). The
 *   prompt is sent to a third-party service — callers are told so in the tool
 *   description.
 */
import fs from 'fs';
import path from 'path';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // Discord's default upload cap
const FETCH_TIMEOUT_MS = 20_000;
const GENERATE_TIMEOUT_MS = 120_000;
const GENERATE_RETRIES = 2;
const UA = 'Mozilla/5.0 (compatible; NanoClawbster/1.0; +https://github.com/sskarz/nanoclawbster)';

export function sniffImageType(buf: Buffer): 'png' | 'jpg' | 'gif' | 'webp' | null {
  if (buf.length < 12) return null;
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif';
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString('ascii') === 'PNG') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

export function findOgImage(html: string, baseUrl: string): string | null {
  for (const prop of ['og:image:secure_url', 'og:image', 'twitter:image', 'twitter:image:src']) {
    for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = m[0];
      const key = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1];
      if (key?.toLowerCase() !== prop) continue;
      const content = tag.match(/\bcontent\s*=\s*["']([^"']+)["']/i)?.[1];
      if (content) {
        try {
          return new URL(content.replace(/&amp;/g, '&'), baseUrl).toString();
        } catch {
          /* try next */
        }
      }
    }
  }
  return null;
}

async function fetchBytes(url: string, timeoutMs: number): Promise<{ buf: Buffer; contentType: string }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctrl.signal, redirect: 'follow' });
    if (!resp.ok) {
      let detail = '';
      try {
        detail = (await resp.text()).slice(0, 300);
      } catch {
        /* no body */
      }
      throw new Error(`HTTP ${resp.status} from ${new URL(url).host}${detail ? `: ${detail}` : ''}`);
    }
    const len = Number(resp.headers.get('content-length') || 0);
    if (len > MAX_IMAGE_BYTES * 2) throw new Error(`Too large (${(len / 1048576).toFixed(1)} MB)`);
    const buf = Buffer.from(await resp.arrayBuffer());
    return { buf, contentType: resp.headers.get('content-type') || '' };
  } finally {
    clearTimeout(t);
  }
}

function save(buf: Buffer, ext: string, dir: string, baseName: string): string {
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new Error(`Image is ${(buf.length / 1048576).toFixed(1)} MB — Discord's limit is 10 MB`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const name = `${baseName}.${ext}`;
  fs.writeFileSync(path.join(dir, name), buf);
  return name;
}

function uniqueBase(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Download an image (or a page's preview image) into dir. Returns the file name. */
export async function fetchImage(url: string, dir: string): Promise<string> {
  if (!/^https?:\/\//i.test(url)) throw new Error('URL must start with http:// or https://');
  let { buf, contentType } = await fetchBytes(url, FETCH_TIMEOUT_MS);
  let ext = sniffImageType(buf);
  if (!ext && /html/i.test(contentType)) {
    const og = findOgImage(buf.toString('utf-8').slice(0, 2_000_000), url);
    if (!og) throw new Error('That page has no preview image (og:image). Find a direct image URL instead.');
    ({ buf } = await fetchBytes(og, FETCH_TIMEOUT_MS));
    ext = sniffImageType(buf);
  }
  if (!ext) throw new Error(`Not an image (content-type: ${contentType || 'unknown'})`);
  return save(buf, ext, dir, uniqueBase('image'));
}

/** Copy a local image (anywhere the agent can read) into dir. Returns the file name. */
export function copyLocalImage(srcPath: string, dir: string): string {
  const buf = fs.readFileSync(srcPath);
  const ext = sniffImageType(buf);
  if (!ext) throw new Error(`${path.basename(srcPath)} is not a PNG/JPEG/GIF/WebP image`);
  return save(buf, ext, dir, uniqueBase('image'));
}

export function pollinationsUrl(prompt: string, width: number, height: number, seed: number): string {
  const q = new URLSearchParams({
    width: String(width),
    height: String(height),
    seed: String(seed),
    nologo: 'true',
    model: 'flux',
  });
  return `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?${q}`;
}

/** Generate an image from a text prompt. Returns the file name in dir. */
export async function generateImage(
  prompt: string,
  dir: string,
  opts: { width?: number; height?: number; retryDelayMs?: number } = {},
): Promise<string> {
  const retryDelayMs = opts.retryDelayMs ?? 4000;
  const clamp = (n: number | undefined, d: number) => Math.min(1536, Math.max(256, Math.round(n ?? d)));
  const width = clamp(opts.width, 1024);
  const height = clamp(opts.height, 1024);
  const seed = Math.floor(Math.random() * 1_000_000_000);
  // The free service sheds load with 429/5xx; retry a couple of times.
  let attempt = 0;
  let result: { buf: Buffer; contentType: string };
  for (;;) {
    try {
      result = await fetchBytes(pollinationsUrl(prompt, width, height, seed), GENERATE_TIMEOUT_MS);
      break;
    } catch (err) {
      const msg = String(err);
      // 429/5xx = overloaded; 402 FREE_LIMIT = anonymous tier allows one
      // image per ~45 s per IP and says how long to wait.
      const retryable = /HTTP (429|5\d\d)/.test(msg) || /HTTP 402.*FREE_LIMIT/.test(msg);
      if (!retryable || attempt >= GENERATE_RETRIES) throw err;
      attempt++;
      const hinted = Number(msg.match(/[Rr]etry after (\d+)\s*s/)?.[1]);
      const waitMs = Number.isFinite(hinted) && hinted > 0
        ? Math.min(hinted * 1000 + 1000, 60_000)
        : retryDelayMs * attempt;
      await new Promise((r) => setTimeout(r, opts.retryDelayMs !== undefined ? Math.min(waitMs, opts.retryDelayMs) : waitMs));
    }
  }
  const { buf, contentType } = result;
  const ext = sniffImageType(buf);
  if (!ext) {
    const hint = /json|text/i.test(contentType) ? `: ${buf.toString('utf-8').slice(0, 200)}` : '';
    throw new Error(`Image service returned no image${hint}`);
  }
  return save(buf, ext, dir, uniqueBase('generated'));
}
