import fs from 'fs';
import os from 'os';
import path from 'path';

import { beforeEach, describe, expect, it } from 'vitest';

import { ASSISTANT_NAME } from './config.js';
import { _initTestDatabase, setRegisteredGroup, storeChatMetadata, storeMessage } from './db.js';
import { buildFtsQuery, parseBound, runHistorySearch } from './history-search.js';
import { IpcDeps, processTaskIpc } from './ipc.js';
import { RegisteredGroup } from './types.js';

const GEN = 'dc:general';
const DM = 'dc:dm';

function msg(id: string, chat: string, iso: string, sender: string, content: string, extra: Record<string, unknown> = {}) {
  storeMessage({
    id,
    chat_jid: chat,
    sender: sender.toLowerCase(),
    sender_name: sender,
    content,
    timestamp: iso,
    is_from_me: false,
    ...extra,
  });
}

beforeEach(() => {
  _initTestDatabase();
  storeChatMetadata(GEN, '2026-01-01T00:00:00.000Z', 'General');
  storeChatMetadata(DM, '2026-01-01T00:00:00.000Z', 'DM');
  // Dec 9 2026, PST = UTC-8
  msg('1', GEN, '2026-12-09T21:00:00.000Z', 'Josh', 'anyone watching the lakers tonight?');
  msg('2', GEN, '2026-12-09T21:01:00.000Z', 'Brianc', 'yeah luka is cooking');
  msg('3', GEN, '2026-12-09T22:00:00.000Z', 'Kirtoisplayz', 'riftbound nexus nights are on friday');
  msg('4', GEN, '2026-12-09T22:05:00.000Z', 'Nano', 'Lakers won 117-113 in OKC', { sender: 'bot', is_bot_message: true });
  msg('5', GEN, '2026-12-09T22:06:00.000Z', 'Brianc', '[Reaction] 😂 on your message', { is_context_only: true });
  msg('6', GEN, '2026-12-09T22:07:00.000Z', 'Webhook', 'lakers webhook noise', { sender: 'system:composio' });
  msg('7', DM, '2026-12-09T22:10:00.000Z', 'sans', 'secret lakers plans in the DM');
  msg('8', GEN, '2026-11-01T20:00:00.000Z', 'Josh', 'the Lakers looked rough in preseason');
});

describe('buildFtsQuery', () => {
  it('quotes tokens (no operator injection) and prefix-matches longer words', () => {
    expect(buildFtsQuery('Lakers score', 'all')).toBe('"lakers"* "score"*');
    expect(buildFtsQuery('lakers OR NOT x" AND', 'any')).toBe('"lakers"* OR "or" OR "not"* OR "and"*');
    expect(buildFtsQuery('?? !', 'all')).toBeNull();
  });
});

describe('parseBound', () => {
  it('reads local dates and times as America/Los_Angeles', () => {
    expect(parseBound('2026-12-09', false)).toBe('2026-12-09T08:00:00.000Z');
    expect(parseBound('2026-12-09', true)).toBe('2026-12-10T07:59:59.000Z');
    expect(parseBound('2026-12-09T14:00', false)).toBe('2026-12-09T22:00:00.000Z');
    expect(parseBound('2026-12-09T22:00:00Z', false)).toBe('2026-12-09T22:00:00.000Z');
    expect(parseBound('garbage', false)).toBeNull();
  });
});

describe('runHistorySearch', () => {
  it('finds matches in this chat only, including the bot’s own replies, with PST times', () => {
    const out = runHistorySearch(GEN, { query: 'lakers', context: 0 });
    expect(out).toContain('Josh: anyone watching the lakers tonight?');
    expect(out).toContain(`${ASSISTANT_NAME} (you): Lakers won 117-113 in OKC`);
    expect(out).toContain('Josh: the Lakers looked rough in preseason');
    expect(out).toContain('[Wed, Dec 9, 1:00 PM]'); // 21:00Z = 1 PM PST
    expect(out).not.toContain('secret'); // other chat
    expect(out).not.toContain('webhook noise'); // system rows
    expect(out).not.toContain('[Reaction]'); // context-only rows
  });

  it('shows surrounding context and marks the hits', () => {
    const out = runHistorySearch(GEN, { query: 'luka', context: 1 });
    expect(out).toMatch(/► \[[^\]]+\] Brianc: yeah luka is cooking/);
    expect(out).toMatch(/ {2}\[[^\]]+\] Josh: anyone watching the lakers/);
  });

  it('falls back to any-word matching and says so', () => {
    const out = runHistorySearch(GEN, { query: 'lakers basketball', context: 0 });
    expect(out).toContain('no message had every word');
    expect(out).toContain('lakers tonight');
  });

  it('filters by sender and date range', () => {
    const bySender = runHistorySearch(GEN, { query: 'lakers', sender: 'josh', context: 0 });
    expect(bySender).toContain('preseason');
    expect(bySender).not.toContain('117-113');
    const byDate = runHistorySearch(GEN, { query: 'lakers', from: '2026-12-01', context: 0 });
    expect(byDate).not.toContain('preseason');
  });

  it('lists a time window when no query is given', () => {
    const out = runHistorySearch(GEN, { around: '2026-12-09T14:00', window_minutes: 10 });
    expect(out).toContain('riftbound nexus nights');
    expect(out).toContain('117-113');
    expect(out).not.toContain('luka'); // 13:01, outside 13:50–14:10
  });

  it('stems words (porter) and handles no results helpfully', () => {
    expect(runHistorySearch(GEN, { query: 'watch', context: 0 })).toContain('watching');
    expect(runHistorySearch(GEN, { query: 'zebra', context: 0 })).toMatch(/No messages match "zebra"/);
    expect(runHistorySearch(GEN, {})).toMatch(/Give a query/);
  });

  it('keeps the index in sync when a message is replaced', () => {
    msg('2', GEN, '2026-12-09T21:01:00.000Z', 'Brianc', 'edited: jokic is cooking');
    expect(runHistorySearch(GEN, { query: 'luka', context: 0 })).toMatch(/No messages match/);
    expect(runHistorySearch(GEN, { query: 'jokic', context: 0 })).toContain('edited: jokic');
  });
});

describe('search_history IPC', () => {
  const groups: Record<string, RegisteredGroup> = {
    [GEN]: { name: 'General', folder: 'general', trigger: '@Nano', added_at: '' },
    [DM]: { name: 'DM', folder: 'dm', trigger: '@Nano', added_at: '', isAdmin: true },
  };
  let deps: IpcDeps;
  let dataDir: string;

  beforeEach(() => {
    for (const [jid, g] of Object.entries(groups)) setRegisteredGroup(jid, g);
    deps = {
      sendMessage: async () => {},
      registeredGroups: () => groups,
      registerGroup: () => {},
      getAvailableGroups: () => [],
      writeGroupsSnapshot: () => {},
    };
    dataDir = path.resolve('data', 'ipc');
  });

  function readAnswer(folder: string, id: string): string {
    const f = path.join(dataDir, folder, 'responses', `${id}.json`);
    const answer = JSON.parse(fs.readFileSync(f, 'utf-8')).answer as string;
    fs.unlinkSync(f);
    return answer;
  }

  it('answers from the requesting group’s own chat, ignoring a chatJid from non-admins', async () => {
    await processTaskIpc(
      { type: 'search_history', requestId: 'search-t1', search: { query: 'lakers' }, chatJid: DM } as never,
      'general',
      false,
      deps,
    );
    const answer = readAnswer('general', 'search-t1');
    expect(answer).toContain('lakers tonight');
    expect(answer).not.toContain('secret');
  });

  it('lets the admin group search another registered chat', async () => {
    await processTaskIpc(
      { type: 'search_history', requestId: 'search-t2', search: { query: 'luka' }, chatJid: GEN } as never,
      'dm',
      true,
      deps,
    );
    expect(readAnswer('dm', 'search-t2')).toContain('luka is cooking');
  });

  it('rejects request ids that could escape the responses dir', async () => {
    await processTaskIpc(
      { type: 'search_history', requestId: '../../evil', search: { query: 'x' } } as never,
      'general',
      false,
      deps,
    );
    expect(fs.existsSync(path.join(dataDir, 'evil.json'))).toBe(false);
    expect(fs.existsSync(path.join(os.tmpdir(), 'evil.json'))).toBe(false);
  });
});
