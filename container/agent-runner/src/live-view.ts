/**
 * Browser live view and persistent-profile housekeeping.
 *
 * - The persistent Chrome profile lives in the group folder
 *   (AGENT_BROWSER_PROFILE). Chrome leaves Singleton* lock files behind when a
 *   container is killed; the next container (different hostname) would then
 *   refuse to open the profile, so they are removed at startup.
 * - Live view: agent-browser's dashboard shows every browser session live and
 *   accepts clicks/typing (so the owner can sign in to a site for the bot).
 *   It only listens on the container's loopback, so a tiny TCP forwarder
 *   exposes it on LIVE_VIEW_CONTAINER_PORT; the host publishes that on its own
 *   127.0.0.1 only (reach it through an SSH tunnel).
 */
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';

export const DASHBOARD_PORT = 4848;
export const LIVE_VIEW_CONTAINER_PORT = 4849;
const LOCK_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];

/** Remove stale Chrome singleton locks from a profile dir. Returns names removed. */
export function clearStaleProfileLocks(profileDir: string | undefined): string[] {
  if (!profileDir) return [];
  const removed: string[] = [];
  for (const name of LOCK_FILES) {
    const p = path.join(profileDir, name);
    try {
      fs.lstatSync(p); // symlinks too (SingletonLock is a dangling symlink)
      fs.rmSync(p, { force: true });
      removed.push(name);
    } catch {
      /* not there */
    }
  }
  return removed;
}

/** Forward TCP connections from listenPort (all interfaces) to 127.0.0.1:targetPort. */
export function startForwarder(listenPort: number, targetPort: number, host = '0.0.0.0'): net.Server {
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    client.pipe(upstream).pipe(client);
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', close);
    upstream.on('error', close);
  });
  server.on('error', () => {
    /* port busy etc. — live view is best-effort */
  });
  server.listen(listenPort, host);
  server.unref();
  return server;
}

/** Start the agent-browser dashboard (detached) and expose it for the host. */
export function startLiveView(log: (m: string) => void): void {
  try {
    const child = spawn('agent-browser', ['dashboard', 'start', '--port', String(DASHBOARD_PORT)], {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', (err) => log(`Live view: dashboard failed to start: ${err.message}`));
    child.unref();
    startForwarder(LIVE_VIEW_CONTAINER_PORT, DASHBOARD_PORT);
    log(`Live view: dashboard on :${DASHBOARD_PORT}, forwarded on :${LIVE_VIEW_CONTAINER_PORT}`);
  } catch (err) {
    log(`Live view unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
}
