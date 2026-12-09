import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, expect, it } from 'vitest';

import {
  cleanGifTitle,
  describeAudio,
  findMediaLinks,
  formatDuration,
  metaValues,
  pickGifMedia,
  pruneOldFiles,
  sniffImageType,
  titleFromSlug,
} from './media.js';

describe('findMediaLinks', () => {
  it('detects GIF picker links from Tenor, Klipy and Giphy', () => {
    const links = findMediaLinks(
      'lol https://tenor.com/view/komaru-explode-nuke-button-cat-gif-4127386105392241206 and https://klipy.com/gifs/tiger-tiger-woods plus https://giphy.com/gifs/abc-123',
    );
    expect(links).toEqual([
      { url: 'https://tenor.com/view/komaru-explode-nuke-button-cat-gif-4127386105392241206', kind: 'gif-page' },
      { url: 'https://klipy.com/gifs/tiger-tiger-woods', kind: 'gif-page' },
      { url: 'https://giphy.com/gifs/abc-123', kind: 'gif-page' },
    ]);
  });

  it('detects direct image URLs (Discord CDN, tumblr) including query strings', () => {
    const links = findMediaLinks(
      'https://cdn.discordapp.com/attachments/1/2/image0.gif?ex=abc https://64.media.tumblr.com/x/s400x600/eb7.gif',
    );
    expect(links.map((l) => l.kind)).toEqual(['direct-image', 'direct-image']);
    expect(links[0].url).toContain('image0.gif?ex=abc');
  });

  it('ignores ordinary links, dedupes, strips trailing punctuation and caps the count', () => {
    expect(findMediaLinks('see https://x.com/Alibaba_Qwen/status/2128672205282435077')).toEqual([]);
    expect(findMediaLinks('https://klipy.com/gifs/a https://klipy.com/gifs/a')).toHaveLength(1);
    expect(findMediaLinks('look: https://example.com/pic.png.')[0].url).toBe('https://example.com/pic.png');
    const many = Array.from({ length: 6 }, (_, i) => `https://klipy.com/gifs/g${i}`).join(' ');
    expect(findMediaLinks(many)).toHaveLength(3);
  });

  it('handles tenor locale paths', () => {
    expect(findMediaLinks('https://tenor.com/en-GB/view/cat-gif-1')[0].kind).toBe('gif-page');
  });
});

describe('GIF page parsing', () => {
  const tenorHtml = `
    <meta class="dynamic" property="og:title" content="Komaru Explode Nuke Button GIF - Komaru explode Nuke button Cat - Discover &amp; Share GIFs">
    <meta class="dynamic" property="og:image" content="https://media1.tenor.com/m/OUdry4bJmjYAAAAC/komaru-explode-nuke-button.gif">
    <meta class="dynamic" property="og:video" content="https://media.tenor.com/x.mp4">`;
  const klipyHtml = `
    <meta property="og:title" content="KLIPY: Tiger Tiger Woods GIF – View &amp; Share"/>
    <meta property="og:image" content="https://static2.klipy.com/ii/abc/dd/5b/vBdny6cm.webp"/>
    <meta property="og:image" content="https://static2.klipy.com/ii/abc/dd/5b/dmc57k98.gif"/>`;

  it('reads meta tags in either attribute order and decodes entities', () => {
    expect(metaValues(tenorHtml, 'og:title')[0]).toContain('Discover & Share');
    expect(metaValues('<meta content="https://a/b.gif" property="og:image">', 'og:image')).toEqual(['https://a/b.gif']);
  });

  it('prefers the .gif over a .webp preview', () => {
    expect(pickGifMedia(tenorHtml)).toBe('https://media1.tenor.com/m/OUdry4bJmjYAAAAC/komaru-explode-nuke-button.gif');
    expect(pickGifMedia(klipyHtml)).toBe('https://static2.klipy.com/ii/abc/dd/5b/dmc57k98.gif');
    expect(pickGifMedia('<meta property="og:image" content="https://a/x.webp">')).toBe('https://a/x.webp');
    expect(pickGifMedia('<html></html>')).toBeNull();
  });

  it('cleans site boilerplate out of titles', () => {
    expect(cleanGifTitle(metaValues(tenorHtml, 'og:title')[0])).toBe('Komaru Explode Nuke Button');
    expect(cleanGifTitle(metaValues(klipyHtml, 'og:title')[0])).toBe('Tiger Tiger Woods');
  });

  it('derives a readable title from the URL slug', () => {
    expect(titleFromSlug('https://tenor.com/view/komaru-explode-nuke-button-cat-gif-4127386105392241206')).toBe(
      'komaru explode nuke button cat',
    );
    expect(titleFromSlug('https://klipy.com/gifs/itachi-naruto-39')).toBe('itachi naruto');
    expect(titleFromSlug('not a url')).toBe('');
  });
});

describe('sniffImageType', () => {
  it('identifies image formats by magic bytes, not extension', () => {
    const pad = Buffer.alloc(8);
    expect(sniffImageType(Buffer.concat([Buffer.from('GIF89a'), pad]))).toBe('gif');
    expect(sniffImageType(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pad]))).toBe('png');
    expect(sniffImageType(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), pad]))).toBe('jpg');
    expect(sniffImageType(Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), pad]))).toBe('webp');
    expect(sniffImageType(Buffer.from('<!doctype html><html>'))).toBeNull();
  });
});

describe('describeAudio', () => {
  it('formats a voice message transcript with duration', () => {
    expect(
      describeAudio('Voice message', 'voice-message.ogg', { text: 'yo guys', language: 'en', duration: 5.2, truncated: false }),
    ).toBe('[Voice message (0:05) — transcript: "yo guys"]');
  });

  it('labels audio files by name and notes truncation', () => {
    expect(
      describeAudio('Audio', 'memo.mp3', { text: 'hi', language: 'en', duration: 700, truncated: true }),
    ).toBe('[Audio: memo.mp3 (11:40) (transcript covers the first 10 minutes) — transcript: "hi"]');
  });

  it('flags low-confidence transcripts so the agent can hedge', () => {
    expect(
      describeAudio('Voice message', 'v.ogg', { text: 'fish', language: 'en', duration: 1.5, truncated: false, lowConfidence: true }),
    ).toBe('[Voice message (0:02) — transcript (unclear audio — transcript may be wrong): "fish"]');
  });

  it('degrades gracefully when transcription fails or finds no speech', () => {
    expect(describeAudio('Voice message', 'v.ogg', null, 3)).toBe('[Voice message (0:03) — could not be transcribed]');
    expect(describeAudio('Video', 'clip.mp4', { text: '', language: null, duration: 4, truncated: false })).toBe(
      '[Video: clip.mp4 (0:04) — no speech detected]',
    );
  });

  it('formatDuration pads seconds', () => {
    expect(formatDuration(65)).toBe('1:05');
    expect(formatDuration(0)).toBe('0:00');
  });
});

describe('pruneOldFiles', () => {
  it('deletes only files older than the cutoff', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-'));
    const oldF = path.join(dir, 'old.png');
    const newF = path.join(dir, 'new.png');
    fs.writeFileSync(oldF, 'x');
    fs.writeFileSync(newF, 'x');
    const now = Date.now();
    fs.utimesSync(oldF, new Date(now - 20 * 86400_000), new Date(now - 20 * 86400_000));
    expect(pruneOldFiles(dir, 14 * 86400_000, now)).toBe(1);
    expect(fs.existsSync(oldF)).toBe(false);
    expect(fs.existsSync(newF)).toBe(true);
    expect(pruneOldFiles(path.join(dir, 'missing'), 1)).toBe(0);
    fs.rmSync(dir, { recursive: true });
  });
});
