/**
 * Proactive check-ins ("watches").
 *
 * A watch is a scheduled task the agent sets up — on request or on its own
 * initiative — to keep an eye on something the chat cares about (a game
 * score, a product launch, a release) and ping the chat only when there is
 * something new. Watches run in an isolated session; continuity between runs
 * comes from a notes file per watch in the group folder.
 */
import { CronExpressionParser } from 'cron-parser';

import { TIMEZONE, WATCH_MAX_MESSAGES_PER_DAY, WATCH_MIN_INTERVAL_MS } from './config.js';
import { ScheduledTask } from './types.js';

export const WATCH_NOTES_DIR = '/workspace/group/watches';

export function watchNotesPath(taskId: string): string {
  return `${WATCH_NOTES_DIR}/${taskId}.md`;
}

/** Wrap the stored watch instructions with the rules every check follows. */
export function buildWatchPrompt(task: Pick<ScheduledTask, 'id' | 'prompt' | 'expires_at'>, now = new Date()): string {
  const notes = watchNotesPath(task.id);
  const expiry = task.expires_at
    ? `\nThis watch expires automatically at ${task.expires_at}.`
    : '';
  return `[PROACTIVE CHECK-IN — watch ${task.id}]
You set this up to keep an eye on something for the chat. Current time: ${now.toISOString()}.${expiry}

What to watch for:
${task.prompt}

How this works:
1. Read your notes from earlier checks at ${notes} (it may not exist yet on the first run).
2. Look up the current state. Prefer the web-researcher subagent for lookups.
3. Decide whether there is something NEW since your notes that the chat would genuinely want to hear about right now (a final score, a launch going live, a big change). Routine "nothing changed" is NOT worth a message.
4. If yes, call send_message once with a short, natural message, like you're dropping into the conversation. No preamble like "Update:" or "As requested". Don't repeat anything your notes say you already told them.
5. If no, stay silent — your plain text output is never shown to anyone.
6. Always update ${notes}: append a line with the time, what you found, and whether you messaged the chat.
7. If what you're watching is finished for good (the game ended and you reported the result, the launch happened and you announced it), call cancel_task with task_id "${task.id}" so you stop checking.`;
}

/**
 * Validate a watch schedule. Returns an error string, or null when fine.
 * Watches must not run more often than WATCH_MIN_INTERVAL_MS.
 */
export function validateWatchSchedule(
  scheduleType: string,
  scheduleValue: string,
  minIntervalMs = WATCH_MIN_INTERVAL_MS,
): string | null {
  const minMinutes = Math.round(minIntervalMs / 60000);
  if (scheduleType === 'interval') {
    const ms = parseInt(scheduleValue, 10);
    if (isNaN(ms) || ms <= 0) return `Invalid interval "${scheduleValue}"`;
    if (ms < minIntervalMs) return `Watches can run at most every ${minMinutes} minutes`;
    return null;
  }
  if (scheduleType === 'cron') {
    try {
      const it = CronExpressionParser.parse(scheduleValue, { tz: TIMEZONE });
      // Check the smallest gap over the next few runs (catches "*/5 * * * *").
      let prev = it.next().getTime();
      for (let i = 0; i < 6; i++) {
        const next = it.next().getTime();
        if (next - prev < minIntervalMs) return `Watches can run at most every ${minMinutes} minutes`;
        prev = next;
      }
      return null;
    } catch {
      return `Invalid cron expression "${scheduleValue}"`;
    }
  }
  return 'Watches must use a cron or interval schedule';
}

/** Rolling 24h counter of proactive watch messages per chat. */
export class ProactiveRateLimiter {
  private sent = new Map<string, number[]>();

  constructor(
    private maxPerDay = WATCH_MAX_MESSAGES_PER_DAY,
    private windowMs = 24 * 60 * 60 * 1000,
  ) {}

  /** Returns true (and records the send) if another message is allowed. */
  tryConsume(chatJid: string, now = Date.now()): boolean {
    const recent = (this.sent.get(chatJid) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.maxPerDay) {
      this.sent.set(chatJid, recent);
      return false;
    }
    recent.push(now);
    this.sent.set(chatJid, recent);
    return true;
  }
}

/** True when a task has an expiry and it has passed. */
export function isExpired(task: Pick<ScheduledTask, 'expires_at'>, now = new Date()): boolean {
  if (!task.expires_at) return false;
  const t = new Date(task.expires_at).getTime();
  return !isNaN(t) && t <= now.getTime();
}
