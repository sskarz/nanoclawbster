import { describe, expect, it } from 'vitest';

import {
  buildWatchPrompt,
  isExpired,
  ProactiveRateLimiter,
  validateWatchSchedule,
  watchNotesPath,
} from './watch.js';

describe('validateWatchSchedule', () => {
  it('accepts sparse schedules', () => {
    expect(validateWatchSchedule('interval', String(30 * 60_000))).toBeNull();
    expect(validateWatchSchedule('cron', '*/30 16-20 * * *')).toBeNull();
    expect(validateWatchSchedule('cron', '0 9,17 * * *')).toBeNull();
  });

  it('rejects schedules that run more often than every 15 minutes', () => {
    expect(validateWatchSchedule('interval', String(5 * 60_000))).toMatch(/every 15 minutes/);
    expect(validateWatchSchedule('cron', '*/5 * * * *')).toMatch(/every 15 minutes/);
    // Bursty cron: two runs one minute apart.
    expect(validateWatchSchedule('cron', '0,1 * * * *')).toMatch(/every 15 minutes/);
  });

  it('rejects one-shot and malformed schedules', () => {
    expect(validateWatchSchedule('once', '2026-12-10T10:00:00')).toMatch(/cron or interval/);
    expect(validateWatchSchedule('cron', 'not a cron')).toMatch(/Invalid cron/);
    expect(validateWatchSchedule('interval', 'abc')).toMatch(/Invalid interval/);
  });
});

describe('buildWatchPrompt', () => {
  it('wraps instructions with the notes file, silence rule and self-cancel id', () => {
    const p = buildWatchPrompt(
      { id: 'watch-1-abc', prompt: 'Lakers vs Jazz tonight: post the final score.', expires_at: '2026-12-11T07:00:00.000Z' },
      new Date('2026-12-10T03:00:00Z'),
    );
    expect(p).toContain('Lakers vs Jazz tonight: post the final score.');
    expect(p).toContain(watchNotesPath('watch-1-abc'));
    expect(p).toContain('cancel_task with task_id "watch-1-abc"');
    expect(p).toContain('stay silent');
    expect(p).toContain('expires automatically at 2026-12-11T07:00:00.000Z');
    expect(p).toContain('2026-12-10T03:00:00.000Z');
  });

  it('omits the expiry line when there is none', () => {
    expect(buildWatchPrompt({ id: 'w', prompt: 'x', expires_at: null })).not.toContain('expires automatically');
  });
});

describe('ProactiveRateLimiter', () => {
  it('allows up to the daily max per chat, then blocks until the window rolls', () => {
    const rl = new ProactiveRateLimiter(2, 1000);
    expect(rl.tryConsume('a', 0)).toBe(true);
    expect(rl.tryConsume('a', 10)).toBe(true);
    expect(rl.tryConsume('a', 20)).toBe(false);
    expect(rl.tryConsume('b', 20)).toBe(true); // independent per chat
    expect(rl.tryConsume('a', 1001)).toBe(true); // first send aged out
  });
});

describe('isExpired', () => {
  it('compares expires_at to now', () => {
    const now = new Date('2026-12-10T00:00:00Z');
    expect(isExpired({ expires_at: '2026-12-09T23:59:59Z' }, now)).toBe(true);
    expect(isExpired({ expires_at: '2026-12-10T00:00:01Z' }, now)).toBe(false);
    expect(isExpired({ expires_at: null }, now)).toBe(false);
    expect(isExpired({ expires_at: 'garbage' }, now)).toBe(false);
  });
});
