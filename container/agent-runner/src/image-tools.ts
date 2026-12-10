/**
 * Image helpers for the send_image / render_image MCP tools.
 *
 * - fetchImage: download an image from a direct URL, or from a web page by
 *   following its og:image / twitter:image tag (so "pull the image from this
 *   article" works with a normal page link).
 * - renderHtmlImage: screenshot an HTML/CSS/SVG design with the container's
 *   headless Chrome — exact text, charts, memes, cards; free and offline.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // Discord's default upload cap
const FETCH_TIMEOUT_MS = 20_000;
const RENDER_TIMEOUT_MS = 45_000;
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

export function chromePath(): string {
  const candidates = [process.env.AGENT_BROWSER_EXECUTABLE_PATH, '/opt/chrome-for-testing/chrome', '/usr/bin/chromium'];
  return candidates.find((p) => !!p && fs.existsSync(p)) ?? '/usr/bin/chromium';
}

/** Chrome flags for a one-shot screenshot (exported for tests). */
export function renderArgs(opts: { htmlPath: string; outPath: string; profileDir: string; width: number; height: number; scale: number }): string[] {
  return [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--mute-audio',
    // Own throwaway profile: never touch the agent's persistent browser profile.
    `--user-data-dir=${opts.profileDir}`,
    `--window-size=${opts.width},${opts.height}`,
    `--force-device-scale-factor=${opts.scale}`,
    // Let web fonts / remote images / short animations settle before capture.
    '--virtual-time-budget=5000',
    `--screenshot=${opts.outPath}`,
    `file://${opts.htmlPath}`,
  ];
}

/**
 * Render HTML to a PNG with headless Chrome. `html` may be a full document or
 * a fragment. Returns the file name written into dir.
 */
export async function renderHtmlImage(
  html: string,
  dir: string,
  opts: { width?: number; height?: number; scale?: number } = {},
): Promise<string> {
  const clamp = (n: number | undefined, d: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n ?? d)));
  const width = clamp(opts.width, 1080, 100, 2400);
  const height = clamp(opts.height, 1080, 100, 2400);
  const scale = clamp(opts.scale, 1, 1, 2);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'render-'));
  try {
    const doc = /<html[\s>]/i.test(html)
      ? html
      : `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0}</style></head><body>${html}</body></html>`;
    const htmlPath = path.join(work, 'page.html');
    const outPath = path.join(work, 'out.png');
    fs.writeFileSync(htmlPath, doc);
    await new Promise<void>((resolve, reject) => {
      execFile(
        chromePath(),
        renderArgs({ htmlPath, outPath, profileDir: path.join(work, 'profile'), width, height, scale }),
        { timeout: RENDER_TIMEOUT_MS },
        (err, _stdout, stderr) => {
          if (fs.existsSync(outPath)) resolve();
          else reject(new Error(`Chrome could not render the page${err ? `: ${err.message}` : ''} ${String(stderr).slice(-300)}`));
        },
      );
    });
    const buf = fs.readFileSync(outPath);
    if (sniffImageType(buf) !== 'png') throw new Error('Renderer produced no PNG');
    return save(buf, 'png', dir, uniqueBase('rendered'));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
