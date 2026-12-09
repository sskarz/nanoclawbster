import { describe, expect, it, vi } from 'vitest';

import {
  API_ERROR_REPLY,
  isApiErrorText,
  planRefusalRecovery,
  recoverFromRefusal,
  REFUSAL_REPLY,
  TurnClassifier,
} from './refusal.js';

// Shapes taken from the production transcript of the 2026-12-09 incident.
const REFUSAL_EVENT = {
  type: 'system',
  subtype: 'model_refusal_no_fallback',
  original_model: 'claude-sonnet-5-5',
  api_refusal_category: 'reasoning_extraction',
};
const REFUSAL_RESULT = {
  type: 'result',
  subtype: 'success',
  is_error: true,
  result:
    "API Error: Sonnet 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup).\n\nIt looked like a request for Claude's internal reasoning.\n\nDetails: [reasoning_extraction]",
};

describe('TurnClassifier', () => {
  it('classifies a refusal from the structured event', () => {
    const c = new TurnClassifier();
    c.observe(REFUSAL_EVENT);
    expect(c.classifyResult(REFUSAL_RESULT)).toMatchObject({ kind: 'refusal', category: 'reasoning_extraction' });
  });

  it('falls back to the error text when no event was seen (older CLI)', () => {
    const c = new TurnClassifier();
    expect(c.classifyResult(REFUSAL_RESULT)).toMatchObject({ kind: 'refusal', category: 'reasoning_extraction' });
  });

  it('resets between turns', () => {
    const c = new TurnClassifier();
    c.observe(REFUSAL_EVENT);
    c.classifyResult(REFUSAL_RESULT);
    expect(c.classifyResult({ is_error: false, result: 'yo whats up' })).toEqual({ kind: 'ok', text: 'yo whats up' });
  });

  it('marks other API errors as api_error, normal replies as ok', () => {
    const c = new TurnClassifier();
    expect(c.classifyResult({ is_error: true, result: 'API Error: 529 Overloaded' })).toEqual({
      kind: 'api_error',
      text: 'API Error: 529 Overloaded',
    });
    expect(c.classifyResult({ is_error: false, result: 'the API Error docs say…' }).kind).toBe('ok');
    expect(c.classifyResult({ is_error: false, result: null })).toEqual({ kind: 'ok', text: null });
  });

  it('ignores unrelated system messages', () => {
    const c = new TurnClassifier();
    c.observe({ type: 'system', subtype: 'init' });
    c.observe({ type: 'assistant' });
    expect(c.classifyResult({ is_error: false, result: 'hi' }).kind).toBe('ok');
  });

  it('isApiErrorText only matches the prefix', () => {
    expect(isApiErrorText('API Error: x')).toBe(true);
    expect(isApiErrorText('  API Error: x')).toBe(true);
    expect(isApiErrorText('an API Error happened')).toBe(false);
    expect(isApiErrorText(null)).toBe(false);
  });
});

describe('refusal recovery ladder', () => {
  const ok = { closedDuringQuery: false, newSessionId: 'fresh-1' };
  const refused = { closedDuringQuery: false, refused: { category: 'reasoning_extraction' } };

  it('passes through normal turns untouched', async () => {
    const retry = vi.fn();
    const r = await recoverFromRefusal(ok, { resumedSession: true, retryFresh: retry });
    expect(r).toEqual({ result: ok, declined: false, sessionReplaced: false });
    expect(retry).not.toHaveBeenCalled();
  });

  it('poisoned history: refused on a resumed session, fresh retry succeeds', async () => {
    const retry = vi.fn().mockResolvedValue(ok);
    const r = await recoverFromRefusal<typeof ok & typeof refused>(refused as never, {
      resumedSession: true,
      retryFresh: retry,
    });
    expect(retry).toHaveBeenCalledOnce();
    expect(r).toEqual({ result: ok, declined: false, sessionReplaced: true });
  });

  it('the message itself is the trigger: retry refused too, so decline', async () => {
    const retry = vi.fn().mockResolvedValue(refused);
    const r = await recoverFromRefusal(refused, { resumedSession: true, retryFresh: retry });
    expect(retry).toHaveBeenCalledOnce();
    expect(r.declined).toBe(true);
    expect(r.sessionReplaced).toBe(true);
  });

  it('refused in an already-fresh session: decline without retrying', async () => {
    const retry = vi.fn();
    const r = await recoverFromRefusal(refused, { resumedSession: false, retryFresh: retry });
    expect(retry).not.toHaveBeenCalled();
    expect(r.declined).toBe(true);
  });

  it('does not retry when the container is closing', async () => {
    const retry = vi.fn();
    const r = await recoverFromRefusal({ ...refused, closedDuringQuery: true }, { resumedSession: true, retryFresh: retry });
    expect(retry).not.toHaveBeenCalled();
    expect(r.declined).toBe(true);
  });

  it('planRefusalRecovery never retries twice', () => {
    expect(planRefusalRecovery({ resumedSession: true, alreadyRetried: false })).toBe('retry_fresh');
    expect(planRefusalRecovery({ resumedSession: true, alreadyRetried: true })).toBe('decline_and_reset');
    expect(planRefusalRecovery({ resumedSession: false, alreadyRetried: false })).toBe('decline_and_reset');
  });

  it('user-facing replies contain no raw error text', () => {
    expect(REFUSAL_REPLY).not.toMatch(/API Error|safeguard/i);
    expect(API_ERROR_REPLY).not.toMatch(/API Error/);
  });
});
