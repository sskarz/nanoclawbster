import fs from 'fs';
import path from 'path';

import { CronExpressionParser } from 'cron-parser';

import {
  DATA_DIR,
  IPC_POLL_INTERVAL,
  TIMEZONE,
} from './config.js';
import { AvailableGroup } from './container-runner.js';
import { createTask, deleteTask, getAllTasks, getTaskById, isAdminGroupFolder, updateTask } from './db.js';
import { isValidGroupFolder, resolveGroupFolderPath } from './group-folder.js';
import { formatOutbound } from './router.js';
import { logger } from './logger.js';
import { RegisteredGroup } from './types.js';
import { parseLocalTimestamp } from './time.js';
import { WATCH_MAX_ACTIVE_PER_GROUP } from './config.js';
import { ProactiveRateLimiter, validateWatchSchedule } from './watch.js';
import { HistorySearchParams, runHistorySearch } from './history-search.js';

const watchRateLimiter = new ProactiveRateLimiter();

/** Find the JID for a source group folder from the registered groups map. */
function findJidForFolder(
  registeredGroups: Record<string, RegisteredGroup>,
  folder: string,
): string | undefined {
  return Object.entries(registeredGroups).find(([, g]) => g.folder === folder)?.[0];
}

/** Write a restarting.flag so the next startup sends a "Back online!" notification. */
function writeRestartFlag(groupFolder: string): void {
  try {
    const flagPath = path.join(resolveGroupFolderPath(groupFolder), 'restarting.flag');
    fs.writeFileSync(flagPath, JSON.stringify({ timestamp: new Date().toISOString() }));
  } catch (err) {
    logger.warn({ groupFolder, err }, 'Failed to write restart flag');
  }
}

export { parseLocalTimestamp } from './time.js';

export interface IpcDeps {
  sendMessage: (jid: string, text: string, files?: string[]) => Promise<void>;
  registeredGroups: () => Record<string, RegisteredGroup>;
  registerGroup: (jid: string, group: RegisteredGroup) => void;
  getAvailableGroups: () => AvailableGroup[];
  writeGroupsSnapshot: (
    groupFolder: string,
    isAdmin: boolean,
    availableGroups: AvailableGroup[],
    registeredJids: Set<string>,
  ) => void;
  /**
   * Record a message the bot posted from a scheduled task / watch into the
   * chat history (as context-only), so the conversational session knows what
   * it proactively said when people reply to it.
   */
  recordProactivePost?: (chatJid: string, text: string, origin: 'task' | 'watch') => void;
}

let ipcWatcherRunning = false;

/** Tracks pending ask_user questions waiting for a reply from the user. */
interface PendingQuestion {
  requestId: string;
  chatJid: string;
  groupFolder: string;
}

/** Map from chatJid → pending question (at most one per chat at a time). */
const pendingQuestions = new Map<string, PendingQuestion>();

/**
 * If a pending question exists for this chatJid, write the user's reply as
 * a response file so the container's ask_user tool can unblock.
 * Returns true if the reply was consumed by a pending question.
 */
/** Write a JSON response a container is polling for (responses/<id>.json). */
export function writeIpcResponse(groupFolder: string, requestId: string, payload: object): void {
  const responsesDir = path.join(DATA_DIR, 'ipc', groupFolder, 'responses');
  const responseFile = path.join(responsesDir, `${requestId}.json`);
  fs.mkdirSync(responsesDir, { recursive: true });
  const tempPath = `${responseFile}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify({ ...payload, timestamp: new Date().toISOString() }));
  fs.renameSync(tempPath, responseFile);
  // chown so the container's node user (1000) can read and delete it
  if (process.getuid?.() === 0) {
    try { fs.chownSync(responseFile, 1000, 1000); } catch { /* best-effort */ }
  }
}

export function tryAnswerPendingQuestion(chatJid: string, answer: string): boolean {
  const pending = pendingQuestions.get(chatJid);
  if (!pending) return false;

  pendingQuestions.delete(chatJid);

  const responsesDir = path.join(DATA_DIR, 'ipc', pending.groupFolder, 'responses');
  const responseFile = path.join(responsesDir, `${pending.requestId}.json`);
  try {
    fs.mkdirSync(responsesDir, { recursive: true });
    const tempPath = `${responseFile}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify({ answer, timestamp: new Date().toISOString() }));
    fs.renameSync(tempPath, responseFile);
    // chown so container node user (1000) can read it
    if (process.getuid?.() === 0) {
      try { fs.chownSync(responseFile, 1000, 1000); } catch { /* best-effort */ }
    }
    logger.info({ chatJid, requestId: pending.requestId }, 'ask_user reply written');
    return true;
  } catch (err) {
    logger.error({ err, chatJid, requestId: pending.requestId }, 'Failed to write ask_user response');
    return false;
  }
}

export function startIpcWatcher(deps: IpcDeps): void {
  if (ipcWatcherRunning) {
    logger.debug('IPC watcher already running, skipping duplicate start');
    return;
  }
  ipcWatcherRunning = true;

  const ipcBaseDir = path.join(DATA_DIR, 'ipc');
  fs.mkdirSync(ipcBaseDir, { recursive: true });

  const processIpcFiles = async () => {
    // Scan all group IPC directories (identity determined by directory)
    let groupFolders: string[];
    try {
      groupFolders = fs.readdirSync(ipcBaseDir).filter((f) => {
        const stat = fs.statSync(path.join(ipcBaseDir, f));
        return stat.isDirectory() && f !== 'errors';
      });
    } catch (err) {
      logger.error({ err }, 'Error reading IPC base directory');
      setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
      return;
    }

    const registeredGroups = deps.registeredGroups();

    for (const sourceGroup of groupFolders) {
      const isAdmin = isAdminGroupFolder(sourceGroup);
      const messagesDir = path.join(ipcBaseDir, sourceGroup, 'messages');
      const tasksDir = path.join(ipcBaseDir, sourceGroup, 'tasks');

      // Process messages from this group's IPC directory
      try {
        if (fs.existsSync(messagesDir)) {
          const messageFiles = fs
            .readdirSync(messagesDir)
            .filter((f) => f.endsWith('.json'));
          for (const file of messageFiles) {
            const filePath = path.join(messagesDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              await processMessageIpc(data, sourceGroup, isAdmin, ipcBaseDir, deps);
              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC message',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error(
          { err, sourceGroup },
          'Error reading IPC messages directory',
        );
      }

      // Process tasks from this group's IPC directory
      try {
        if (fs.existsSync(tasksDir)) {
          const taskFiles = fs
            .readdirSync(tasksDir)
            .filter((f) => f.endsWith('.json'));
          for (const file of taskFiles) {
            const filePath = path.join(tasksDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              // Delete task file before processing — restart/rebuild handlers
              // call process.exit() and would never reach a post-process unlink.
              fs.unlinkSync(filePath);
              // Pass source group identity to processTaskIpc for authorization
              await processTaskIpc(data, sourceGroup, isAdmin, deps);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC task',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error({ err, sourceGroup }, 'Error reading IPC tasks directory');
      }
    }

    setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
  };

  processIpcFiles();
  logger.info('IPC watcher started (per-group namespaces)');
}

/**
 * Handle one outbound message/question written by a container. Exported for
 * tests; the IPC watcher calls it for each file in a group's messages/ dir.
 */
export async function processMessageIpc(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any,
  sourceGroup: string,
  isAdmin: boolean,
  ipcBaseDir: string,
  deps: IpcDeps,
): Promise<void> {
  const registeredGroups = deps.registeredGroups();
  const hasFiles = Array.isArray(data.files) && data.files.length > 0;
  if (
    (data.type === 'message' || data.type === 'question') &&
    data.chatJid &&
    (data.text || hasFiles) // image-only posts (send_image without caption) have empty text
  ) {
    // Authorization: verify this group can send to this chatJid
    const targetGroup = registeredGroups[data.chatJid];
    if (
      isAdmin ||
      (targetGroup && targetGroup.folder === sourceGroup)
    ) {
      // Resolve file attachment paths (security: no path traversal)
      const attachmentsDir = path.join(ipcBaseDir, sourceGroup, 'attachments');
      const resolvedFiles = (Array.isArray(data.files) ? data.files : [])
        .filter((f: unknown) => typeof f === 'string' && path.basename(f as string) === f)
        .map((f: string) => path.join(attachmentsDir, f))
        .filter((p: string) => fs.existsSync(p));

      const text = formatOutbound(typeof data.text === 'string' ? data.text : '');
      const origin = data.origin === 'watch' || data.origin === 'task' ? data.origin : 'chat';
      if (!text && !resolvedFiles.length) {
        // Nothing left after stripping <internal> tags — drop it.
        // (Must still fall through to the unlink below.)
      } else if (origin === 'watch' && !watchRateLimiter.tryConsume(data.chatJid)) {
        logger.warn(
          { chatJid: data.chatJid, sourceGroup },
          'Proactive watch message dropped: daily limit reached',
        );
      } else {
        await deps.sendMessage(data.chatJid, text, resolvedFiles.length ? resolvedFiles : undefined);
        if (origin !== 'chat' && deps.recordProactivePost) {
          deps.recordProactivePost(
            data.chatJid,
            text || `[sent ${resolvedFiles.length} file(s)]`,
            origin,
          );
        }
        logger.info(
          { chatJid: data.chatJid, sourceGroup, attachments: resolvedFiles.length, msgType: data.type },
          'IPC message sent',
        );

        // If this is a question, register it as pending so the next user
        // reply in this chat gets routed back to the container.
        if (data.type === 'question' && data.requestId) {
          pendingQuestions.set(data.chatJid, {
            requestId: data.requestId,
            chatJid: data.chatJid,
            groupFolder: sourceGroup,
          });
          logger.info(
            { chatJid: data.chatJid, requestId: data.requestId },
            'Pending question registered',
          );
        }
      }
      // Clean up attachment files after send
      for (const p of resolvedFiles) {
        try { fs.unlinkSync(p); } catch { /* best-effort */ }
      }
    } else {
      logger.warn(
        { chatJid: data.chatJid, sourceGroup },
        'Unauthorized IPC message attempt blocked',
      );
    }
  }
}

export async function processTaskIpc(
  data: {
    type: string;
    taskId?: string;
    prompt?: string;
    schedule_type?: string;
    schedule_value?: string;
    context_mode?: string;
    groupFolder?: string;
    chatJid?: string;
    targetJid?: string;
    // For pull_and_deploy
    branch?: string;
    // For register_group
    jid?: string;
    name?: string;
    folder?: string;
    trigger?: string;
    requiresTrigger?: boolean;
    containerConfig?: RegisteredGroup['containerConfig'];
    // For delegate_task
    task?: string;
    skill?: string;
    // For webhook_event
    triggerName?: string;
    webhookPayload?: unknown;
    // For schedule_task with task_type 'watch'
    task_type?: string;
    expires_at?: string;
    // For search_history
    requestId?: string;
    search?: HistorySearchParams;
  },
  sourceGroup: string, // Verified identity from IPC directory
  isAdmin: boolean, // Verified from directory path
  deps: IpcDeps,
): Promise<void> {
  const registeredGroups = deps.registeredGroups();

  switch (data.type) {
    case 'schedule_task':
      if (
        data.prompt &&
        data.schedule_type &&
        data.schedule_value &&
        data.targetJid
      ) {
        // Resolve the target group from JID
        const targetJid = data.targetJid as string;
        const targetGroupEntry = registeredGroups[targetJid];

        if (!targetGroupEntry) {
          logger.warn(
            { targetJid },
            'Cannot schedule task: target group not registered',
          );
          break;
        }

        const targetFolder = targetGroupEntry.folder;

        // Authorization: non-main groups can only schedule for themselves
        if (!isAdmin && targetFolder !== sourceGroup) {
          logger.warn(
            { sourceGroup, targetFolder },
            'Unauthorized schedule_task attempt blocked',
          );
          break;
        }

        const scheduleType = data.schedule_type as 'cron' | 'interval' | 'once';
        const isWatch = data.task_type === 'watch';

        if (isWatch) {
          const scheduleError = validateWatchSchedule(scheduleType, data.schedule_value);
          if (scheduleError) {
            logger.warn({ sourceGroup, scheduleError }, 'Rejected watch: bad schedule');
            break;
          }
          const activeWatches = getAllTasks().filter(
            (t) => t.group_folder === targetFolder && t.task_type === 'watch' && t.status === 'active',
          ).length;
          if (activeWatches >= WATCH_MAX_ACTIVE_PER_GROUP) {
            logger.warn({ sourceGroup, activeWatches }, 'Rejected watch: too many active watches');
            break;
          }
        }

        let expiresAt: string | null = null;
        if (data.expires_at) {
          expiresAt = parseLocalTimestamp(data.expires_at);
          if (!expiresAt) {
            logger.warn({ expiresAt: data.expires_at }, 'Invalid expires_at, ignoring');
          }
        }

        let nextRun: string | null = null;
        if (scheduleType === 'cron') {
          try {
            const interval = CronExpressionParser.parse(data.schedule_value, {
              tz: TIMEZONE,
            });
            nextRun = interval.next().toISOString();
          } catch {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid cron expression',
            );
            break;
          }
        } else if (scheduleType === 'interval') {
          const ms = parseInt(data.schedule_value, 10);
          if (isNaN(ms) || ms <= 0) {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid interval',
            );
            break;
          }
          nextRun = new Date(Date.now() + ms).toISOString();
        } else if (scheduleType === 'once') {
          nextRun = parseLocalTimestamp(data.schedule_value);
          if (!nextRun) {
            logger.warn(
              { scheduleValue: data.schedule_value, timezone: TIMEZONE },
              'Invalid timestamp',
            );
            break;
          }
        }

        const taskId = `${isWatch ? 'watch' : 'task'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        // Watches always run isolated: continuity comes from their notes file,
        // and they shouldn't bloat the chat session with background checks.
        const contextMode = isWatch
          ? 'isolated'
          : data.context_mode === 'group' || data.context_mode === 'isolated'
            ? data.context_mode
            : 'isolated';
        createTask({
          id: taskId,
          group_folder: targetFolder,
          chat_jid: targetJid,
          prompt: data.prompt,
          schedule_type: scheduleType,
          schedule_value: data.schedule_value,
          context_mode: contextMode,
          task_type: isWatch ? 'watch' : 'standard',
          next_run: nextRun,
          status: 'active',
          created_at: new Date().toISOString(),
          expires_at: expiresAt,
        });
        logger.info(
          { taskId, sourceGroup, targetFolder, contextMode, isWatch },
          'Task created via IPC',
        );
      }
      break;

    case 'pause_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isAdmin || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'paused' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task paused via IPC',
          );
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task pause attempt',
          );
        }
      }
      break;

    case 'resume_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isAdmin || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'active' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task resumed via IPC',
          );
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task resume attempt',
          );
        }
      }
      break;

    case 'cancel_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);
        if (task && (isAdmin || task.group_folder === sourceGroup)) {
          deleteTask(data.taskId);
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task cancelled via IPC',
          );
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task cancel attempt',
          );
        }
      }
      break;

    case 'refresh_groups':
      // Only main group can request a refresh
      if (isAdmin) {
        logger.info(
          { sourceGroup },
          'Group metadata refresh requested via IPC',
        );
        // Write updated snapshot immediately
        const availableGroups = deps.getAvailableGroups();
        deps.writeGroupsSnapshot(
          sourceGroup,
          true,
          availableGroups,
          new Set(Object.keys(registeredGroups)),
        );
      } else {
        logger.warn(
          { sourceGroup },
          'Unauthorized refresh_groups attempt blocked',
        );
      }
      break;

    case 'register_group':
      // Only main group can register new groups
      if (!isAdmin) {
        logger.warn(
          { sourceGroup },
          'Unauthorized register_group attempt blocked',
        );
        break;
      }
      if (data.jid && data.name && data.folder && data.trigger) {
        if (!isValidGroupFolder(data.folder)) {
          logger.warn(
            { sourceGroup, folder: data.folder },
            'Invalid register_group request - unsafe folder name',
          );
          break;
        }
        deps.registerGroup(data.jid, {
          name: data.name,
          folder: data.folder,
          trigger: data.trigger,
          added_at: new Date().toISOString(),
          containerConfig: data.containerConfig,
          requiresTrigger: data.requiresTrigger,
        });
      } else {
        logger.warn(
          { data },
          'Invalid register_group request - missing required fields',
        );
      }
      break;

    case 'restart': {
      logger.info({ sourceGroup }, 'Restart requested via IPC — rebuilding and exiting for service manager restart');

      // Send "restarting" notification and write flag BEFORE execSync blocks the event loop
      const restartJid = findJidForFolder(registeredGroups, sourceGroup);
      if (restartJid) {
        try { await deps.sendMessage(restartJid, '\uD83D\uDD04 Restarting — back shortly!'); } catch { /* best-effort */ }
      }
      writeRestartFlag(sourceGroup);

      // Recompile TypeScript so the restarted process picks up any source changes
      // (e.g. from a merged PR), then exit for systemd Restart=always.
      const { execSync } = await import('child_process');
      try {
        execSync('npm run build', { cwd: path.resolve(import.meta.dirname, '..'), stdio: 'pipe', timeout: 30_000 });
        logger.info('Build completed successfully before restart');
      } catch (buildErr) {
        logger.error({ err: buildErr }, 'Build failed before restart — restarting with existing compiled code');
      }
      // Exit immediately so buffered agent output doesn't get processed and sent
      process.exit(0);
      break;
    }


    case 'pull_and_deploy': {
      if (!isAdmin) {
        logger.warn({ sourceGroup }, 'Unauthorized pull_and_deploy attempt');
        break;
      }

      const rawBranch = data.branch || 'main';
      // Sanitize branch name to prevent command injection (allow only safe git ref chars)
      const branch = rawBranch.replace(/[^a-zA-Z0-9._\-/]/g, '');
      if (!branch) {
        logger.error({ rawBranch }, 'Invalid branch name — aborting deploy');
        break;
      }
      logger.info({ sourceGroup, branch }, 'Pull and deploy requested via IPC');

      // Send "deploying" notification and write flag BEFORE execSync blocks the event loop.
      // This ensures the user gets notified even if the agent didn't call send_message.
      const deployJid = findJidForFolder(registeredGroups, sourceGroup);
      if (deployJid) {
        try { await deps.sendMessage(deployJid, '\uD83D\uDE80 Deploying — back shortly!'); } catch { /* best-effort */ }
      }
      writeRestartFlag(sourceGroup);

      const { execSync: execSyncDeploy } = await import('child_process');
      const projectRoot = path.resolve(import.meta.dirname, '..');

      // 1. Save current HEAD for rollback
      let previousHead: string;
      try {
        previousHead = execSyncDeploy('git rev-parse HEAD', { cwd: projectRoot, encoding: 'utf-8' }).trim();
        if (!/^[0-9a-f]{40}$/.test(previousHead)) {
          throw new Error(`Unexpected HEAD format: ${previousHead}`);
        }
      } catch (err) {
        logger.error({ err }, 'Failed to get current HEAD — aborting deploy');
        break;
      }

      // 2. Fetch and reset to remote branch
      try {
        execSyncDeploy(`git fetch origin ${branch}`, { cwd: projectRoot, stdio: 'pipe', timeout: 60_000 });
        execSyncDeploy(`git reset --hard origin/${branch}`, { cwd: projectRoot, stdio: 'pipe', timeout: 30_000 });
        logger.info({ branch }, 'Git pull completed');
      } catch (err) {
        logger.error({ err }, 'Git fetch/reset failed — aborting deploy');
        break;
      }

      // 3. Check if package.json changed
      try {
        const diff = execSyncDeploy(`git diff ${previousHead} HEAD --name-only`, { cwd: projectRoot, encoding: 'utf-8' });
        if (diff.includes('package.json') || diff.includes('package-lock.json')) {
          logger.info('package.json changed — running npm install');
          execSyncDeploy('npm install', { cwd: projectRoot, stdio: 'pipe', timeout: 120_000 });
        }
      } catch (err) {
        logger.warn({ err }, 'npm install check/run failed — continuing with build');
      }

      // 4. Build TypeScript
      let buildFailed = false;
      try {
        execSyncDeploy('npm run build', { cwd: projectRoot, stdio: 'pipe', timeout: 60_000 });
        logger.info('TypeScript build succeeded');
      } catch (buildErr) {
        buildFailed = true;
        logger.error({ err: buildErr }, 'TypeScript build failed — rolling back');

        // Rollback: restore previous commit
        try {
          execSyncDeploy(`git reset --hard ${previousHead}`, { cwd: projectRoot, stdio: 'pipe', timeout: 30_000 });
          // Restore old dependencies if needed
          try {
            execSyncDeploy('npm install', { cwd: projectRoot, stdio: 'pipe', timeout: 120_000 });
          } catch { /* best-effort */ }
          // Rebuild with old code
          execSyncDeploy('npm run build', { cwd: projectRoot, stdio: 'pipe', timeout: 60_000 });
          logger.info({ previousHead }, 'Rollback completed successfully');
        } catch (rollbackErr) {
          logger.error({ err: rollbackErr }, 'Rollback build also failed — restarting with whatever is compiled');
        }
      }

      // 5. Rebuild Docker image if container/ files changed (only if build succeeded)
      if (!buildFailed) {
        try {
          const diff = execSyncDeploy(`git diff ${previousHead} HEAD --name-only`, { cwd: projectRoot, encoding: 'utf-8' });
          if (diff.split('\n').some(f => f.startsWith('container/'))) {
            logger.info('container/ files changed — rebuilding Docker image');
            const deployContainerDir = path.join(projectRoot, 'container');
            execSyncDeploy('docker build -t nanoclawbster-agent:latest .', {
              cwd: deployContainerDir,
              stdio: 'pipe',
              timeout: 10 * 60 * 1000,
            });
            logger.info('Docker image rebuild completed');
            try {
              execSyncDeploy('docker image prune -f', { stdio: 'pipe', timeout: 30_000 });
            } catch { /* non-fatal */ }
          }
        } catch (err) {
          logger.warn({ err }, 'Docker rebuild check/run failed — continuing with restart');
        }
      }

      // 6. Sync all per-group dev workspaces to match the deployed branch
      const devBaseDir = path.join(DATA_DIR, 'dev');
      if (fs.existsSync(devBaseDir)) {
        const devGroups = fs.readdirSync(devBaseDir).filter(f => {
          try { return fs.statSync(path.join(devBaseDir, f)).isDirectory(); } catch { return false; }
        });
        for (const devGroup of devGroups) {
          const devDir = path.join(devBaseDir, devGroup);
          try {
            execSyncDeploy(`git fetch origin ${branch}`, { cwd: devDir, stdio: 'pipe', timeout: 60_000 });
            execSyncDeploy(`git reset --hard origin/${branch}`, { cwd: devDir, stdio: 'pipe', timeout: 30_000 });
            logger.info({ devGroup }, 'Dev workspace synced');
          } catch (err) {
            logger.warn({ err, devGroup }, 'Dev workspace sync failed — non-fatal');
          }
        }
      }

      // 7. Exit for systemd restart
      logger.info({ buildFailed }, 'Pull and deploy complete — restarting');
      process.exit(0);
      break;
    }

    case 'delegate_task': {
      if (!isAdmin) {
        logger.warn({ sourceGroup }, 'Unauthorized delegate_task attempt blocked');
        break;
      }

      if (!data.task || !data.chatJid) {
        logger.warn({ data }, 'Invalid delegate_task — missing task or chatJid');
        break;
      }

      const delegateGroup = registeredGroups[data.chatJid];
      if (!delegateGroup) {
        logger.warn({ chatJid: data.chatJid }, 'Cannot delegate: group not registered');
        break;
      }

      // Authorization: non-admin can only delegate to own group
      if (!isAdmin && delegateGroup.folder !== sourceGroup) {
        logger.warn(
          { sourceGroup, targetFolder: delegateGroup.folder },
          'Unauthorized delegate_task blocked',
        );
        break;
      }

      // Build prompt: skill content (if any) + task description
      let delegatePrompt = '';
      if (data.skill) {
        const skillPath = path.join(
          path.resolve(import.meta.dirname, '..'),
          'container',
          'skills',
          data.skill,
          'SKILL.md',
        );
        try {
          if (fs.existsSync(skillPath)) {
            delegatePrompt += fs.readFileSync(skillPath, 'utf-8') + '\n\n---\n\n';
          } else {
            logger.warn({ skill: data.skill }, 'Skill not found for delegate_task');
          }
        } catch (err) {
          logger.warn({ skill: data.skill, err }, 'Failed to read skill file');
        }
      }
      delegatePrompt += data.task;

      // Create immediate one-shot task with isolated context
      const delegateTaskId = `delegate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      createTask({
        id: delegateTaskId,
        group_folder: delegateGroup.folder,
        chat_jid: data.chatJid,
        prompt: delegatePrompt,
        schedule_type: 'once',
        schedule_value: new Date().toISOString(),
        context_mode: 'isolated',
        next_run: new Date().toISOString(),
        status: 'active',
        created_at: new Date().toISOString(),
      });
      logger.info(
        { taskId: delegateTaskId, sourceGroup, skill: data.skill || 'none' },
        'Delegated task created',
      );
      break;
    }


    case 'search_history': {
      // Request/response: the container waits for responses/<requestId>.json.
      if (!data.requestId || !/^[A-Za-z0-9_-]{1,80}$/.test(data.requestId)) {
        logger.warn({ sourceGroup }, 'search_history without a valid requestId');
        break;
      }
      const ownJid = Object.entries(registeredGroups).find(([, g]) => g.folder === sourceGroup)?.[0];
      // Scope: a group searches its own chat. The admin group may name another
      // registered chat via chatJid.
      const targetJid =
        isAdmin && data.chatJid && registeredGroups[data.chatJid] ? data.chatJid : ownJid;
      let answer: string;
      if (!targetJid) {
        answer = 'This group has no registered chat to search.';
      } else {
        try {
          answer = runHistorySearch(targetJid, data.search ?? {});
        } catch (err) {
          logger.error({ err, sourceGroup }, 'search_history failed');
          answer = `Search failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      writeIpcResponse(sourceGroup, data.requestId, { answer });
      logger.info({ sourceGroup, targetJid, query: data.search?.query }, 'search_history answered');
      break;
    }

    default:
      logger.warn({ type: data.type }, 'Unknown IPC task type');
  }
}
