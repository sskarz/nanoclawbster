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
  renderArgs,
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

  it('renders with a throwaway profile and the requested viewport', () => {
    const args = renderArgs({ htmlPath: '/tmp/r/page.html', outPath: '/tmp/r/out.png', profileDir: '/tmp/r/profile', width: 800, height: 600, scale: 2 });
    expect(args).toContain('--headless=new');
    expect(args).toContain('--user-data-dir=/tmp/r/profile');
    expect(args).toContain('--window-size=800,600');
    expect(args).toContain('--force-device-scale-factor=2');
    expect(args).toContain('--screenshot=/tmp/r/out.png');
    expect(args.at(-1)).toBe('file:///tmp/r/page.html');
    // never the agent's persistent browser profile
    expect(args.join(' ')).not.toContain('.browser-profile');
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

describe('live view helpers', () => {
  it('clears stale Chrome singleton locks (including dangling symlinks) and nothing else', async () => {
    const { clearStaleProfileLocks } = await import('./live-view.js');
    const profile = path.join(dir, '.browser-profile');
    fs.mkdirSync(profile);
    fs.symlinkSync('old-host-1234', path.join(profile, 'SingletonLock')); // dangling, as Chrome leaves it
    fs.writeFileSync(path.join(profile, 'SingletonCookie'), '');
    fs.writeFileSync(path.join(profile, 'Cookies'), 'keep me');
    expect(clearStaleProfileLocks(profile).sort()).toEqual(['SingletonCookie', 'SingletonLock']);
    expect(fs.existsSync(path.join(profile, 'Cookies'))).toBe(true);
    expect(clearStaleProfileLocks(undefined)).toEqual([]);
  });

  it('forwards TCP traffic to the loopback target', async () => {
    const net = await import('net');
    const { startForwarder } = await import('./live-view.js');
    const target = net.createServer((s) => s.end('dashboard-ok'));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', () => r()));
    const targetPort = (target.address() as { port: number }).port;
    const fwd = startForwarder(0, targetPort, '127.0.0.1');
    await new Promise<void>((r) => (fwd.listening ? r() : fwd.once('listening', () => r())));
    const fwdPort = (fwd.address() as { port: number }).port;
    const got = await new Promise<string>((resolve) => {
      let data = '';
      const c = net.connect(fwdPort, '127.0.0.1');
      c.on('data', (d) => (data += d));
      c.on('end', () => resolve(data));
    });
    expect(got).toBe('dashboard-ok');
    fwd.close();
    target.close();
  });
});

describe('browser guidance by chat', () => {
  it('only the admin chat is told about the live view and sign-ins', async () => {
    const { buildCapabilitiesPrompt } = await import('./prompt-additions.js');
    expect(buildCapabilitiesPrompt({ isScheduledTask: false, isAdmin: true })).toContain('live view');
    const other = buildCapabilitiesPrompt({ isScheduledTask: false, isAdmin: false });
    expect(other).not.toContain('live view');
    expect(other).toContain("Don't sign in to accounts in this chat");
    expect(other).toContain('render_image');
    expect(other).toContain('search_history');
    expect(other).not.toContain('generate_image');
  });
});
