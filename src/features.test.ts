/**
 * Tests for the feature-request batch: context-only events (reactions,
 * proactive posts), watch creation via IPC, and the outbound IPC message path.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  _initTestDatabase,
  createTask,
  getAllTasks,
  deleteSession,
  getAllSessions,
  getMessagesSince,
  getNewMessages,
  setSession,
  setRegisteredGroup,
  storeChatMetadata,
  storeMessage,
} from './db.js';
import { IpcDeps, parseLocalTimestamp, processMessageIpc, processTaskIpc } from './ipc.js';
import { actionableMessages, isRawApiError } from './router.js';
import { RegisteredGroup } from './types.js';

const GENERAL: RegisteredGroup = {
  name: 'General',
  folder: 'general',
  trigger: '@Andy',
  added_at: '2024-01-01T00:00:00.000Z',
};
const JID = 'dc:111';

let groups: Record<string, RegisteredGroup>;
let sent: Array<{ jid: string; text: string; files?: string[] }>;
let recorded: Array<{ jid: string; text: string; origin: string }>;
let deps: IpcDeps;
let ipcBase: string;

beforeEach(() => {
  _initTestDatabase();
  groups = { [JID]: GENERAL };
  setRegisteredGroup(JID, GENERAL);
  storeChatMetadata(JID, '2024-01-01T00:00:00.000Z', 'General');
  sent = [];
  recorded = [];
  ipcBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-'));
  deps = {
    sendMessage: async (jid, text, files) => {
      sent.push({ jid, text, files });
    },
    registeredGroups: () => groups,
    registerGroup: () => {},
    getAvailableGroups: () => [],
    writeGroupsSnapshot: () => {},
    recordProactivePost: (jid, text, origin) => recorded.push({ jid, text, origin }),
  };
});

// --- context-only messages -------------------------------------------------

describe('context-only messages (reactions, proactive posts)', () => {
  function msg(id: string, ts: string, content: string, ctx = false) {
    storeMessage({
      id,
      chat_jid: JID,
      sender: 'u1',
      sender_name: 'Josh',
      content,
      timestamp: ts,
      is_from_me: false,
      is_context_only: ctx,
    });
  }

  it('round-trips the flag through the DB as a boolean', () => {
    msg('m1', '2024-01-01T00:00:01.000Z', 'hello');
    msg('r1', '2024-01-01T00:00:02.000Z', '[Reaction] 😂 on your message: "hi"', true);
    const rows = getMessagesSince(JID, '', 'Andy');
    expect(rows.map((r) => [r.id, r.is_context_only])).toEqual([
      ['m1', false],
      ['r1', true],
    ]);
    const { messages } = getNewMessages([JID], '', 'Andy');
    expect(messages.find((m) => m.id === 'r1')?.is_context_only).toBe(true);
  });

  it('actionableMessages drops reactions so they never wake the agent', () => {
    msg('r1', '2024-01-01T00:00:01.000Z', '[Reaction] 👍 on your message: "x"', true);
    expect(actionableMessages(getMessagesSince(JID, '', 'Andy'))).toEqual([]);
    msg('m2', '2024-01-01T00:00:02.000Z', '@Andy what was that about');
    const all = getMessagesSince(JID, '', 'Andy');
    // Both are included as context for the run, only one is actionable.
    expect(all).toHaveLength(2);
    expect(actionableMessages(all).map((m) => m.id)).toEqual(['m2']);
  });

  it('a repeated reaction replaces the earlier row (stable id)', () => {
    msg('reaction-1-u1-😂', '2024-01-01T00:00:01.000Z', '[Reaction] 😂', true);
    msg('reaction-1-u1-😂', '2024-01-01T00:00:05.000Z', '[Reaction] 😂', true);
    expect(getMessagesSince(JID, '', 'Andy')).toHaveLength(1);
  });
});

// --- outbound IPC messages -------------------------------------------------

describe('processMessageIpc', () => {
  it('sends normal chat messages without recording them as proactive', async () => {
    await processMessageIpc({ type: 'message', chatJid: JID, text: 'hi' }, 'general', false, ipcBase, deps);
    expect(sent).toEqual([{ jid: JID, text: 'hi', files: undefined }]);
    expect(recorded).toEqual([]);
  });

  it('records task/watch posts into chat history so the chat session knows', async () => {
    await processMessageIpc(
      { type: 'message', chatJid: JID, text: 'Lakers won 112-104', origin: 'watch' },
      'general',
      false,
      ipcBase,
      deps,
    );
    expect(sent).toHaveLength(1);
    expect(recorded).toEqual([{ jid: JID, text: 'Lakers won 112-104', origin: 'watch' }]);
  });

  it('sends image-only messages (no caption) and cleans up the attachment', async () => {
    const attDir = path.join(ipcBase, 'general', 'attachments');
    fs.mkdirSync(attDir, { recursive: true });
    fs.writeFileSync(path.join(attDir, 'image-1.png'), 'png');
    await processMessageIpc(
      { type: 'message', chatJid: JID, text: '', files: ['image-1.png'] },
      'general',
      false,
      ipcBase,
      deps,
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe('');
    expect(sent[0].files).toEqual([path.join(attDir, 'image-1.png')]);
    expect(fs.existsSync(path.join(attDir, 'image-1.png'))).toBe(false);
  });

  it('rejects attachment names that try to escape the attachments dir', async () => {
    await processMessageIpc(
      { type: 'message', chatJid: JID, text: 'x', files: ['../../../etc/passwd'] },
      'general',
      false,
      ipcBase,
      deps,
    );
    expect(sent[0].files).toBeUndefined();
  });

  it('drops messages that are entirely <internal> without throwing', async () => {
    await processMessageIpc(
      { type: 'message', chatJid: JID, text: '<internal>thinking</internal>' },
      'general',
      false,
      ipcBase,
      deps,
    );
    expect(sent).toEqual([]);
  });

  it('rate-limits proactive watch posts per chat', async () => {
    const jid = 'dc:ratelimit';
    groups[jid] = GENERAL;
    for (let i = 0; i < 12; i++) {
      await processMessageIpc({ type: 'message', chatJid: jid, text: `update ${i}`, origin: 'watch' }, 'general', false, ipcBase, deps);
    }
    // Default WATCH_MAX_MESSAGES_PER_DAY is 8
    expect(sent.filter((s) => s.jid === jid)).toHaveLength(8);
    // Ordinary chat replies are never limited
    await processMessageIpc({ type: 'message', chatJid: jid, text: 'reply' }, 'general', false, ipcBase, deps);
    expect(sent.at(-1)?.text).toBe('reply');
  });

  it('blocks a non-admin group from posting into another chat', async () => {
    groups['dc:other'] = { ...GENERAL, folder: 'other' };
    await processMessageIpc({ type: 'message', chatJid: 'dc:other', text: 'hi' }, 'general', false, ipcBase, deps);
    expect(sent).toEqual([]);
  });
});

// --- watch creation --------------------------------------------------------

describe('schedule_task with task_type watch', () => {
  const base = {
    type: 'schedule_task',
    task_type: 'watch',
    prompt: 'Check the Lakers score',
    schedule_type: 'cron',
    schedule_value: '*/30 16-20 * * *',
    targetJid: JID,
  };

  it('creates an isolated watch task with an id prefix and expiry', async () => {
    await processTaskIpc({ ...base, context_mode: 'group', expires_at: '2026-12-10T23:00:00' }, 'general', false, deps);
    const [t] = getAllTasks();
    expect(t.id).toMatch(/^watch-/);
    expect(t.task_type).toBe('watch');
    expect(t.context_mode).toBe('isolated');
    // 23:00 PST = 07:00 UTC next day
    expect(t.expires_at).toBe('2026-12-11T07:00:00.000Z');
    expect(t.next_run).toBeTruthy();
  });

  it('rejects watches that poll too often', async () => {
    await processTaskIpc({ ...base, schedule_value: '*/5 * * * *' }, 'general', false, deps);
    await processTaskIpc({ ...base, schedule_type: 'interval', schedule_value: '60000' }, 'general', false, deps);
    expect(getAllTasks()).toEqual([]);
  });

  it('caps active watches per group', async () => {
    for (let i = 0; i < 8; i++) {
      createTask({
        id: `watch-existing-${i}`,
        group_folder: 'general',
        chat_jid: JID,
        prompt: 'x',
        schedule_type: 'interval',
        schedule_value: '3600000',
        context_mode: 'isolated',
        task_type: 'watch',
        next_run: null,
        status: 'active',
        created_at: new Date().toISOString(),
      });
    }
    await processTaskIpc(base, 'general', false, deps);
    expect(getAllTasks().filter((t) => t.task_type === 'watch')).toHaveLength(8);
  });

  it('cannot target another group from a non-admin group', async () => {
    groups['dc:other'] = { ...GENERAL, folder: 'other' };
    await processTaskIpc({ ...base, targetJid: 'dc:other' }, 'general', false, deps);
    expect(getAllTasks()).toEqual([]);
  });

  it('plain schedule_task still creates a standard task', async () => {
    await processTaskIpc({ ...base, task_type: undefined }, 'general', false, deps);
    const [t] = getAllTasks();
    expect(t.id).toMatch(/^task-/);
    expect(t.task_type).toBe('standard');
  });
});

describe('parseLocalTimestamp', () => {
  it('interprets naive timestamps as America/Los_Angeles', () => {
    expect(parseLocalTimestamp('2026-07-01T12:00:00')).toBe('2026-07-01T19:00:00.000Z'); // PDT
    expect(parseLocalTimestamp('2026-12-01T12:00:00')).toBe('2026-12-01T20:00:00.000Z'); // PST
    expect(parseLocalTimestamp('nope')).toBeNull();
  });
});


describe('refusal safety net (host side)', () => {
  it('recognises raw API error text so it is never posted', () => {
    expect(isRawApiError("API Error: Sonnet 5.5's safeguards flagged this message")).toBe(true);
    expect(isRawApiError('the API Error was fixed')).toBe(false);
    expect(isRawApiError("can't help with that one.")).toBe(false);
  });

  it('deleteSession removes only that group’s stored session', () => {
    setSession('main', 'poisoned');
    setSession('discord-dm', 'keep');
    deleteSession('main');
    expect(getAllSessions()).toEqual({ 'discord-dm': 'keep' });
  });
});
