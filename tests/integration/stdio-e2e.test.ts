/**
 * @fileoverview Built-server stdio JSON-RPC 2.0 end-to-end integration tests
 * exercising all 30 tools, resources, prompts, skills, `GIT_READ_ONLY=true`,
 * `GIT_CLAMP_LIMITS`, and `GIT_ELICIT_CONFIRMATION=true` (2026-07-28 multi-round-trip envelope and
 * single-use replay rejection) against real temporary git repositories.
 * @module tests/integration/stdio-e2e.test
 */

import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTempDir, createTempGitRepo } from '../helpers/git-test-repo.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_ENTRY = path.join(REPO_ROOT, 'dist/index.js');

const EXPECTED_READ_ONLY_TOOLS = [
  'git_set_working_dir',
  'git_status',
  'git_diff',
  'git_log',
  'git_show',
  'git_blame',
  'git_reflog',
  'git_list_refs',
  'git_changelog_analyze',
];

const PROTOCOL_2026 = '2026-07-28';
const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';

interface JsonRpcErrorObject {
  code: number;
  data?: unknown;
  message: string;
}

interface JsonRpcResponse {
  error?: JsonRpcErrorObject;
  id?: number | string | null;
  jsonrpc: '2.0';
  method?: string;
  params?: unknown;
  result?: unknown;
}

interface PendingRequest {
  reject: (err: Error) => void;
  resolve: (response: JsonRpcResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ToolCallWireResult {
  content?: Array<{ text?: string; type: string }>;
  inputRequests?: Record<string, { method?: string; params?: Record<string, unknown> }>;
  isError?: boolean;
  requestState?: string;
  resultType?: string;
  structuredContent?: Record<string, unknown>;
}

/**
 * Reusable newline-delimited JSON-RPC 2.0 client over stdio for testing the
 * real built server (`node dist/index.js`) without importing SDK internals.
 */
class StdioMcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly decoder = new TextDecoder('utf-8');
  private readonly pending = new Map<number, PendingRequest>();
  private readonly stderrChunks: string[] = [];
  private buffer = '';
  private closed = false;
  private nextId = 1;

  constructor(options: { cwd: string; env?: Record<string, string | undefined> }) {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_SIGN_COMMITS: 'false',
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      MCP_TRANSPORT_TYPE: 'stdio',
      MCP_LOG_LEVEL: 'error',
      LC_ALL: 'C',
      ...options.env,
    };

    // Strip any ambient git-mcp-server feature flags unless explicitly requested.
    for (const key of [
      'GIT_BASE_DIR',
      'GIT_READ_ONLY',
      'GIT_ELICIT_CONFIRMATION',
      'GIT_WRAPUP_INSTRUCTIONS_PATH',
      'GIT_PROTECTED_BRANCHES',
      'GIT_CLAMP_LIMITS',
      'MCP_SESSION_MODE',
    ]) {
      if (options.env === undefined || !(key in options.env)) {
        delete childEnv[key];
      }
    }

    this.child = spawn(process.execPath, [DIST_ENTRY], {
      cwd: options.cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer += this.decoder.decode(chunk, { stream: true });
      this.drainLines();
    });

    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrChunks.push(chunk.toString('utf8'));
    });

    this.child.on('exit', (code, signal) => {
      const remaining = this.decoder.decode();
      if (remaining.length > 0) {
        this.buffer += remaining;
        this.drainLines();
      }
      if (this.pending.size > 0) {
        const stderrText = this.getStderr();
        const err = new Error(
          `MCP server exited unexpectedly (code=${String(code)}, signal=${String(signal)}). Stderr:\n${stderrText}`,
        );
        for (const [id, req] of this.pending.entries()) {
          clearTimeout(req.timer);
          req.reject(err);
          this.pending.delete(id);
        }
      }
    });
  }

  getStderr(): string {
    return this.stderrChunks.join('');
  }

  private drainLines(): void {
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIndex + 1);
      newlineIndex = this.buffer.indexOf('\n');

      if (rawLine.trim().length === 0) continue;

      let parsed: JsonRpcResponse;
      try {
        parsed = JSON.parse(rawLine) as JsonRpcResponse;
      } catch {
        continue;
      }

      // Ignore server-initiated notifications (e.g. notifications/message) with no id.
      if (typeof parsed.id !== 'number') continue;

      const waiter = this.pending.get(parsed.id);
      if (waiter !== undefined) {
        this.pending.delete(parsed.id);
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      }
    }
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<JsonRpcResponse> {
    if (this.closed) {
      return Promise.reject(new Error('StdioMcpClient is already closed.'));
    }

    const id = this.nextId;
    this.nextId += 1;

    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };

    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `Timed out waiting ${timeoutMs}ms for response to ${method} (id=${id}). Stderr:\n${this.getStderr()}`,
          ),
        );
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async initialize(
    protocolVersion = '2025-11-25',
    capabilities: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const res = await this.request('initialize', {
      protocolVersion,
      capabilities,
      clientInfo: { name: 'git-mcp-stdio-e2e', version: '1.0.0' },
    });
    expect(res.error, `initialize failed: ${JSON.stringify(res.error)}`).toBeUndefined();
    this.notify('notifications/initialized', {});
    return res.result as Record<string, unknown>;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(new Error('Client closed while request was in flight.'));
      this.pending.delete(id);
    }

    const exitPromise = new Promise<void>((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        resolve();
        return;
      }
      this.child.once('exit', () => resolve());
    });

    try {
      this.child.stdin.end();
    } catch {
      // Ignore already-closed stdin pipes.
    }

    const exitedCleanly = await Promise.race([
      exitPromise.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);

    if (!exitedCleanly && this.child.pid !== undefined) {
      try {
        process.kill(this.child.pid, 'SIGTERM');
      } catch {
        // Process already gone.
      }
      const exitedAfterTerm = await Promise.race([
        exitPromise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
      ]);
      if (!exitedAfterTerm && this.child.pid !== undefined) {
        try {
          process.kill(this.child.pid, 'SIGKILL');
        } catch {
          // Process already gone.
        }
        await exitPromise;
      }
    }
  }
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

describe('git-mcp-server built stdio end-to-end tests', () => {
  let packageVersion = '';
  let scratchCwd: { cleanup: () => Promise<void>; dir: string };

  beforeAll(async () => {
    const pkgRaw = await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { version: string };
    packageVersion = pkg.version;

    // Neutral empty scratch directory with no `.env` or git repo.
    scratchCwd = await createTempDir('git-mcp-stdio-cwd-');
  });

  afterAll(async () => {
    if (scratchCwd !== undefined) {
      await scratchCwd.cleanup();
    }
  });

  it('exercises all 30 tools, resources, prompts, and skills end-to-end over stdio', async () => {
    const workspace = await createTempDir('git-mcp-e2e-ws-');
    const client = new StdioMcpClient({ cwd: scratchCwd.dir });

    try {
      // 1. Handshake & server metadata
      const initResult = await client.initialize();
      const serverInfo = initResult.serverInfo as {
        name?: string;
        title?: string;
        version?: string;
      };
      const instructions = initResult.instructions as string | undefined;
      const capabilities = initResult.capabilities as {
        extensions?: Record<string, unknown>;
      };

      expect(serverInfo.name).toBe('git-mcp-server');
      expect(serverInfo.title).toBe('git-mcp-server');
      expect(serverInfo.version).toBe(packageVersion);
      expect(typeof instructions).toBe('string');
      expect((instructions ?? '').length).toBeGreaterThan(0);
      expect((instructions ?? '').length).toBeLessThan(2048);
      expect(capabilities.extensions?.['io.modelcontextprotocol/skills']).toBeDefined();

      // 2. Discover tools, resources, prompts, skills
      const toolsListRes = await client.request('tools/list', {});
      expect(toolsListRes.error).toBeUndefined();
      const advertisedTools = (toolsListRes.result as { tools: Array<{ name: string }> }).tools.map(
        (t) => t.name,
      );
      expect(advertisedTools).toHaveLength(30);
      const advertisedToolSet = new Set(advertisedTools);

      const resourcesListRes = await client.request('resources/list', {});
      expect(resourcesListRes.error).toBeUndefined();
      const resourceUris = (
        resourcesListRes.result as { resources: Array<{ uri: string }> }
      ).resources.map((r) => r.uri);
      expect(resourceUris).toContain('git://working-directory');

      const initialResourceRead = await client.request('resources/read', {
        uri: 'git://working-directory',
      });
      expect(initialResourceRead.error).toBeUndefined();
      const initialContents = (initialResourceRead.result as { contents: Array<{ text: string }> })
        .contents;
      expect(JSON.parse(initialContents[0]?.text ?? '{}')).toMatchObject({ root: null });

      const promptsListRes = await client.request('prompts/list', {});
      expect(promptsListRes.error).toBeUndefined();
      const promptNames = (
        promptsListRes.result as { prompts: Array<{ name: string }> }
      ).prompts.map((p) => p.name);
      expect(promptNames).toContain('git_wrapup');

      const promptGetRes = await client.request('prompts/get', {
        name: 'git_wrapup',
        arguments: { createTag: 'true' },
      });
      expect(promptGetRes.error).toBeUndefined();
      const promptMessages = (
        promptGetRes.result as {
          messages: Array<{ content: { text: string; type: string }; role: string }>;
        }
      ).messages;
      expect(promptMessages.length).toBeGreaterThan(0);
      expect(promptMessages[0]?.content.text).toContain('git_wrapup_instructions');

      const skillsListRes = await client.request('skills/list', {});
      expect(skillsListRes.error).toBeUndefined();
      const skillNames = (
        skillsListRes.result as { skills: Array<{ frontmatter: { name: string } }> }
      ).skills.map((s) => s.frontmatter.name);
      expect(skillNames).toContain('git-guide');

      // 3. Drive all 30 tools in a realistic end-to-end git workflow
      const calledTools = new Set<string>();

      const callTool = async (
        name: string,
        args: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        calledTools.add(name);
        const res = await client.request('tools/call', { name, arguments: args });
        expect(
          res.error,
          `${name} returned JSON-RPC error: ${JSON.stringify(res.error)}`,
        ).toBeUndefined();
        const result = res.result as ToolCallWireResult;
        expect(
          result.isError,
          `${name} returned isError=true: ${JSON.stringify(result.content)}`,
        ).not.toBe(true);
        expect(Array.isArray(result.content), `${name} missing content[]`).toBe(true);
        expect(
          (result.content ?? []).some((b) => b.type === 'text' && (b.text ?? '').length > 0),
          `${name} returned empty content[]`,
        ).toBe(true);
        expect(result.structuredContent, `${name} missing structuredContent`).toBeDefined();
        expect(
          result.structuredContent?.resolvedRepo,
          `${name} missing resolvedRepo enrichment`,
        ).toMatchObject({
          root: expect.any(String),
          source: expect.any(String),
        });
        return result.structuredContent as Record<string, unknown>;
      };

      const bareRemoteDir = path.join(workspace.dir, 'origin.git');
      const primaryRepoDir = path.join(workspace.dir, 'primary');
      const cloneRepoDir = path.join(workspace.dir, 'clone');
      const worktreeDir = path.join(workspace.dir, 'wt-branch');

      await fs.mkdir(bareRemoteDir, { recursive: true });
      await fs.mkdir(primaryRepoDir, { recursive: true });

      // (1) git_init — initialize bare remote and primary repository
      const initBare = await callTool('git_init', {
        path: bareRemoteDir,
        initialBranch: 'main',
        bare: true,
        setWorkingDir: false,
      });
      expect(initBare.bare).toBe(true);

      const initPrimary = await callTool('git_init', {
        path: primaryRepoDir,
        initialBranch: 'main',
        bare: false,
        setWorkingDir: true,
      });
      expect(initPrimary.root).toBe(primaryRepoDir);
      expect(initPrimary.workingDirSet).toBe(true);

      // (2) git_set_working_dir — explicitly set session repository and confirm resource
      const setDirResult = await callTool('git_set_working_dir', { path: primaryRepoDir });
      expect(setDirResult.root).toBe(primaryRepoDir);

      const sessionResourceRead = await client.request('resources/read', {
        uri: 'git://working-directory',
      });
      expect(sessionResourceRead.error).toBeUndefined();
      const sessionContents = (sessionResourceRead.result as { contents: Array<{ text: string }> })
        .contents;
      expect(JSON.parse(sessionContents[0]?.text ?? '{}')).toMatchObject({
        root: primaryRepoDir,
        source: 'session',
      });

      // (3) git_status — detect untracked files
      await fs.writeFile(path.join(primaryRepoDir, 'README.md'), '# Demo Repo\n', 'utf8');
      await fs.writeFile(
        path.join(primaryRepoDir, 'app.ts'),
        "export const version = 1;\nexport const greet = (n: string) => 'hi ' + n;\n",
        'utf8',
      );
      const statusUntracked = await callTool('git_status', { includeUntracked: true });
      expect(statusUntracked.untracked).toContain('README.md');

      // (4) git_add & (5) git_commit — initial commit
      const addRes = await callTool('git_add', { paths: ['README.md'] });
      expect((addRes.staged as Array<{ path: string }>).map((e) => e.path)).toContain('README.md');

      const commit1 = await callTool('git_commit', { message: 'chore: initial commit' });
      expect((commit1.commit as { subject: string }).subject).toBe('chore: initial commit');

      const commit2 = await callTool('git_commit', {
        filesToStage: ['app.ts'],
        message: 'feat: add app module',
      });
      expect((commit2.commit as { subject: string }).subject).toBe('feat: add app module');

      // (6) git_diff — inspect unstaged modification
      await fs.writeFile(
        path.join(primaryRepoDir, 'app.ts'),
        "export const version = 2;\nexport const greet = (n: string) => 'hello ' + n;\n",
        'utf8',
      );
      const diffRes = await callTool('git_diff', { detail: 'patch' });
      expect(String(diffRes.patch ?? '')).toContain('version = 2');

      // (7) git_stash — push then pop
      await callTool('git_stash', { mode: 'push', message: 'wip app v2' });
      const statusAfterStash = await callTool('git_status', {});
      expect(statusAfterStash.isClean).toBe(true);
      await callTool('git_stash', { mode: 'pop' });

      // (8) git_restore — discard worktree edit back to HEAD
      const restoreRes = await callTool('git_restore', {
        paths: ['app.ts'],
        target: 'worktree',
      });
      expect(restoreRes.target).toBe('worktree');

      // (9) git_clean — preview then confirmed delete
      const junkPath = path.join(primaryRepoDir, 'junk.tmp');
      await fs.writeFile(junkPath, 'temporary junk\n', 'utf8');
      const cleanPreview = await callTool('git_clean', { preview: true });
      expect(cleanPreview.preview).toBe(true);
      expect(cleanPreview.files).toContain('junk.tmp');
      expect(await fileExists(junkPath)).toBe(true);

      const cleanConfirmed = await callTool('git_clean', { preview: false, confirmed: true });
      expect(cleanConfirmed.preview).toBe(false);
      expect(cleanConfirmed.files).toContain('junk.tmp');
      expect(await fileExists(junkPath)).toBe(false);

      // (10) git_log, (11) git_show, (12) git_blame, (13) git_reflog
      const logRes = await callTool('git_log', { limit: 10 });
      expect((logRes.commits as unknown[]).length).toBeGreaterThanOrEqual(2);

      const showRes = await callTool('git_show', { ref: 'HEAD', detail: 'stat' });
      expect(showRes.type).toBe('commit');

      const blameRes = await callTool('git_blame', { filePath: 'app.ts' });
      expect((blameRes.lines as unknown[]).length).toBeGreaterThanOrEqual(2);

      const reflogRes = await callTool('git_reflog', { limit: 10 });
      expect((reflogRes.entries as unknown[]).length).toBeGreaterThanOrEqual(2);

      // (14) git_branch & (15) git_switch
      await callTool('git_branch', { mode: 'create', name: 'feature/alpha' });
      await callTool('git_switch', { target: 'feature/alpha' });

      await fs.writeFile(path.join(primaryRepoDir, 'alpha.txt'), 'alpha-1\n', 'utf8');
      await callTool('git_commit', {
        filesToStage: ['alpha.txt'],
        message: 'feat: add alpha',
      });

      await fs.writeFile(path.join(primaryRepoDir, 'alpha2.txt'), 'alpha-2\n', 'utf8');
      await callTool('git_commit', {
        filesToStage: ['alpha2.txt'],
        message: 'feat: add alpha2',
      });

      // (16) git_reset — soft reset 1 commit then re-commit cleanly
      const resetRes = await callTool('git_reset', { mode: 'soft', target: 'HEAD~1' });
      expect(resetRes.mode).toBe('soft');
      await callTool('git_commit', { message: 'feat: re-commit alpha2' });

      // Advance main independently, then (17) git_rebase + (18) git_merge
      await callTool('git_switch', { target: 'main' });
      await fs.writeFile(path.join(primaryRepoDir, 'main-extra.txt'), 'main extra\n', 'utf8');
      await callTool('git_commit', {
        filesToStage: ['main-extra.txt'],
        message: 'feat: add main extra',
      });

      await callTool('git_branch', {
        mode: 'create',
        name: 'feature/rebase-me',
        startPoint: 'feature/alpha',
      });
      await callTool('git_switch', { target: 'feature/rebase-me' });
      const rebaseRes = await callTool('git_rebase', { mode: 'start', upstream: 'main' });
      expect(rebaseRes.result).toBe('rebased');

      await callTool('git_switch', { target: 'main' });
      const mergeRes = await callTool('git_merge', {
        mode: 'start',
        ref: 'feature/rebase-me',
        fastForward: 'never',
        message: 'merge: integrate feature/rebase-me',
      });
      expect(mergeRes.result).toBe('merged');

      // (19) git_cherry_pick & (20) git_revert
      await callTool('git_branch', {
        mode: 'create',
        name: 'feature/pick-source',
        startPoint: 'main',
      });
      await callTool('git_switch', { target: 'feature/pick-source' });
      await fs.writeFile(path.join(primaryRepoDir, 'picked.txt'), 'picked content\n', 'utf8');
      const pickSourceCommit = await callTool('git_commit', {
        filesToStage: ['picked.txt'],
        message: 'feat: cherry-pick source',
      });
      const pickSha = (pickSourceCommit.commit as { hash: string }).hash;

      await callTool('git_switch', { target: 'main' });
      const cherryPickRes = await callTool('git_cherry_pick', {
        mode: 'start',
        commits: [pickSha],
      });
      expect(cherryPickRes.result).toBe('applied');
      const pickedHeadSha = (cherryPickRes.created as Array<{ hash: string }>)[0]?.hash;
      expect(typeof pickedHeadSha).toBe('string');

      const revertRes = await callTool('git_revert', {
        mode: 'start',
        commits: [pickedHeadSha as string],
      });
      expect(revertRes.result).toBe('applied');

      // (21) git_tag
      await callTool('git_tag', {
        mode: 'create',
        name: 'v0.1.0',
        message: 'Release 0.1.0',
      });

      // (22) git_remote, (23) git_push, (24) git_clone, (25) git_fetch, (26) git_pull
      await callTool('git_remote', {
        mode: 'add',
        name: 'origin',
        url: bareRemoteDir,
      });

      const pushRes = await callTool('git_push', {
        remote: 'origin',
        branch: 'main',
        setUpstream: true,
        tags: 'follow',
      });
      expect(pushRes.upstreamSet).toBe(true);

      const cloneRes = await callTool('git_clone', {
        url: bareRemoteDir,
        path: cloneRepoDir,
        setWorkingDir: false,
      });
      expect(cloneRes.root).toBe(cloneRepoDir);

      // Push a commit from the clone so fetch + pull in primary transfer real objects.
      await fs.writeFile(path.join(cloneRepoDir, 'remote-update.txt'), 'from clone\n', 'utf8');
      await callTool('git_commit', {
        path: cloneRepoDir,
        filesToStage: ['remote-update.txt'],
        message: 'feat: update from clone',
      });
      await callTool('git_push', {
        path: cloneRepoDir,
        remote: 'origin',
        branch: 'main',
      });

      const fetchRes = await callTool('git_fetch', { remote: 'origin' });
      expect(fetchRes.remotes).toContain('origin');

      const pullRes = await callTool('git_pull', {
        remote: 'origin',
        branch: 'main',
        strategy: 'ff-only',
      });
      expect(pullRes.result).toBe('fast-forward');
      expect(await fileExists(path.join(primaryRepoDir, 'remote-update.txt'))).toBe(true);

      // (27) git_worktree — add then remove
      const wtAddRes = await callTool('git_worktree', {
        mode: 'add',
        worktreePath: worktreeDir,
        branch: 'wt-branch',
      });
      expect(wtAddRes.mode).toBe('add');
      expect(await fileExists(worktreeDir)).toBe(true);

      const wtRemoveRes = await callTool('git_worktree', {
        mode: 'remove',
        worktreePath: worktreeDir,
      });
      expect(wtRemoveRes.mode).toBe('remove');

      // (28) git_list_refs
      const listBranches = await callTool('git_list_refs', { kind: 'branches' });
      expect((listBranches.branches as Array<{ name: string }>).map((b) => b.name)).toContain(
        'main',
      );

      const listTags = await callTool('git_list_refs', { kind: 'tags' });
      expect((listTags.tags as Array<{ name: string }>).map((t) => t.name)).toContain('v0.1.0');

      // (29) git_wrapup_instructions
      const wrapupRes = await callTool('git_wrapup_instructions', { createTag: true });
      expect(typeof wrapupRes.guidance).toBe('string');
      expect(wrapupRes.diagnostics).toBeDefined();

      // (30) git_changelog_analyze
      const changelogRes = await callTool('git_changelog_analyze', {
        reviewTypes: ['features', 'quality'],
      });
      expect((changelogRes.commits as unknown[]).length).toBeGreaterThan(0);
      expect((changelogRes.tags as Array<{ name: string }>).map((t) => t.name)).toContain('v0.1.0');

      // Exact coverage assertion: every single one of the 30 advertised tools was exercised!
      expect(calledTools).toEqual(advertisedToolSet);
      expect(calledTools.size).toBe(30);
    } finally {
      await client.close();
      await workspace.cleanup();
    }
  }, 60_000);

  it('enforces GIT_READ_ONLY=true over stdio', async () => {
    const client = new StdioMcpClient({
      cwd: scratchCwd.dir,
      env: { GIT_READ_ONLY: 'true' },
    });

    try {
      const initResult = await client.initialize();
      const instructions = initResult.instructions as string | undefined;
      expect(instructions).toContain('This deployment is read-only.');

      const toolsListRes = await client.request('tools/list', {});
      expect(toolsListRes.error).toBeUndefined();
      const toolNames = (toolsListRes.result as { tools: Array<{ name: string }> }).tools.map(
        (t) => t.name,
      );
      expect(toolNames).toHaveLength(9);
      expect(new Set(toolNames)).toEqual(new Set(EXPECTED_READ_ONLY_TOOLS));
      expect(toolNames).not.toContain('git_wrapup_instructions');
      expect(toolNames).not.toContain('git_commit');

      const promptsListRes = await client.request('prompts/list', {});
      expect(promptsListRes.error).toBeUndefined();
      expect((promptsListRes.result as { prompts: unknown[] }).prompts).toEqual([]);

      const disabledCall = await client.request('tools/call', {
        name: 'git_commit',
        arguments: { message: 'should fail' },
      });
      expect(disabledCall.error).toBeDefined();
      expect(disabledCall.error?.code).toBe(-32602);
    } finally {
      await client.close();
    }
  });

  it.each([
    [undefined, undefined, 'limit 1000 reduced to the maximum of 500.'],
    ['false', 500, 'limit: Too big: expected number to be <=500'],
  ])('handles a limit over the maximum with GIT_CLAMP_LIMITS=%s', async (flag, maximum, text) => {
    const repo = await createTempGitRepo({ prefix: 'git-mcp-clamp-' });
    const client = new StdioMcpClient({
      cwd: scratchCwd.dir,
      env: flag === undefined ? {} : { GIT_CLAMP_LIMITS: flag },
    });

    try {
      await client.initialize();

      const { tools } = (await client.request('tools/list', {})).result as {
        tools: Array<{
          inputSchema: { properties: Record<string, { maximum?: number; type?: string }> };
          name: string;
        }>;
      };
      const limit = tools.find((t) => t.name === 'git_log')?.inputSchema.properties.limit;
      expect(limit?.type).toBe('integer');
      expect(limit?.maximum).toBe(maximum);

      const { result } = await client.request('tools/call', {
        name: 'git_log',
        arguments: { path: repo.dir, limit: 1000 },
      });
      const { content, isError } = result as ToolCallWireResult;
      expect(isError ?? false).toBe(flag === 'false');
      expect(content?.map((block) => block.text).join('\n')).toContain(text);
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  it('enforces GIT_ELICIT_CONFIRMATION=true with 2026-07-28 envelope and single-use replay rejection', async () => {
    const repo = await createTempGitRepo({ prefix: 'git-mcp-elicit-' });
    const client = new StdioMcpClient({
      cwd: scratchCwd.dir,
      env: { GIT_ELICIT_CONFIRMATION: 'true' },
    });

    const modernMeta = {
      [META_PROTOCOL_VERSION]: PROTOCOL_2026,
      [META_CLIENT_CAPABILITIES]: {
        elicitation: { form: {} },
      },
    };

    try {
      // 1. Verify git_clean and git_push omit `confirmed` from inputSchema.properties
      const toolsListRes = await client.request('tools/list', { _meta: modernMeta });
      expect(
        toolsListRes.error,
        `2026-07-28 tools/list failed: ${JSON.stringify(toolsListRes.error)}`,
      ).toBeUndefined();

      const tools = (
        toolsListRes.result as {
          tools: Array<{ inputSchema?: { properties?: Record<string, unknown> }; name: string }>;
        }
      ).tools;
      const cleanTool = tools.find((t) => t.name === 'git_clean');
      const pushTool = tools.find((t) => t.name === 'git_push');
      expect(cleanTool).toBeDefined();
      expect(pushTool).toBeDefined();
      expect(cleanTool?.inputSchema?.properties).not.toHaveProperty('confirmed');
      expect(pushTool?.inputSchema?.properties).not.toHaveProperty('confirmed');

      // 2. Round 1: call git_clean { path, preview: false } -> input_required with requestState
      const fileA = await repo.writeFile('untracked-a.txt', 'delete me after confirm\n');
      const round1Res = await client.request('tools/call', {
        name: 'git_clean',
        arguments: { path: repo.dir, preview: false },
        _meta: modernMeta,
      });
      expect(round1Res.error).toBeUndefined();
      const round1 = round1Res.result as ToolCallWireResult;
      expect(
        round1.resultType,
        `expected input_required on round 1, got: ${JSON.stringify(round1)}`,
      ).toBe('input_required');
      expect(typeof round1.requestState).toBe('string');
      expect((round1.requestState ?? '').length).toBeGreaterThan(0);
      expect(round1.inputRequests?.confirm?.method).toBe('elicitation/create');
      expect(await fileExists(fileA)).toBe(true);

      const round1State = round1.requestState as string;
      const acceptResponse = {
        confirm: {
          action: 'accept',
          content: { confirm: true },
        },
      };

      // 3. Round 2: supply accepted inputResponses + requestState -> deletes untracked-a.txt
      const round2Res = await client.request('tools/call', {
        name: 'git_clean',
        arguments: { path: repo.dir, preview: false },
        _meta: modernMeta,
        requestState: round1State,
        inputResponses: acceptResponse,
      });
      expect(round2Res.error).toBeUndefined();
      const round2 = round2Res.result as ToolCallWireResult;
      expect(round2.resultType).not.toBe('input_required');
      expect(round2.isError).not.toBe(true);
      expect(round2.structuredContent).toMatchObject({
        preview: false,
        files: ['untracked-a.txt'],
      });
      expect(await fileExists(fileA)).toBe(false);

      // 4. Replay attack: reuse the exact spent requestState + inputResponses on a new file
      const fileB = await repo.writeFile('untracked-b.txt', 'must survive replay\n');
      const replayRes = await client.request('tools/call', {
        name: 'git_clean',
        arguments: { path: repo.dir, preview: false },
        _meta: modernMeta,
        requestState: round1State,
        inputResponses: acceptResponse,
      });
      expect(replayRes.error).toBeUndefined();
      const replay = replayRes.result as ToolCallWireResult;
      expect(replay.resultType).toBe('input_required');
      expect(typeof replay.requestState).toBe('string');
      expect(replay.requestState).not.toBe(round1State);
      expect(replay.inputRequests?.confirm?.method).toBe('elicitation/create');
      expect(await fileExists(fileB)).toBe(true);
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  it('finishes an elicited confirmation on a repository resolved from client roots', async () => {
    const repo = await createTempGitRepo({ prefix: 'git-mcp-elicit-roots-' });
    const client = new StdioMcpClient({
      cwd: scratchCwd.dir,
      env: { GIT_ELICIT_CONFIRMATION: 'true' },
    });
    const answers: Record<string, unknown> = {
      roots: { roots: [{ uri: pathToFileURL(repo.dir).href, name: 'repo' }] },
      confirm: { action: 'accept', content: { confirm: true } },
    };

    try {
      const junk = await repo.writeFile('junk.txt', 'junk\n');
      const asked: string[][] = [];
      let result: ToolCallWireResult | undefined;
      let answer: Record<string, unknown> = {};
      // A client answers only what each round asks for, and stops after a few rounds.
      while (asked.length < 6) {
        const res = await client.request('tools/call', {
          name: 'git_clean',
          arguments: { preview: false },
          _meta: {
            [META_PROTOCOL_VERSION]: PROTOCOL_2026,
            [META_CLIENT_CAPABILITIES]: { roots: {}, elicitation: { form: {} } },
          },
          ...answer,
        });
        expect(res.error).toBeUndefined();
        result = res.result as ToolCallWireResult;
        if (result.resultType !== 'input_required') break;
        const keys = Object.keys(result.inputRequests ?? {}).toSorted();
        asked.push(keys);
        answer = {
          inputResponses: Object.fromEntries(keys.map((key) => [key, answers[key]])),
          ...(result.requestState !== undefined ? { requestState: result.requestState } : {}),
        };
      }

      expect(asked).toEqual([['roots'], ['confirm', 'roots']]);
      expect(result?.isError).not.toBe(true);
      expect(result?.structuredContent).toMatchObject({ preview: false, files: ['junk.txt'] });
      expect(await fileExists(junk)).toBe(false);
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  it('confines calls to the client roots with GIT_BASE_DIR_FROM_ROOTS', async () => {
    const repo = await createTempGitRepo({ prefix: 'git-mcp-base-roots-' });
    const outside = await createTempGitRepo({ prefix: 'git-mcp-base-roots-out-' });
    const client = new StdioMcpClient({
      cwd: scratchCwd.dir,
      env: { GIT_BASE_DIR: '.', GIT_BASE_DIR_FROM_ROOTS: 'true' },
    });
    /** One `git_status` round from a client that does or does not declare roots. */
    async function status(
      dir: string,
      capabilities: Record<string, unknown>,
      answer: Record<string, unknown> = {},
    ): Promise<ToolCallWireResult> {
      const res = await client.request('tools/call', {
        name: 'git_status',
        arguments: { path: dir },
        _meta: {
          [META_PROTOCOL_VERSION]: PROTOCOL_2026,
          [META_CLIENT_CAPABILITIES]: capabilities,
        },
        ...answer,
      });
      expect(res.error).toBeUndefined();
      return res.result as ToolCallWireResult;
    }

    try {
      for (const [dir, expected] of [
        [repo.dir, { branch: 'main' }],
        [outside.dir, { error: { data: { reason: 'outside_base_dir', baseDir: repo.dir } } }],
      ] as const) {
        const asked = await status(dir, { roots: {} });
        expect(asked.resultType).toBe('input_required');
        expect(Object.keys(asked.inputRequests ?? {})).toEqual(['roots']);

        const answered = await status(
          dir,
          { roots: {} },
          {
            inputResponses: { roots: { roots: [{ uri: pathToFileURL(repo.dir).href }] } },
            ...(asked.requestState !== undefined ? { requestState: asked.requestState } : {}),
          },
        );
        expect(answered.structuredContent).toMatchObject(expected);
      }

      const rootless = await status(repo.dir, {});
      expect(rootless.isError).toBe(true);
      expect(rootless.structuredContent).toMatchObject({
        error: { data: { reason: 'outside_base_dir' } },
      });
      expect(rootless.content?.[0]?.text).toContain('GIT_BASE_DIR_FROM_ROOTS');
    } finally {
      await client.close();
      await repo.cleanup();
      await outside.cleanup();
    }
  });
});
