import os from 'os';
import path from 'path';

import { readEnvFile } from './env.js';

// Read config values from .env (falls back to process.env).
// Secrets are NOT read here — they stay on disk and are loaded only
// where needed (container-runner.ts) to avoid leaking to child processes.
const envConfig = readEnvFile([
  'ASSISTANT_NAME',
  'DISCORD_BOT_TOKEN',
  'WEBHOOK_PORT',
  'COMPOSIO_WEBHOOK_SECRET',
  'COMPOSIO_WEBHOOK_URL',
  'RETELL_API_KEY',
  'RETELL_WEBHOOK_GROUP',
  'FITBIT_CLIENT_ID',
  'FITBIT_CLIENT_SECRET',
  'FITBIT_REDIRECT_URI',
  'FITBIT_TOKEN_PATH',
]);

export const ASSISTANT_NAME =
  process.env.ASSISTANT_NAME || envConfig.ASSISTANT_NAME || 'Andy';
export const POLL_INTERVAL = 2000;
export const SCHEDULER_POLL_INTERVAL = 60000;

// Absolute paths needed for container mounts
const PROJECT_ROOT = process.cwd();
const HOME_DIR = process.env.HOME || os.homedir();

// Mount security: allowlist stored OUTSIDE project root, never mounted into containers
export const MOUNT_ALLOWLIST_PATH = path.join(
  HOME_DIR,
  '.config',
  'nanoclawbster',
  'mount-allowlist.json',
);
export const STORE_DIR = path.resolve(PROJECT_ROOT, 'store');
export const GROUPS_DIR = path.resolve(PROJECT_ROOT, 'groups');
export const DATA_DIR = path.resolve(PROJECT_ROOT, 'data');
/** @deprecated Used only for DB migration backfill. Use group.isAdmin instead. */
export const MAIN_GROUP_FOLDER = 'main';

export const CONTAINER_IMAGE =
  process.env.CONTAINER_IMAGE || 'nanoclawbster-agent:latest';
export const CONTAINER_TIMEOUT = parseInt(
  process.env.CONTAINER_TIMEOUT || '1800000',
  10,
);
export const CONTAINER_MAX_OUTPUT_SIZE = parseInt(
  process.env.CONTAINER_MAX_OUTPUT_SIZE || '10485760',
  10,
); // 10MB default
export const IPC_POLL_INTERVAL = 1000;
export const IDLE_TIMEOUT = parseInt(
  process.env.IDLE_TIMEOUT || '1800000',
  10,
); // 30min default — how long to keep container alive after last result
export const MAX_CONCURRENT_CONTAINERS = Math.max(
  1,
  parseInt(process.env.MAX_CONCURRENT_CONTAINERS || '5', 10) || 5,
);

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const TRIGGER_PATTERN = new RegExp(
  `^@${escapeRegex(ASSISTANT_NAME)}\\b`,
  'i',
);

// Timezone for scheduled tasks (cron expressions, etc.)
// Hardcoded to PST/PDT — users are in Los Angeles regardless of server location.
export const TIMEZONE =
  process.env.TZ || 'America/Los_Angeles';

// Discord configuration
export const DISCORD_BOT_TOKEN =
  process.env.DISCORD_BOT_TOKEN || envConfig.DISCORD_BOT_TOKEN || '';

export const WEBHOOK_PORT: number | null = (() => {
  const raw = process.env['WEBHOOK_PORT'] ?? envConfig['WEBHOOK_PORT'] ?? '';
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
})();

export const COMPOSIO_WEBHOOK_SECRET: string =
  process.env['COMPOSIO_WEBHOOK_SECRET'] ?? envConfig['COMPOSIO_WEBHOOK_SECRET'] ?? '';

export const COMPOSIO_WEBHOOK_URL: string =
  process.env['COMPOSIO_WEBHOOK_URL'] ?? envConfig['COMPOSIO_WEBHOOK_URL'] ?? '';

export const RETELL_API_KEY: string =
  process.env['RETELL_API_KEY'] ?? envConfig['RETELL_API_KEY'] ?? '';

export const RETELL_WEBHOOK_GROUP: string =
  process.env['RETELL_WEBHOOK_GROUP'] ?? envConfig['RETELL_WEBHOOK_GROUP'] ?? '';

export const MAX_SESSION_FILE_SIZE = parseInt(
  process.env.MAX_SESSION_FILE_SIZE || '10485760',
  10,
); // 10MB default

// Fitbit OAuth integration (optional)
export const FITBIT_CLIENT_ID: string =
  process.env['FITBIT_CLIENT_ID'] ?? envConfig['FITBIT_CLIENT_ID'] ?? '';

export const FITBIT_CLIENT_SECRET: string =
  process.env['FITBIT_CLIENT_SECRET'] ?? envConfig['FITBIT_CLIENT_SECRET'] ?? '';

export const FITBIT_REDIRECT_URI: string =
  process.env['FITBIT_REDIRECT_URI'] ?? envConfig['FITBIT_REDIRECT_URI'] ?? 'https://nanoclawbster.sanskar.dev/fitbit/callback';

// Token saved to the group folder which is shared between host and container.
// Host path: /root/NanoClawbster/groups/discord-dm/.fitbit-token.json
// Container path: /workspace/group/.fitbit-token.json
export const FITBIT_TOKEN_PATH: string =
  process.env['FITBIT_TOKEN_PATH'] ?? envConfig['FITBIT_TOKEN_PATH'] ?? '/root/NanoClawbster/groups/discord-dm/.fitbit-token.json';

// Media processing (voice transcription, GIF previews). Runs a Python helper
// from a dedicated venv; see scripts/media_tools.py. Missing venv = graceful
// degradation (no transcripts, GIFs passed through untouched).
const mediaEnv = readEnvFile(['MEDIA_PYTHON', 'WHISPER_MODEL', 'WHISPER_MODEL_DIR']);
export const MEDIA_PYTHON: string =
  process.env.MEDIA_PYTHON || mediaEnv.MEDIA_PYTHON || '/opt/nanoclaw-media/bin/python';
export const MEDIA_TOOLS_SCRIPT = path.resolve(PROJECT_ROOT, 'scripts', 'media_tools.py');
// English-only base model: ~3-4s per short clip on this VPS's CPU with
// near-`small` accuracy. Set WHISPER_MODEL=small (or base for multilingual).
export const WHISPER_MODEL: string =
  process.env.WHISPER_MODEL || mediaEnv.WHISPER_MODEL || 'base.en';
export const WHISPER_MODEL_DIR: string =
  process.env.WHISPER_MODEL_DIR || mediaEnv.WHISPER_MODEL_DIR || '/opt/nanoclaw-media/models';

// Downloaded attachments / GIF previews older than this are deleted.
export const RECEIVED_MEDIA_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

// Proactive "watch" check-ins: guardrails so the bot can't spam a channel.
export const WATCH_MIN_INTERVAL_MS = 15 * 60 * 1000;
export const WATCH_MAX_ACTIVE_PER_GROUP = 8;
export const WATCH_MAX_MESSAGES_PER_DAY = parseInt(
  process.env.WATCH_MAX_MESSAGES_PER_DAY || '8',
  10,
);

// Live browser view for the admin chat's agent container: published on the
// host's loopback only (open it through an SSH tunnel). 0 disables.
export const BROWSER_LIVE_VIEW_PORT = parseInt(process.env.BROWSER_LIVE_VIEW_PORT || '4848', 10) || 0;
