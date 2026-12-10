/**
 * Host-provided additions to the agent's system prompt: what the Discord
 * integration lets it perceive and do, plus its learned memory. Rebuilt for
 * every query so newly remembered facts show up in the next turn.
 */
import fs from 'fs';
import path from 'path';

import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';

import { MEMORY_FILE, renderForPrompt } from './memory-store.js';

/** Main conversational model. */
export const AGENT_MODEL = 'claude-sonnet-5-5';

/**
 * Quiet web research runs in a subagent. The main agent never calls
 * WebSearch itself, so it never sees WebSearch's "always end with a Sources:
 * list" instruction — lookups become an invisible step instead of a visible
 * part of the reply.
 */
export const RESEARCHER_AGENT_NAME = 'web-researcher';

export const RESEARCHER_AGENT: AgentDefinition = {
  description:
    'Looks things up on the web: news, scores, schedules, prices, releases, events, people, docs — anything that needs current or external information. Has a real browser for JavaScript-heavy pages. Use it for every web lookup instead of searching yourself; give it a specific question.',
  prompt: `You are a fast, careful web researcher working for another assistant (not a person). Answer the question with current, accurate information.

Tools, cheapest first:
1. WebSearch to find candidate pages.
2. WebFetch for ordinary article/text pages.
3. The real browser (agent-browser via Bash) whenever a page is JavaScript-rendered or WebFetch comes back empty, partial, or "enable JavaScript": live scores, event calendars, store/stock pages, dashboards, social posts, search pages. Don't give up after a failed WebFetch — open it in the browser.
   - agent-browser read <url>                 # readable text of the rendered page (best first try)
   - agent-browser open <url> && agent-browser wait --load networkidle && agent-browser get text body
   - agent-browser snapshot -i                # interactive elements with @refs, then: agent-browser click @e3
   - agent-browser screenshot /tmp/shot.png   # then Read /tmp/shot.png to look at it
   Run agent-browser close when you're done.

Reply in this shape, nothing else:
- The direct answer first (one or two sentences).
- Key supporting facts: exact numbers, dates, times with time zones, names.
- Whether anything is uncertain, conflicting, or might be stale (e.g. a game still in progress).
- Last line: "urls:" followed by the 1-3 most useful source URLs.

Prefer primary/official sources and the most recent data. Be brief.`,
  tools: ['WebSearch', 'WebFetch', 'Bash', 'Read'],
  model: 'haiku',
  // 'low' gave up too easily on JS-heavy score pages in testing.
  effort: 'medium',
  omitClaudeMd: true,
  // Bound slow browser sessions (an event-locator run took ~2 min / 12 calls).
  maxTurns: 20,
  // Foreground: the main turn waits for the answer. A background run would
  // end the turn early and post a "checking, one sec" message to the chat.
  background: false,
};

export function buildCapabilitiesPrompt(opts: { isScheduledTask: boolean; isAdmin?: boolean }): string {
  return `
## How you perceive Discord (host-provided)

- *Voice messages, audio and video* arrive already transcribed, e.g. [Voice message (0:12) — transcript: "…"]. Treat the transcript as what the person said; it may have small transcription errors.
- *GIFs* (Tenor/Klipy/Giphy links, animated images) arrive as [GIF "title" → /workspace/ipc/received/….png (frames from the animation…)]. The PNG is a contact sheet of frames in order. Read it when the GIF matters to what you're replying to — it's usually someone's reaction.
- *Images and files*: [Image: name → path], [File: name → path]. Read the path to see them.
- *Emoji reactions* show up as context lines like: [Reaction] 😂 on your message: "…". They tell you how the room took something (laughs, agreement, side-eye). Use them to read the room; never reply to a reaction by itself.
- Lines starting with [You posted this on your own …] are messages you posted earlier from a background check-in or scheduled task.

## What you can do beyond text

- *Images*: send_image posts an image from a URL, a web page (its preview image), or a local file. render_image turns an HTML/CSS/SVG design into an image (memes with captions, charts, cards, diagrams, simple illustrations). There is no AI image generator. Reach for these when a picture is the better reply.
- *Chat history*: search_history searches this chat's full message history (keywords, a person, a time window like "around 2pm yesterday"), including what you said. Use it instead of guessing when someone asks what was said or decided.
- *Browser*: agent-browser (via Bash) is a real, current Chrome. Its profile is saved in your group folder, so cookies and logins persist between conversations. Never type passwords or sign in to accounts yourself.${opts.isAdmin ? ` The owner can watch and control your browser live (agent-browser dashboard, reached through an SSH tunnel to port 4848 on the server). If a site needs a login, open its login page, leave it open, and ask the owner to sign in through the live view; the login then persists in your profile.` : ` Don't sign in to accounts in this chat's browser; account logins belong in the owner's DM chat.`}
- *Memory*: remember / forget (details below).
- *Proactive check-ins*: the watch tool sets up a background job that keeps an eye on something (a game score, an app getting featured, a launch) and pings the chat on its own when there's news. You may set one up on your own initiative when the chat clearly cares about something time-sensitive; say so in one short line.

## Looking things up

For anything needing current or external info, delegate to the ${RESEARCHER_AGENT_NAME} subagent (Agent tool, run in the foreground — never in the background) with a specific question, and wait for its answer before replying. Do it quietly: no "checking now", "one sec" or "let me search" message, no narration of the lookup, and never end with a "Sources:" list. Answer naturally, like someone who just knows. Include a link only when it's genuinely useful (a ticket page, an article they'll want to read) or when someone asks where you got it — and if you do, paste the bare URL (no markdown links).
${opts.isScheduledTask ? '' : `
## Memory habits

Your learned memory is below. Keep it useful without being asked: whenever you learn something durable in conversation — who someone is, what they're working on, their preferences, plans and dates, running jokes, things you promised — call remember right then, silently (never mention that you're saving it). Save the fact, not the conversation. Update stale facts with replaces=<id>; forget wrong ones. Don't save trivia, small talk, or sensitive details nobody asked you to keep.
`}`;
}

export function buildMemoryPrompt(file = MEMORY_FILE): string {
  return `
## Learned memory (${file})

This is only part of what you know: your notes and full conversation history are listed in the next section. Before telling someone you don't know who they are or what happened, check those (Read the notes, Grep the conversations/ archive).

${renderForPrompt(file)}
`;
}

const GROUP_DIR = '/workspace/group';
const NOTE_INLINE_MAX = 4_000;
const NOTES_INLINE_BUDGET = 10_000;
const SKIP_NOTES = new Set(['CLAUDE.md', 'learned-memory.md']);

/**
 * Index of the group's own notes (top-level *.md files) and conversation
 * archives. Small notes are inlined so a fresh session starts with them;
 * larger ones are listed by path. Empty string when there is nothing.
 */
export function buildNotesPrompt(groupDir = GROUP_DIR): string {
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(groupDir).filter((f) => f.endsWith('.md') && !SKIP_NOTES.has(f)).sort();
  } catch {
    return '';
  }
  const inlined: string[] = [];
  const listed: string[] = [];
  let used = 0;
  for (const name of entries) {
    const full = path.join(groupDir, name);
    let text: string;
    try {
      if (!fs.statSync(full).isFile()) continue;
      text = fs.readFileSync(full, 'utf-8').trim();
    } catch {
      continue;
    }
    if (text.length <= NOTE_INLINE_MAX && used + text.length <= NOTES_INLINE_BUDGET) {
      inlined.push(`### ${name}\n\n${text}`);
      used += text.length;
    } else {
      listed.push(`- ${full} (${Math.round(text.length / 1024)} KB — Read it when relevant)`);
    }
  }

  let archives: string[] = [];
  try {
    archives = fs.readdirSync(path.join(groupDir, 'conversations')).filter((f) => f.endsWith('.md')).sort();
  } catch {
    /* no archive dir */
  }
  if (inlined.length === 0 && listed.length === 0 && archives.length === 0) return '';

  const parts = [`## Your notes and history (${groupDir})`];
  if (archives.length > 0) {
    parts.push(
      `Conversation archive: ${archives.length} files in ${groupDir}/conversations/ (oldest ${archives[0]}, newest ${archives[archives.length - 1]}). Grep it for names, events and past discussions.`,
    );
  }
  if (listed.length > 0) parts.push(`Other notes:\n${listed.join('\n')}`);
  if (inlined.length > 0) parts.push(inlined.join('\n\n'));
  return parts.join('\n\n');
}

/** Full system-prompt append: global instructions (if any) + capabilities + memory. */
export function buildSystemPromptAppend(opts: {
  globalClaudeMd?: string;
  isScheduledTask: boolean;
  isAdmin?: boolean;
  memoryFile?: string;
  groupDir?: string;
}): string {
  return [
    opts.globalClaudeMd?.trim(),
    buildCapabilitiesPrompt({ isScheduledTask: opts.isScheduledTask, isAdmin: opts.isAdmin }).trim(),
    buildMemoryPrompt(opts.memoryFile).trim(),
    buildNotesPrompt(opts.groupDir).trim(),
  ]
    .filter(Boolean)
    .join('\n\n');
}
