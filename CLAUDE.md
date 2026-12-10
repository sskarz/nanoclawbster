# NanoClawbster

Personal Claude assistant. See [README.md](README.md) for philosophy and setup. See [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) for architecture decisions.

## Quick Context

Single Node.js process that connects to Discord, routes messages to Claude Agent SDK running in containers (Linux VMs). Each group has isolated filesystem and memory.

## Key Files

| File | Purpose |
|------|---------|
| `src/index.ts` | Orchestrator: state, message loop, agent invocation |
| `src/channels/discord.ts` | Discord connection, mentions, send/receive |
| `src/ipc.ts` | IPC watcher and task processing |
| `src/router.ts` | Message formatting and outbound routing |
| `src/config.ts` | Trigger pattern, paths, intervals |
| `src/container-runner.ts` | Spawns agent containers with mounts |
| `src/task-scheduler.ts` | Runs scheduled tasks |
| `src/webhook-server.ts` | Composio + RetellAI webhook receiver |
| `src/db.ts` | SQLite operations |
| `src/media.ts` | Voice/audio transcription, GIF link resolution, animated-image previews |
| `src/watch.ts` | Proactive check-ins ("watches"): prompt wrapping, schedule limits, rate limiting |
| `scripts/media_tools.py` | Python helper (faster-whisper + Pillow) run from the media venv |
| `container/agent-runner/src/prompt-additions.ts` | Model choice, web-researcher subagent, Discord capabilities + memory in the system prompt |
| `container/agent-runner/src/memory-store.ts` | Learned memory file (`groups/{name}/learned-memory.md`) |
| `container/agent-runner/src/image-tools.ts` | `send_image` / `render_image` helpers |
| `container/agent-runner/src/live-view.ts` | Browser live view (dashboard forwarder) + profile lock cleanup |
| `src/history-search.ts` | `search_history`: FTS5 keyword search / time windows over the message DB |
| `groups/{name}/CLAUDE.md` | Per-group memory (isolated) |
| `container/skills/agent-browser.md` | Browser automation tool (available to all agents via Bash) |

## Skills

| Skill | When to Use |
|-------|-------------|
| `/setup` | First-time installation, authentication, service configuration |
| `/customize` | Adding channels, integrations, changing behavior |
| `/debug` | Container issues, logs, troubleshooting |
| `/update` | Pull upstream NanoClawbster changes, merge with customizations, run migrations |
| `/qodo-pr-resolver` | Fetch and fix Qodo PR review issues interactively or in batch |
| `/get-qodo-rules` | Load org- and repo-level coding rules from Qodo before code tasks |
| `/self-improve` | Write features, fix bugs, create PRs for the NanoClawbster codebase |

## Development

Run commands directly—don't tell the user to run them.

```bash
npm run dev          # Run with hot reload
npm run build        # Compile TypeScript
./container/build.sh # Rebuild agent container
```

Service management:
```bash
# macOS (launchd)
launchctl load ~/Library/LaunchAgents/com.nanoclawbster.plist
launchctl unload ~/Library/LaunchAgents/com.nanoclawbster.plist
launchctl kickstart -k gui/$(id -u)/com.nanoclawbster  # restart

# Linux (systemd)
systemctl --user start nanoclawbster
systemctl --user stop nanoclawbster
systemctl --user restart nanoclawbster
```

## Discord Perception & Proactive Features

- **Model**: agents run on `claude-sonnet-5-5` (`AGENT_MODEL` in `prompt-additions.ts`).
- **Voice/audio/video**: transcribed on the host with local Whisper (`scripts/setup-media.sh` creates `/opt/nanoclaw-media`; default model `base.en`). Low-confidence transcripts are flagged. Without the venv, messages say "could not be transcribed".
- **GIFs**: Tenor/Klipy/Giphy links and animated attachments become a 4-frame PNG contact sheet the agent can Read.
- **Reactions**: stored as context-only messages (`messages.is_context_only = 1`). Context-only rows ride along in prompts but never wake the agent, count as a trigger, or answer `ask_user`.
- **Quiet search**: `WebSearch` is denied on the main thread by a PreToolUse hook and only used inside the `web-researcher` subagent (Haiku, foreground), so replies don't end with a "Sources:" list.
- **Proactive memory**: `remember` / `forget` tools write `learned-memory.md`, which is injected into the system prompt on every query.
- **Images**: `send_image` (URL, page og:image, or local file) and `render_image` (HTML/CSS/SVG screenshotted by the container's Chrome: exact text, charts, memes, cards). AI image generation was removed (the free Pollinations tier was too weak).
- **Chat history search**: `search_history` → host IPC (`type: 'search_history'`, answered in `responses/`). SQLite FTS5 (`messages_fts`, BM25, porter stemming) over `messages`, scoped to the asking group's chat (admin may name another chat). The bot's own posts are stored as `is_bot_message = 1` rows (never fed back into prompts) so they are searchable too.
- **Browser**: Chrome for Testing (`/opt/chrome-for-testing`, newer than Debian's chromium). Persistent profile per group at `groups/{name}/.browser-profile` (cache in /tmp). The `web-researcher` subagent uses agent-browser for JS-heavy pages (maxTurns 20).
- **Browser live view** (admin chat only): its interactive container publishes agent-browser's dashboard on the host's `127.0.0.1:4848` (`BROWSER_LIVE_VIEW_PORT`, 0 disables). Open it with `ssh -L 4848:127.0.0.1:4848 root@<server>` then http://localhost:4848 — watch sessions live and click/type (e.g. sign in to a site; the login persists in the profile). Only exists while that chat's container is running.
- **Watches**: the `watch` tool creates `task_type = 'watch'` tasks (isolated, ≥15 min interval, ≤8 active per chat, optional `expires_at`, ≤`WATCH_MAX_MESSAGES_PER_DAY` posts per chat). Posts from tasks/watches are recorded in chat history as context-only so the conversational session knows what it said.
- Downloaded media in `data/ipc/{group}/received/` is pruned after 14 days.

## Trigger Gating (`requiresTrigger`)

Each registered group has a `requires_trigger` flag in the DB (`registered_groups.requires_trigger`):

- `1` (true) — agent only runs when a message matches `TRIGGER_PATTERN` (e.g. `@Nano`). No container spawned, no typing indicator for other messages.
- `0` (false) — agent runs on every message (e.g. a private self-chat).
- `null` — defaults to `true` for non-main groups, `false` for the main group.

**Important:** `requiresTrigger: true` is respected even for the main group folder. This matters when the main group is a public channel (e.g. Discord `#general`) where the bot should only respond to @mentions, not every message.

To update via Node:
```js
db.prepare("UPDATE registered_groups SET requires_trigger = 1 WHERE jid LIKE 'dc:%'").run();
```

## Admin Privileges & Agent Tools

Each registered group has an `is_admin` flag in the DB (`registered_groups.is_admin`). This controls both tool visibility and IPC authorization.

**Admin-only tools** (only visible to admin agents via MCP):
- `register_group` — register new groups
- `get_stats` — usage/system statistics
- `restart_self` — restart the host service
- `pull_and_deploy` — pull from GitHub, build, optionally rebuild Docker, restart
- `delegate_task` — delegate a task to a clean-context coding agent (no conversation history)

**All-agent tools** (available to every group):
- `send_message`, `ask_user`, `schedule_task`, `list_tasks`, `pause_task`, `resume_task`, `cancel_task`
- `send_image`, `render_image`, `search_history`, `remember`, `forget`, `watch`

**How it works:**
1. **Agent-side gating** (`container/agent-runner/src/ipc-mcp-stdio.ts`): Admin tools are only registered when `NANOCLAWBSTER_IS_ADMIN=1` env var is set. Non-admin agents never see them in the tool list.
2. **Host-side enforcement** (`src/ipc.ts`): IPC handler checks `isAdminGroupFolder(sourceGroup)` against the DB. Admin-only IPC types are rejected if the source group isn't admin.

**Security:** No agent can modify the `is_admin` flag. The DB (`store/messages.db`) is not writable from any container — admin agents get the project root read-only, and the dev workspace is a git clone (store/ is gitignored). The only way to change admin is from the host machine directly:
```js
const Database = require('better-sqlite3');
const db = new Database('store/messages.db');
db.prepare('UPDATE registered_groups SET is_admin = 1 WHERE folder = ?').run('your-folder');
db.prepare('UPDATE registered_groups SET is_admin = 0 WHERE folder = ?').run('old-folder');
```

## Clearing a Stuck Session

If an agent keeps hitting an API error (e.g. safety/policy violation) on every message, the offending content is in its conversation context. Three things must be done together:

1. **Kill the running container** — the service restart does NOT kill Docker containers; they become orphans and keep the poisoned context in memory, recreating the JSONL with the same session ID even after you delete it.
2. **Delete the session JSONL** from `.claude/projects/`.
3. **Clear the DB session row** so the host doesn't try to resume the old session ID.

```bash
# 1. Kill any running container for the group
docker kill $(docker ps --filter name=nanoclawbster-main --format '{{.Names}}') 2>/dev/null || true

# 2. Delete the session JSONL (replace SESSION_ID with actual ID from DB)
SESSION_ID=$(sqlite3 store/messages.db "SELECT session_id FROM sessions WHERE group_folder = 'main';")
rm -f "data/sessions/main/.claude/projects/-workspace-group/${SESSION_ID}.jsonl"
rm -rf "data/sessions/main/.claude/projects/-workspace-group/${SESSION_ID}"

# 3. Clear the DB session
sqlite3 store/messages.db "DELETE FROM sessions WHERE group_folder = 'main';"
```

Replace `'main'` with the relevant group folder name. No service restart needed after this — the next @mention spawns a fresh container with a clean session.

## Container Build Cache

The container buildkit caches the build context aggressively. `--no-cache` alone does NOT invalidate COPY steps — the builder's volume retains stale files. To force a truly clean rebuild, prune the builder then re-run `./container/build.sh`.
