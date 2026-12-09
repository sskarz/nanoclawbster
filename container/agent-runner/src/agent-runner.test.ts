/**
 * Unit tests for container-side helpers. Run from the repo root with vitest;
 * excluded from the in-container tsc build (see agent-runner/tsconfig.json).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  copyLocalImage,
  fetchImage,
  findOgImage,
  generateImage,
  pollinationsUrl,
  sniffImageType,
} from './image-tools.js';
import { addMemory, forgetMemory, MAX_ENTRIES, parseMemory, readEntries, renderForPrompt } from './memory-store.js';
import {
  AGENT_MODEL,
  buildNotesPrompt,
  buildSystemPromptAppend,
  RESEARCHER_AGENT,
  RESEARCHER_AGENT_NAME,
} from './prompt-additions.js';

let dir: string;
let memFile: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-runner-'));
  memFile = path.join(dir, 'learned-memory.md');
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

describe('memory store', () => {
  const now = new Date('2026-12-09T12:00:00Z');

  it('adds, parses and renders facts', () => {
    const r = addMemory('Josh starts at Google in Mountain View in January', 'Josh', { file: memFile, now });
    expect(r.status).toBe('added');
    const entries = readEntries(memFile);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ date: '2026-12-09', about: 'Josh', fact: 'Josh starts at Google in Mountain View in January' });
    expect(renderForPrompt(memFile)).toContain('(about: Josh) Josh starts at Google');
    // File stays human-readable markdown
    expect(fs.readFileSync(memFile, 'utf-8')).toMatch(/^# Learned memory/);
  });

  it('dedupes facts that differ only in case/punctuation', () => {
    addMemory('Brian loves the Lakers.', undefined, { file: memFile, now });
    const r = addMemory('brian loves the lakers', undefined, { file: memFile, now });
    expect(r.status).toBe('duplicate');
    expect(readEntries(memFile)).toHaveLength(1);
  });

  it('replaces an outdated fact', () => {
    const first = addMemory('Sans works at Everest IT', 'sans', { file: memFile, now });
    if (first.status !== 'added') throw new Error('setup');
    addMemory('Sans left Everest IT and joined Google', 'sans', { file: memFile, now, replaces: first.entry.id });
    expect(readEntries(memFile).map((e) => e.fact)).toEqual(['Sans left Everest IT and joined Google']);
  });

  it('forgets by id or by text', () => {
    const a = addMemory('Fact about cats', undefined, { file: memFile, now });
    addMemory('Fact about dogs', undefined, { file: memFile, now });
    if (a.status !== 'added') throw new Error('setup');
    expect(forgetMemory(a.entry.id, memFile).map((e) => e.fact)).toEqual(['Fact about cats']);
    expect(forgetMemory('DOGS', memFile)).toHaveLength(1);
    expect(forgetMemory('nothing', memFile)).toEqual([]);
    expect(readEntries(memFile)).toEqual([]);
  });

  it('rejects empty facts and stops at capacity', () => {
    expect(addMemory('  ', undefined, { file: memFile }).status).toBe('invalid');
    const lines = Array.from({ length: MAX_ENTRIES }, (_, i) => `- [m-${i.toString(36)}] 2026-01-01 fact ${i}`);
    fs.writeFileSync(memFile, lines.join('\n'));
    expect(addMemory('one more', undefined, { file: memFile }).status).toBe('full');
  });

  it('keeps the newest facts when over the prompt budget', () => {
    for (let i = 0; i < 50; i++) addMemory(`fact number ${i} ${'x'.repeat(40)}`, undefined, { file: memFile, now });
    const out = renderForPrompt(memFile, 600);
    expect(out).toContain('fact number 49');
    expect(out).not.toContain('fact number 0 ');
    expect(out).toMatch(/older facts not shown/);
  });

  it('strips brackets from "about" so lines stay parseable', () => {
    addMemory('likes tea', 'Kirt (Darshan)', { file: memFile, now });
    expect(parseMemory(fs.readFileSync(memFile, 'utf-8'))[0].about).toBe('Kirt Darshan');
  });

  it('renders a placeholder when nothing is saved', () => {
    expect(renderForPrompt(memFile)).toBe('(nothing saved yet)');
  });
});

describe('image tools', () => {
  it('sniffs image types', () => {
    expect(sniffImageType(PNG)).toBe('png');
    expect(sniffImageType(Buffer.from('<html>hello world</html>'))).toBeNull();
  });

  it('finds og:image and resolves relative URLs', () => {
    const html = '<meta property="og:image" content="/img/cover.jpg?a=1&amp;b=2">';
    expect(findOgImage(html, 'https://example.com/post/1')).toBe('https://example.com/img/cover.jpg?a=1&b=2');
    expect(findOgImage('<meta name="twitter:image" content="https://x/y.png">', 'https://a')).toBe('https://x/y.png');
    expect(findOgImage('<p>none</p>', 'https://a')).toBeNull();
  });

  function stubFetch(responses: Record<string, { body: Buffer | string; type: string; status?: number }>) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const key = Object.keys(responses).find((k) => url.startsWith(k));
      if (!key) return { ok: false, status: 404, headers: new Headers() };
      const r = responses[key];
      const body = typeof r.body === 'string' ? Buffer.from(r.body) : r.body;
      return {
        ok: (r.status ?? 200) < 400,
        status: r.status ?? 200,
        headers: new Headers({ 'content-type': r.type, 'content-length': String(body.length) }),
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
      };
    }));
  }

  it('downloads a direct image URL', async () => {
    stubFetch({ 'https://img.test/a.png': { body: PNG, type: 'image/png' } });
    const name = await fetchImage('https://img.test/a.png', dir);
    expect(name).toMatch(/^image-.*\.png$/);
    expect(fs.readFileSync(path.join(dir, name)).equals(PNG)).toBe(true);
  });

  it('follows a page’s og:image', async () => {
    stubFetch({
      'https://news.test/article': { body: '<meta property="og:image" content="https://img.test/cover.png">', type: 'text/html' },
      'https://img.test/cover.png': { body: PNG, type: 'image/png' },
    });
    expect(await fetchImage('https://news.test/article', dir)).toMatch(/\.png$/);
  });

  it('errors clearly for non-images, pages without previews, HTTP errors and bad schemes', async () => {
    stubFetch({
      'https://x.test/data.json': { body: '{"a":1}', type: 'application/json' },
      'https://x.test/page': { body: '<p>no preview</p>', type: 'text/html' },
      'https://x.test/gone': { body: '', type: 'text/plain', status: 404 },
    });
    await expect(fetchImage('https://x.test/data.json', dir)).rejects.toThrow(/Not an image/);
    await expect(fetchImage('https://x.test/page', dir)).rejects.toThrow(/no preview image/);
    await expect(fetchImage('https://x.test/gone', dir)).rejects.toThrow(/HTTP 404/);
    await expect(fetchImage('file:///etc/passwd', dir)).rejects.toThrow(/http/);
  });

  it('copies local images and refuses non-images', () => {
    const src = path.join(dir, 'chart.png');
    fs.writeFileSync(src, PNG);
    expect(copyLocalImage(src, path.join(dir, 'out'))).toMatch(/\.png$/);
    const txt = path.join(dir, 'notes.txt');
    fs.writeFileSync(txt, 'hello there, not an image');
    expect(() => copyLocalImage(txt, dir)).toThrow(/not a PNG/);
  });

  it('builds a pollinations URL with clamped size and generates an image', async () => {
    expect(pollinationsUrl('a cat in a hat', 1024, 768, 7)).toBe(
      'https://image.pollinations.ai/prompt/a%20cat%20in%20a%20hat?width=1024&height=768&seed=7&nologo=true&model=flux',
    );
    stubFetch({ 'https://image.pollinations.ai/': { body: PNG, type: 'image/png' } });
    const name = await generateImage('a cat', dir, { width: 99999, height: 10 });
    expect(name).toMatch(/^generated-.*\.png$/);
    const calledUrl = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(calledUrl).toContain('width=1536');
    expect(calledUrl).toContain('height=256');
  });

  it('retries generation on 503 and then succeeds', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      if (calls < 3) return { ok: false, status: 503, headers: new Headers(), text: async () => '' };
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/png' }),
        arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength),
      };
    }));
    expect(await generateImage('a cat', dir, { retryDelayMs: 1 })).toMatch(/\.png$/);
    expect(calls).toBe(3);
  });

  it('waits out the free-tier limit (402 FREE_LIMIT) and retries', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return {
          ok: false,
          status: 402,
          headers: new Headers(),
          text: async () => '{"error":{"code":"FREE_LIMIT","message":"Free limit reached: 1 image every 45 seconds per IP. Retry after 8s"}}',
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'image/png' }),
        arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength),
      };
    }));
    expect(await generateImage('a cat', dir, { retryDelayMs: 1 })).toMatch(/\.png$/);
    expect(calls).toBe(2);
  });

  it('gives up after repeated 503s and does not retry 4xx', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, headers: new Headers(), text: async () => '' })));
    await expect(generateImage('a cat', dir, { retryDelayMs: 1 })).rejects.toThrow(/503/);
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(3);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 400, headers: new Headers(), text: async () => 'bad' })));
    await expect(generateImage('a cat', dir, { retryDelayMs: 1 })).rejects.toThrow(/400/);
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it('surfaces generation service errors', async () => {
    stubFetch({ 'https://image.pollinations.ai/': { body: '{"error":"rate limited"}', type: 'application/json' } });
    await expect(generateImage('a cat', dir)).rejects.toThrow(/rate limited/);
  });
});

describe('prompt additions', () => {
  it('uses the latest Sonnet model', () => {
    expect(AGENT_MODEL).toBe('claude-sonnet-5-5');
  });

  it('defines a quiet web-research subagent that owns WebSearch', () => {
    expect(RESEARCHER_AGENT_NAME).toBe('web-researcher');
    expect(RESEARCHER_AGENT.tools).toContain('WebSearch');
    expect(RESEARCHER_AGENT.model).toBe('haiku');
  });

  it('appends global instructions, capabilities and memory in order', () => {
    addMemory('Brianc keeps sending GIFs', 'Brianc', { file: memFile });
    const out = buildSystemPromptAppend({ globalClaudeMd: '# Nano\nbe chill', isScheduledTask: false, memoryFile: memFile, groupDir: dir });
    const iGlobal = out.indexOf('be chill');
    const iCaps = out.indexOf('How you perceive Discord');
    const iMem = out.indexOf('Learned memory');
    expect(iGlobal).toBeGreaterThanOrEqual(0);
    expect(iCaps).toBeGreaterThan(iGlobal);
    expect(iMem).toBeGreaterThan(iCaps);
    expect(out).toContain('Brianc keeps sending GIFs');
    expect(out).toContain('never end with a "Sources:" list');
    expect(out).toContain('Memory habits');
  });

  it('skips memory-saving habits for scheduled tasks but still shows memory', () => {
    const out = buildSystemPromptAppend({ isScheduledTask: true, memoryFile: memFile, groupDir: dir });
    expect(out).not.toContain('Memory habits');
    expect(out).toContain('Learned memory');
  });
});

describe('notes index', () => {
  it('inlines small notes, lists big ones, skips CLAUDE.md/learned memory, summarizes archives', () => {
    fs.writeFileSync(path.join(dir, 'memory.md'), '# Nano Memory\n- Josh = Jötunn (ID 288881039760293888)');
    fs.writeFileSync(path.join(dir, 'preferences.md'), 'always run tsc');
    fs.writeFileSync(path.join(dir, 'big-log.md'), 'x'.repeat(9000));
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'SHOULD NOT APPEAR');
    fs.writeFileSync(path.join(dir, 'learned-memory.md'), 'ALSO NOT HERE');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not markdown');
    fs.mkdirSync(path.join(dir, 'conversations'));
    fs.writeFileSync(path.join(dir, 'conversations', '2026-02-26-a.md'), 'a');
    fs.writeFileSync(path.join(dir, 'conversations', '2026-12-09-b.md'), 'b');

    const out = buildNotesPrompt(dir);
    expect(out).toContain('### memory.md');
    expect(out).toContain('Josh = Jötunn');
    expect(out).toContain('### preferences.md');
    expect(out).toMatch(/big-log\.md \(9 KB/);
    expect(out).not.toContain('x'.repeat(100));
    expect(out).not.toContain('SHOULD NOT APPEAR');
    expect(out).not.toContain('ALSO NOT HERE');
    expect(out).not.toContain('not markdown');
    expect(out).toContain('2 files');
    expect(out).toContain('newest 2026-12-09-b.md');
  });

  it('respects the total inline budget', () => {
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, `n${i}.md`), String(i).repeat(3500));
    const out = buildNotesPrompt(dir);
    expect((out.match(/^### /gm) || []).length).toBe(2); // 2 x 3500 fits in 10k, the 3rd would not
    expect((out.match(/Read it when relevant/g) || []).length).toBe(3);
  });

  it('is empty for an empty or missing folder', () => {
    expect(buildNotesPrompt(dir)).toBe('');
    expect(buildNotesPrompt(path.join(dir, 'nope'))).toBe('');
  });

  it('memory prompt points at the notes instead of implying total amnesia', () => {
    const out = buildSystemPromptAppend({ isScheduledTask: false, memoryFile: memFile, groupDir: dir });
    expect(out).toContain('This is only part of what you know');
  });
});
