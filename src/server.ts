// Tool surface and RPC handler for toriel-claude-mcp.
//
// Two ways to run the CLI:
// - claude_code: synchronous, waits up to syncWaitMs (default 50s), then
//   degrades into a job handoff ({jobId, state: "running"}) so callers that
//   ignore the async tools still survive long runs.
// - claude_start / claude_status / claude_result / claude_stop / claude_list:
//   the async path. Jobs persist on disk, survive server restarts, and are
//   reconciled from disk evidence (exit file + pid liveness) on the next call.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildClaudeArgs, DEFAULT_ALLOWED_TOOLS, resolveCli, spawnJob, groupKill } from "./claude.ts";
import {
  defaultStateDir,
  jobDir,
  listJobs,
  makeJobId,
  pruneJobs,
  readExitCode,
  readMeta,
  reconcileMeta,
  STDERR_TAIL_BYTES,
  TAIL_BYTES,
  tailFile,
  writeMetaAtomic,
  type JobMeta,
} from "./jobs.ts";
import { type CallContext, invalidParams, type RpcHandler } from "./protocol.ts";

export interface HandlerOpts {
  stateDir?: string;
  cliPath?: string; // pin the CLI (tests); default: resolveCli()
  syncWaitMs?: number; // how long claude_code blocks before handing off
  killGraceMs?: number; // SIGTERM -> SIGKILL delay on stop/timeout
  maxRunningJobs?: number;
  now?: () => number; // injectable clock for tests
  progressIntervalMs?: number; // how often a long claude_status wait reports progress (tests shorten it)
}

interface RegistryEntry {
  meta: JobMeta;
  child?: import("node:child_process").ChildProcess;
  timer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
}

const POLL_INTERVAL_MS = 250;
/** The longest claude_status wait for a client that sent no progress token: it may time the request out (pi's default is 60s). */
const SHORT_WAIT_MAX_SECONDS = 20;
/** The longest claude_status wait when the client sent a progress token: progress notifications keep its request alive. */
const LONG_WAIT_MAX_SECONDS = 1800;
/** What the notes and descriptions recommend per claude_status call. */
const RECOMMENDED_WAIT_SECONDS = 600;
const DEFAULT_TIMEOUT_SECONDS = 1800;
const RESULT_MAX_BYTES = 2 * 1024 * 1024;

export function createHandler(opts: HandlerOpts = {}): {
  handle: RpcHandler;
  stopAll: () => void;
} {
  const stateDir = opts.stateDir ?? defaultStateDir();
  const syncWaitMs = opts.syncWaitMs ?? 50_000;
  const killGraceMs = opts.killGraceMs ?? 5_000;
  const maxRunningJobs = opts.maxRunningJobs ?? 8;
  const now = opts.now ?? (() => Date.now());
  const pinnedCli = opts.cliPath;
  // well under pi's per-request timeout (60s by default), which every progress notification re-arms
  const progressIntervalMs = opts.progressIntervalMs ?? 15_000;

  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  pruneJobs(stateDir, now());

  const registry = new Map<string, RegistryEntry>();
  let cachedCli: { path: string } | { error: string } | undefined;

  // Reattach to jobs left "running" by a previous server process.
  for (const meta of listJobs(stateDir)) {
    if (meta.state !== "running") {
      continue;
    }
    const dir = jobDir(stateDir, meta.id);
    const reconciled = reconcileMeta(dir, meta);
    if (reconciled.changed) {
      writeMetaAtomic(dir, reconciled.meta);
      continue;
    }
    const entry: RegistryEntry = { meta };
    registry.set(meta.id, entry);
    rearmTimer(entry);
  }

  function getCli(): string {
    if (cachedCli) {
      if ("error" in cachedCli) {
        throw new Error(cachedCli.error);
      }
      return cachedCli.path;
    }
    if (pinnedCli) {
      cachedCli = { path: pinnedCli };
      return pinnedCli;
    }
    try {
      const resolved = resolveCli();
      cachedCli = { path: resolved.cliPath };
      return resolved.cliPath;
    } catch (err) {
      cachedCli = { error: (err as Error).message };
      throw err;
    }
  }

  function rearmTimer(entry: RegistryEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    const remaining = entry.meta.deadline - now();
    if (remaining <= 0) {
      entry.timer = setTimeout(() => fireTimeout(entry.meta.id), 0);
      return;
    }
    entry.timer = setTimeout(() => fireTimeout(entry.meta.id), remaining);
  }

  function clearTimers(entry: RegistryEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.killTimer) {
      clearTimeout(entry.killTimer);
      entry.killTimer = undefined;
    }
  }

  function persist(entry: RegistryEntry): void {
    writeMetaAtomic(jobDir(stateDir, entry.meta.id), entry.meta);
  }

  function fireTimeout(id: string): void {
    const entry = registry.get(id);
    if (!entry || entry.meta.state !== "running") {
      return;
    }
    entry.meta.state = "timeout";
    entry.meta.endedAt = new Date(now()).toISOString();
    entry.meta.error = `timed out after ${Math.round((entry.meta.deadline - Date.parse(entry.meta.startedAt)) / 1000)}s`;
    persist(entry);
    if (entry.meta.pid !== undefined) {
      groupKill(entry.meta.pid, "SIGTERM");
      entry.killTimer = setTimeout(() => {
        if (entry.meta.pid !== undefined) {
          groupKill(entry.meta.pid, "SIGKILL");
        }
      }, killGraceMs);
    }
  }

  // Load a job by id: registry first, disk otherwise. Disk metas that claim
  // to be running are reconciled against disk evidence and reattached.
  function loadJob(id: string): { dir: string; meta: JobMeta } {
    const dir = jobDir(stateDir, id);
    const existing = registry.get(id);
    if (existing) {
      checkDeadline(existing);
      return { dir, meta: existing.meta };
    }
    const disk = readMeta(dir);
    if (!disk) {
      throw new Error(`no such job: ${id}`);
    }
    const { meta, changed } = reconcileMeta(dir, disk);
    const entry: RegistryEntry = { meta };
    registry.set(id, entry);
    if (changed) {
      persist(entry);
    } else if (meta.state === "running") {
      rearmTimer(entry);
    }
    return { dir, meta: entry.meta };
  }

  function checkDeadline(entry: RegistryEntry): void {
    if (entry.meta.state === "running" && now() >= entry.meta.deadline) {
      fireTimeout(entry.meta.id);
    }
  }

  function runningCount(): number {
    let count = 0;
    for (const entry of registry.values()) {
      if (entry.meta.state === "running") {
        count++;
      }
    }
    return count;
  }

  // Shared core for claude_code and claude_start. Args are validated first;
  // throws invalidParams for schema problems, returns error text via
  // {error} for operational problems (cap reached, bad workFolder).
  function startJob(args: Record<string, unknown>): { meta: JobMeta } | { error: string } {
    const prompt = args.prompt;
    if (typeof prompt !== "string" || prompt.trim() === "") {
      throw invalidParams("prompt is required and must be a non-empty string");
    }
    let label: string | undefined;
    if (args.label !== undefined) {
      if (typeof args.label !== "string" || args.label.trim() === "") {
        throw invalidParams("label must be a non-empty string");
      }
      label = args.label.trim().slice(0, 100);
    }
    let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
    if (args.timeoutSeconds !== undefined) {
      if (typeof args.timeoutSeconds !== "number" || !Number.isInteger(args.timeoutSeconds) || args.timeoutSeconds < 1 || args.timeoutSeconds > 7200) {
        throw invalidParams("timeoutSeconds must be an integer between 1 and 7200");
      }
      timeoutSeconds = args.timeoutSeconds;
    }
    let permissions: { allowedTools?: string[]; bypassPermissions: boolean } = { bypassPermissions: false };
    if (args.dangerouslySkipPermissions !== undefined) {
      if (typeof args.dangerouslySkipPermissions !== "boolean") {
        throw invalidParams("dangerouslySkipPermissions must be a boolean");
      }
      permissions.bypassPermissions = args.dangerouslySkipPermissions;
    }
    if (args.allowedTools !== undefined) {
      if (
        !Array.isArray(args.allowedTools) ||
        args.allowedTools.length === 0 ||
        !args.allowedTools.every((r) => typeof r === "string" && r.trim() !== "")
      ) {
        throw invalidParams(
          'allowedTools must be a non-empty array of claude permission rules, e.g. ["Read", "Bash(npm test)"]',
        );
      }
      permissions.allowedTools = args.allowedTools as string[];
    }
    if (permissions.bypassPermissions && permissions.allowedTools !== undefined) {
      throw invalidParams("allowedTools is ignored when dangerouslySkipPermissions is true; pass one or the other");
    }
    // Record the EFFECTIVE set: an allowlist-mode run without an explicit
    // list runs under the built-in reviewer set.
    if (!permissions.bypassPermissions && permissions.allowedTools === undefined) {
      permissions.allowedTools = [...DEFAULT_ALLOWED_TOOLS];
    }
    const workFolder = resolveWorkFolder(args.workFolder);
    if ("error" in workFolder) {
      return { error: workFolder.error };
    }
    let cliPath: string;
    try {
      cliPath = getCli();
    } catch (err) {
      return { error: (err as Error).message };
    }
    if (runningCount() >= maxRunningJobs) {
      return {
        error: `${runningCount()} jobs already running (cap ${maxRunningJobs}); wait for one to finish or stop one with claude_stop`,
      };
    }

    const id = makeJobId(now());
    const dir = jobDir(stateDir, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const startedAt = new Date(now()).toISOString();
    const meta: JobMeta = {
      id,
      ...(label !== undefined ? { label } : {}),
      state: "running",
      workFolder: workFolder.path,
      startedAt,
      deadline: now() + timeoutSeconds * 1000,
      permissionMode: permissions.bypassPermissions ? "bypass" : "allowlist",
    };
    fs.writeFileSync(
      path.join(dir, "request.json"),
      JSON.stringify({ prompt, workFolder: workFolder.path, label, timeoutSeconds, cliPath, permissions }, null, 2),
      { mode: 0o600 },
    );
    writeMetaAtomic(dir, meta);

    const entry: RegistryEntry = { meta };
    registry.set(id, entry);
    const spawned = spawnJob({
      cliPath,
      claudeArgs: buildClaudeArgs({ prompt, ...permissions }),
      workFolder: workFolder.path,
      jobDirPath: dir,
      onExit: ({ exitCode, signal }) => finalizeOnExit(id, exitCode, signal),
      onError: (err) => finalizeOnError(id, err),
    });
    entry.meta.pid = spawned.pid;
    entry.meta.pidStart = spawned.pidStart;
    persist(entry);
    entry.timer = setTimeout(() => fireTimeout(id), meta.deadline - now());
    return { meta: entry.meta };
  }

  function finalizeOnExit(id: string, exitCode: number | null, signal: string | null): void {
    const entry = registry.get(id);
    if (!entry) {
      return;
    }
    clearTimers(entry);
    const meta = entry.meta;
    // The wrapper's exit file holds the CLI's own exit code; the sh process
    // itself exits 0 after writing it, and carries only a signal when killed.
    const recorded = readExitCode(jobDir(stateDir, id));
    if (meta.state === "running") {
      if (recorded !== null) {
        meta.state = recorded === 0 ? "done" : "failed";
      } else if (exitCode === null && signal) {
        meta.state = "failed";
        meta.error = `terminated by ${signal}`;
      } else {
        meta.state = "failed";
        meta.error = "claude exited without recording an exit code";
      }
    }
    meta.exitCode = recorded ?? (exitCode ?? undefined);
    meta.signal = signal ?? undefined;
    meta.endedAt = new Date(now()).toISOString();
    persist(entry);
    registry.delete(id);
  }

  function finalizeOnError(id: string, err: Error): void {
    const entry = registry.get(id);
    if (!entry) {
      return;
    }
    clearTimers(entry);
    entry.meta.state = "failed";
    entry.meta.error = `failed to spawn: ${err.message}`;
    entry.meta.endedAt = new Date(now()).toISOString();
    persist(entry);
    registry.delete(id);
  }

  function stopJob(args: Record<string, unknown>): { meta: JobMeta } {
    const { dir, meta } = loadJob(requireJobId(args));
    if (meta.state !== "running") {
      return { meta };
    }
    meta.state = "stopped";
    meta.error = "stopped by claude_stop";
    meta.endedAt = new Date(now()).toISOString();
    const entry = registry.get(meta.id);
    if (entry) {
      clearTimers(entry);
      persist(entry);
    } else {
      writeMetaAtomic(dir, meta);
    }
    if (meta.pid !== undefined) {
      groupKill(meta.pid, "SIGTERM");
      setTimeout(() => {
        if (meta.pid !== undefined) {
          groupKill(meta.pid, "SIGKILL");
        }
      }, killGraceMs);
    }
    return { meta };
  }

  /** Wait up to `waitMs` for the job to settle; `onTick` (if given) is called about every progressIntervalMs while it runs. */
  async function pollUntilSettled(id: string, waitMs: number, onTick?: (meta: JobMeta) => void): Promise<JobMeta> {
    const deadline = now() + waitMs;
    let lastTick = now();
    let meta = loadJob(id).meta;
    while (meta.state === "running" && now() < deadline) {
      await sleep(Math.min(POLL_INTERVAL_MS, deadline - now()));
      meta = loadJob(id).meta;
      if (onTick && meta.state === "running" && now() - lastTick >= progressIntervalMs) {
        lastTick = now();
        onTick(meta);
      }
    }
    return loadJob(id).meta;
  }

  function permissionsSummary(meta: JobMeta): Record<string, unknown> {
    if (meta.permissionMode === "bypass") {
      return { permissionMode: "bypass", permissionNote: "--dangerously-skip-permissions: ALL permission checks are off; the run may edit files, run any command, and reach your credentials. Strongly discouraged - narrow the allowlist instead next time." };
    }
    const rules = currentPermissions(meta.id);
    return {
      permissionMode: "allowlist",
      ...(rules !== undefined ? { allowedTools: rules } : {}),
      permissionNote: "deny-by-default: anything outside allowedTools (or the built-in reviewer set) that would prompt is denied",
    };
  }

  // Read the effective allowlist back from the request record so status
  // reflects what was actually granted, even after a restart.
  function currentPermissions(id: string): string[] | undefined {
    try {
      const request = JSON.parse(fs.readFileSync(path.join(jobDir(stateDir, id), "request.json"), "utf8")) as {
        permissions?: { allowedTools?: string[] };
      };
      return request.permissions?.allowedTools;
    } catch {
      return undefined;
    }
  }

  /** A job's status; the output tail only once it has ended or when asked for (`withTail`), since a poll re-sends it every time. */
  function statusSnapshot(dir: string, meta: JobMeta, withTail: boolean): Record<string, unknown> {
    const nowMs = now();
    const startedMs = Date.parse(meta.startedAt);
    const output = tailFile(path.join(dir, "output.txt"), TAIL_BYTES);
    const snapshot: Record<string, unknown> = {
      jobId: meta.id,
      ...(meta.label !== undefined ? { label: meta.label } : {}),
      state: meta.state,
      startedAt: meta.startedAt,
      ...(meta.endedAt !== undefined ? { endedAt: meta.endedAt } : {}),
      ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
      ...permissionsSummary(meta),
      elapsedSeconds: Math.round((Math.max(nowMs, startedMs) - startedMs) / 1000),
      secondsRemaining:
        meta.state === "running" ? Math.max(0, Math.round((meta.deadline - nowMs) / 1000)) : 0,
      outputBytes: output.size,
      ...(withTail || meta.state !== "running" ? { outputTail: output.tail } : {}),
    };
    if (meta.state === "failed" || meta.state === "timeout" || meta.state === "stopped" || meta.state === "interrupted") {
      const stderr = tailFile(path.join(dir, "stderr.txt"), STDERR_TAIL_BYTES);
      if (stderr.tail !== "") {
        snapshot.stderrTail = stderr.tail;
      }
      if (meta.error !== undefined) {
        snapshot.error = meta.error;
      }
    }
    return snapshot;
  }

  const tools = buildTools();

  const handler: RpcHandler = (method, params, ctx) => {
    if (method === "tools/list") {
      return { tools };
    }
    const { name, arguments: callParams } = params as {
      name?: unknown;
      arguments?: unknown;
    };
    if (typeof name !== "string") {
      throw invalidParams("tools/call requires a tool name");
    }
    if (callParams !== undefined && (typeof callParams !== "object" || callParams === null || Array.isArray(callParams))) {
      throw invalidParams("arguments must be an object");
    }
    const args = (callParams ?? {}) as Record<string, unknown>;

    switch (name) {
      case "claude_code":
        return handleSync(args);
      case "claude_start":
        return handleStart(args);
      case "claude_status":
        return handleStatus(args, ctx);
      case "claude_result":
        return handleResult(args);
      case "claude_stop":
        return handleStop(args);
      case "claude_list":
        return handleList(args);
      default:
        return errorResult(`unknown tool: ${name}`);
    }
  };

  function requireJobId(args: Record<string, unknown>): string {
    const id = args.jobId;
    if (typeof id !== "string" || id === "") {
      throw invalidParams("jobId is required (from claude_start or claude_list)");
    }
    return id;
  }

  async function handleSync(args: Record<string, unknown>): Promise<unknown> {
    const started = startJob(args);
    if ("error" in started) {
      return errorResult(started.error);
    }
    const id = started.meta.id;
    const meta = await pollUntilSettled(id, syncWaitMs);
    if (meta.state === "running") {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                jobId: id,
                state: "running",
                note: `claude_code waited ${Math.round(syncWaitMs / 1000)}s without finishing; the run continues in the background. Call claude_status({jobId, waitSeconds: 600}): it waits until the job ends (or 10 minutes pass), then call claude_result({jobId}) for the full text.`,
              },
              null,
              2,
            ),
          },
        ],
      };
    }
    return formatFinal(jobDir(stateDir, id), meta);
  }

  function handleStart(args: Record<string, unknown>): unknown {
    const started = startJob(args);
    if ("error" in started) {
      return errorResult(started.error);
    }
    const meta = started.meta;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              jobId: meta.id,
              ...(meta.label !== undefined ? { label: meta.label } : {}),
              state: meta.state,
              startedAt: meta.startedAt,
              ...permissionsSummary(meta),
              note: "Call claude_status({jobId, waitSeconds: 600}): it waits until the job ends (or 10 minutes pass), then call claude_result({jobId}) for the full text.",
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  async function handleStatus(args: Record<string, unknown>, ctx?: CallContext): Promise<unknown> {
    const id = requireJobId(args);
    let waitSeconds = 0;
    if (args.waitSeconds !== undefined) {
      if (typeof args.waitSeconds !== "number" || !Number.isInteger(args.waitSeconds) || args.waitSeconds < 0 || args.waitSeconds > LONG_WAIT_MAX_SECONDS) {
        throw invalidParams(`waitSeconds must be an integer between 0 and ${LONG_WAIT_MAX_SECONDS}`);
      }
      waitSeconds = args.waitSeconds;
    }
    if (args.tail !== undefined && typeof args.tail !== "boolean") {
      throw invalidParams("tail must be a boolean");
    }
    // without a progress token nothing keeps the client's request alive, so a long wait could time it out
    const canWaitLong = ctx?.progressToken !== undefined;
    const capped = !canWaitLong && waitSeconds > SHORT_WAIT_MAX_SECONDS;
    if (capped) {
      waitSeconds = SHORT_WAIT_MAX_SECONDS;
    }
    let dir: string;
    try {
      dir = jobDir(stateDir, id);
    } catch {
      return errorResult(`invalid jobId: ${id}`);
    }
    let meta: JobMeta;
    try {
      const started = now();
      await pollUntilSettled(id, waitSeconds * 1000, (m) => {
        const waited = Math.round((now() - started) / 1000);
        ctx?.progress(waited, `Claude job ${m.id} still running (waited ${waited}s)`);
      });
      meta = loadJob(id).meta;
    } catch (err) {
      return errorResult((err as Error).message);
    }
    const snapshot = statusSnapshot(dir, meta, args.tail === true);
    if (capped) {
      snapshot.note = `this client sent no progress token, so the wait was capped at ${SHORT_WAIT_MAX_SECONDS}s`;
    }
    return {
      content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }],
    };
  }

  async function handleResult(args: Record<string, unknown>): Promise<unknown> {
    const id = requireJobId(args);
    let dir: string;
    try {
      dir = jobDir(stateDir, id);
      const { meta } = loadJob(id);
      if (meta.state === "running") {
        return errorResult(
          `job ${id} is still running; wait for it with claude_status({jobId: "${id}", waitSeconds: 600}) first`,
        );
      }
      return formatFinal(dir, meta);
    } catch (err) {
      return errorResult((err as Error).message);
    }
  }

  function handleStop(args: Record<string, unknown>): unknown {
    const id = requireJobId(args);
    let result: { meta: JobMeta };
    try {
      result = stopJob(args);
    } catch (err) {
      return errorResult((err as Error).message);
    }
    const meta = result.meta;
    if (meta.state !== "stopped") {
      return errorResult(`job ${id} is ${meta.state}; nothing to stop`);
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ jobId: id, state: "stopped", note: "SIGTERM sent; output written so far is preserved." }, null, 2),
        },
      ],
    };
  }

  function handleList(args: Record<string, unknown>): unknown {
    let limit = 20;
    if (args.limit !== undefined) {
      if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50) {
        throw invalidParams("limit must be an integer between 1 and 50");
      }
      limit = args.limit;
    }
    const items = listJobs(stateDir).slice(0, limit).map((meta) => {
      const startedMs = Date.parse(meta.startedAt);
      const endMs = meta.endedAt ? Date.parse(meta.endedAt) : now();
      return {
        jobId: meta.id,
        ...(meta.label !== undefined ? { label: meta.label } : {}),
        state: meta.state,
        startedAt: meta.startedAt,
        durationSeconds: Math.max(0, Math.round((endMs - startedMs) / 1000)),
        ...(meta.exitCode !== undefined ? { exitCode: meta.exitCode } : {}),
      };
    });
    return { content: [{ type: "text", text: JSON.stringify({ jobs: items }, null, 2) }] };
  }

  function formatFinal(dir: string, meta: JobMeta): unknown {
    const output = readOutput(path.join(dir, "output.txt"));
    const stderr = tailFile(path.join(dir, "stderr.txt"), STDERR_TAIL_BYTES);
    if (meta.state === "done" && meta.exitCode === 0) {
      return { content: [{ type: "text", text: output }] };
    }
    const parts: string[] = [];
    if (output !== "") {
      parts.push(output);
    }
    if (stderr.tail !== "") {
      parts.push(`--- stderr (tail) ---\n${stderr.tail}`);
    }
    const note =
      meta.error ??
      (meta.exitCode !== undefined && meta.exitCode !== 0 ? `claude exited with code ${meta.exitCode}` : undefined);
    if (note) {
      parts.push(`--- ${meta.state}: ${note} ---`);
    }
    return {
      content: [{ type: "text", text: parts.join("\n") || `job ${meta.id} ended as ${meta.state} with no output` }],
      isError: true,
    };
  }

  function stopAll(): void {
    for (const entry of [...registry.values()]) {
      if (entry.meta.state !== "running") {
        continue;
      }
      entry.meta.state = "stopped";
      entry.meta.error = "server shutting down";
      entry.meta.endedAt = new Date(now()).toISOString();
      clearTimers(entry);
      persist(entry);
      if (entry.meta.pid !== undefined) {
        groupKill(entry.meta.pid, "SIGTERM");
      }
    }
  }

  return { handle: handler, stopAll };
}

function readOutput(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= RESULT_MAX_BYTES) {
      return fs.readFileSync(filePath, "utf8");
    }
    const buf = fs.readFileSync(filePath);
    return (
      buf.subarray(0, RESULT_MAX_BYTES).toString("utf8") +
      `\n...[output truncated at ${RESULT_MAX_BYTES} of ${stat.size} bytes]...`
    );
  } catch {
    return "";
  }
}

function resolveWorkFolder(input: unknown): { path: string } | { error: string } {
  if (input === undefined || input === "") {
    return { path: process.cwd() };
  }
  if (typeof input !== "string") {
    throw invalidParams("workFolder must be a string path (absolute or ~-prefixed)");
  }
  let resolved: string;
  if (input === "~") {
    resolved = os.homedir();
  } else if (input.startsWith("~/")) {
    resolved = path.join(os.homedir(), input.slice(2));
  } else {
    resolved = path.resolve(input);
  }
  try {
    if (!fs.statSync(resolved).isDirectory()) {
      return { error: `workFolder is not a directory: ${resolved}` };
    }
  } catch {
    return { error: `workFolder does not exist: ${resolved}` };
  }
  return { path: resolved };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function errorResult(text: string): { content: [{ type: "text"; text: string }]; isError: true } {
  return { content: [{ type: "text", text }], isError: true };
}

function buildTools() {
  const WORK_FOLDER = {
    workFolder: {
      type: "string",
      description:
        "Working directory for the claude run (absolute or ~-prefixed). Omit to use the server's own cwd. Must exist.",
    },
  };
  const ALLOWED_TOOLS_PARAM = {
    allowedTools: {
      type: "array",
      items: { type: "string" },
      description:
        'Claude permission rules to allow, replacing the default reviewer set, e.g. ["Read", "Grep", "Bash(git diff *)", "Bash(npm test)"] (space-* = prefix match). Everything else that would prompt is denied. Ignored (rejected) when dangerouslySkipPermissions is true.',
    },
  };
  const BYPASS_PARAM = {
    dangerouslySkipPermissions: {
      type: "boolean",
      description:
        "LAST RESORT - strongly discouraged. Removes ALL permission checks: the run may edit files, run any command, and reach your credentials (MCP tokens, auth files). Before using this: reword the task read-only, or pass allowedTools with the narrowest rules that cover the task. Use only when no allowlist can make the task work, ideally with explicit user approval.",
    },
  };
  const PROMPT = {
    prompt: {
      type: "string",
      description:
        "The full task or question for Claude Code. Self-contained: each run is a fresh session with no memory of earlier calls.",
    },
  };

  return [
    {
      name: "claude_code",
      description:
        'Run the Claude Code CLI synchronously and return its final text output. Waits up to 50s; for longer tasks the response becomes {jobId, state: "running"} and you should switch to claude_status + claude_result. Permissions are deny-by-default: the run may read files and run read-only git/grep/test-gate commands, anything else that would prompt is denied. If you need more, pass allowedTools with the narrowest rules that cover the task. dangerouslySkipPermissions: true removes ALL checks and is strongly discouraged - last resort only (it may then edit files and run any command in workFolder).',
      inputSchema: {
        type: "object",
        properties: {
          ...PROMPT,
          ...WORK_FOLDER,
          allowedTools: ALLOWED_TOOLS_PARAM,
          dangerouslySkipPermissions: BYPASS_PARAM,
        },
        required: ["prompt"],
        additionalProperties: false,
      },
    },
    {
      name: "claude_start",
      description:
        'Start a Claude Code run in the background and return its jobId immediately. Use for anything that could take more than ~45 seconds (reviews, design consults, multi-step work): no timeout kills it, and the job survives server restarts. Wait for it with claude_status({jobId, waitSeconds: 600}) (one call usually covers a whole review); fetch the final text with claude_result({jobId}); cancel with claude_stop({jobId}). Permissions are deny-by-default (read-only reviewer set: Read/Grep/Glob, read-only git, rg, npm test/typecheck/lint); if you need more, pass allowedTools with the narrowest rules that cover the task. dangerouslySkipPermissions: true removes ALL checks and is strongly discouraged - last resort only.',
      inputSchema: {
        type: "object",
        properties: {
          ...PROMPT,
          ...WORK_FOLDER,
          label: {
            type: "string",
            description: "Short human-readable name for the job (shown by claude_list).",
          },
          timeoutSeconds: {
            type: "integer",
            description: `Kill the run after this many seconds (default ${DEFAULT_TIMEOUT_SECONDS}, max 7200).`,
          },
          allowedTools: ALLOWED_TOOLS_PARAM,
          dangerouslySkipPermissions: BYPASS_PARAM,
        },
        required: ["prompt"],
        additionalProperties: false,
      },
    },
    {
      name: "claude_status",
      description:
        "Wait for a background Claude job and report it: state (running | done | failed | timeout | stopped | interrupted), elapsed and remaining seconds, output size, and the last 2KB of output once the job has ended (tail: true asks for it while running). Use waitSeconds: 600: the call returns as soon as the job ends, so one call usually covers a whole review; repeat only if it comes back still running. Jobs left running by a server restart are reconciled here.",
      inputSchema: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "Job id from claude_start (or claude_list)." },
          waitSeconds: {
            type: "integer",
            description: `Wait up to this many seconds for the job to finish before answering (0-${LONG_WAIT_MAX_SECONDS}, default 0; ${RECOMMENDED_WAIT_SECONDS} recommended). The server sends progress notifications while it waits, which keep the request alive; a client that sends no progress token is capped at ${SHORT_WAIT_MAX_SECONDS}.`,
          },
          tail: {
            type: "boolean",
            description: "Include the last 2KB of output even while the job is still running (default false: only once it has ended).",
          },
        },
        required: ["jobId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "claude_result",
      description:
        "Fetch the full final output of a finished Claude job (done, failed, timeout, stopped or interrupted). Errors if still running - poll claude_status first. Full output is capped at 2MB.",
      inputSchema: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "Job id from claude_start (or claude_list)." },
        },
        required: ["jobId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
    {
      name: "claude_stop",
      description:
        "Kill a running Claude job: SIGTERM to its process group, SIGKILL after a short grace. Output written so far is preserved; the job ends as \"stopped\".",
      inputSchema: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "Job id from claude_start (or claude_list)." },
        },
        required: ["jobId"],
        additionalProperties: false,
      },
      annotations: { destructiveHint: true },
    },
    {
      name: "claude_list",
      description:
        "List recent Claude jobs, newest first, with jobId, label, state and duration. Use to recover a jobId after a context loss or server restart.",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", description: "How many jobs to return (1-50, default 20)." },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
    },
  ];
}
