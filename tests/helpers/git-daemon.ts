/**
 * @fileoverview A `git daemon` bound to loopback, so tests can clone over a real
 * network transport (`git://`) without leaving the machine.
 * @module tests/helpers/git-daemon
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { isolatedGitEnv, runGitSync } from './git-test-repo.js';

/** A running loopback daemon. */
export interface GitDaemon {
  /** Stops the daemon and waits for it to exit. */
  stop: () => Promise<void>;
  /** `git://127.0.0.1:<port>`; append `/<repository directory>`. */
  url: string;
}

async function freePort(): Promise<number> {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** Resolves once `port` accepts a connection; rejects if the daemon exits first. */
async function untilListening(daemon: ChildProcess, port: number): Promise<void> {
  while (daemon.exitCode === null) {
    const socket = net.connect(port, '127.0.0.1');
    const connected = await once(socket, 'connect').then(
      () => true,
      () => false,
    );
    socket.destroy();
    if (connected) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`git daemon exited with code ${daemon.exitCode} before it listened.`);
}

/** Serves every repository under `baseDir`, read-only, on a free loopback port. */
export async function startGitDaemon(baseDir: string): Promise<GitDaemon> {
  const port = await freePort();
  // Run directly: through the `git` wrapper, the child's PID would not be the daemon's.
  const daemon = spawn(
    path.join(runGitSync(baseDir, ['--exec-path']).trim(), 'git-daemon'),
    [
      '--listen=127.0.0.1',
      `--port=${port}`,
      `--base-path=${baseDir}`,
      '--export-all',
      '--reuseaddr',
    ],
    { env: isolatedGitEnv(), stdio: 'ignore' },
  );
  const exited = once(daemon, 'exit');
  await untilListening(daemon, port);
  return {
    url: `git://127.0.0.1:${port}`,
    async stop() {
      daemon.kill();
      await exited;
    },
  };
}
