/**
 * Refusal / API-error handling for agent turns.
 *
 * Newer models run safety classifiers that can decline a turn (e.g.
 * `reasoning_extraction`). Claude Code reports that as a
 * `system/model_refusal_no_fallback` event followed by a result whose text is
 * "API Error: … safeguards flagged this message …". Two things matter:
 *
 *  1. That text must never be posted to the chat.
 *  2. A refused turn often comes from the *history*, not the new message
 *     (e.g. a long session resumed from an older model containing earlier
 *     attempts to get the bot to spell out its reasoning). Every later turn in
 *     that session is flagged too, so the fix is a fresh session.
 */

/** Short, neutral reply when a fresh session still declines the message. */
export const REFUSAL_REPLY = "can't help with that one.";

/** Generic reply when the API fails for another reason (overload, etc). */
export const API_ERROR_REPLY = 'ran into an error on my end, try again in a minute.';

export type TurnOutcome =
  | { kind: 'ok'; text: string | null }
  | { kind: 'refusal'; category: string | null; text: string | null }
  | { kind: 'api_error'; text: string };

const REFUSAL_TEXT_RE = /safeguards flagged|stopped by a safety classifier|usage policy/i;

export function isApiErrorText(text: string | null | undefined): boolean {
  return !!text && /^\s*API Error\b/.test(text);
}

/**
 * Tracks refusal signals across the SDK message stream of one query and
 * classifies each `result` message.
 */
export class TurnClassifier {
  private pendingRefusal: { category: string | null } | null = null;

  /** Feed every SDK message (only system refusal events are used). */
  observe(message: { type: string; subtype?: string; api_refusal_category?: string | null }): void {
    if (message.type === 'system' && message.subtype === 'model_refusal_no_fallback') {
      this.pendingRefusal = { category: message.api_refusal_category ?? null };
    }
  }

  /** Classify a `result` message; resets per-turn state. */
  classifyResult(result: { is_error?: boolean; result?: string | null }): TurnOutcome {
    const text = typeof result.result === 'string' ? result.result : null;
    const refusal = this.pendingRefusal;
    this.pendingRefusal = null;

    if (refusal) return { kind: 'refusal', category: refusal.category, text };
    if (isApiErrorText(text) || result.is_error) {
      if (text && REFUSAL_TEXT_RE.test(text)) {
        const category = text.match(/\[([a-z_]+)\]/)?.[1] ?? null;
        return { kind: 'refusal', category, text };
      }
      if (isApiErrorText(text) || !text) return { kind: 'api_error', text: text ?? 'unknown API error' };
    }
    return { kind: 'ok', text };
  }
}

export interface QueryLike {
  refused?: { category: string | null };
  closedDuringQuery: boolean;
}

/**
 * Run the refusal recovery ladder for one prompt.
 * - not refused: pass through.
 * - refused on a resumed session: retry once in a fresh session.
 * - refused in a fresh session (or the retry was refused too): decline.
 * `sessionReplaced` means the caller must drop its current session id/resume
 * point (the retried query, if any, created a new session).
 */
export async function recoverFromRefusal<R extends QueryLike>(
  first: R,
  opts: { resumedSession: boolean; retryFresh: () => Promise<R>; log?: (m: string) => void },
): Promise<{ result: R; declined: boolean; sessionReplaced: boolean }> {
  if (!first.refused) return { result: first, declined: false, sessionReplaced: false };
  const log = opts.log ?? (() => {});
  const plan = planRefusalRecovery({ resumedSession: opts.resumedSession, alreadyRetried: false });
  if (plan === 'retry_fresh' && !first.closedDuringQuery) {
    log(`Refused on a resumed session (category: ${first.refused.category ?? 'unknown'}); retrying in a fresh session`);
    const second = await opts.retryFresh();
    if (!second.refused) return { result: second, declined: false, sessionReplaced: true };
    log('Refused again in a fresh session; declining');
    return { result: second, declined: true, sessionReplaced: true };
  }
  log(`Refused in a fresh session (category: ${first.refused.category ?? 'unknown'}); declining`);
  return { result: first, declined: true, sessionReplaced: true };
}

/**
 * What to do after a refused turn:
 * - on a resumed session (first attempt): retry the same prompt in a fresh
 *   session — the history was probably the trigger;
 * - otherwise: the message itself is the trigger, so decline briefly and drop
 *   the session (it now contains the refused turn).
 */
export function planRefusalRecovery(opts: { resumedSession: boolean; alreadyRetried: boolean }):
  | 'retry_fresh'
  | 'decline_and_reset' {
  return opts.resumedSession && !opts.alreadyRetried ? 'retry_fresh' : 'decline_and_reset';
}
