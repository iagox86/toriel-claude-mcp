import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { handleRpcMessage, type RpcHandler } from "../src/protocol.ts";
import { createHandler } from "../src/server.ts";
import { makeJobId, writeMetaAtomic, type JobMeta } from "../src/jobs.ts";

const SERVER_INFO = { name: "toriel-claude-mcp-test", version: "0.0.0" };

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tcm-srv-"));
}

// Mock CLIs. The server invokes: <cli> --dangerously-skip-permissions -p <prompt>
// so the prompt is $3 from the mock's point of view.
function writeMock(dir: string, name: string, body: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function mockSetup(base: string): { echo: string; sleeper: string; failer: string } {
  fs.mkdirSync(base, { recursive: true });
  return {
    // prompt is the CLI argv's last element; ARGS shows every flag the server passed
    echo: writeMock(base, "echo-cli", 'for a; do last="$a"; done\nprintf "MOCK:%s|ARGS:%s" "$last" "$*"'),
    sleeper: writeMock(base, "sleeper-cli", "sleep 15; echo done"),
    failer: writeMock(base, "failer-cli", 'echo "boom" >&2; exit 3'),
  };
}

async function call(rawHandler: RpcHandler, name: string, args?: unknown): Promise<ToolResult> {
  const response = await handleRpcMessage(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args ?? {} } }),
    rawHandler,
    SERVER_INFO,
  );
  assert.ok(response?.result, `no result for ${name}`);
  return response.result as ToolResult;
}

async function raw(id: number, method: string, params: unknown, rawHandler: RpcHandler) {
  return handleRpcMessage(JSON.stringify({ jsonrpc: "2.0", id, method, params }), rawHandler, SERVER_INFO);
}

function payload(result: ToolResult): Record<string, unknown> {
  assert.equal(result.content[0]?.type, "text");
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

function isErr(result: ToolResult): boolean {
  return result.isError === true;
}

function newHandler(opts: { cli: string; syncWaitMs?: number; killGraceMs?: number; maxRunningJobs?: number; progressIntervalMs?: number }) {
  const stateDir = path.join(tmpDir(), "state");
  const { handle, stopAll } = createHandler({
    stateDir,
    cliPath: opts.cli,
    syncWaitMs: opts.syncWaitMs ?? 300,
    killGraceMs: opts.killGraceMs ?? 300,
    maxRunningJobs: opts.maxRunningJobs ?? 8,
    progressIntervalMs: opts.progressIntervalMs,
  });
  return { handle, stopAll, stateDir };
}

test("tools/list exposes the six tools with sensible annotations", async () => {
  const { handle } = newHandler({ cli: "/bin/true" });
  const response = await raw(1, "tools/list", {}, handle);
  const tools = (response?.result as { tools: Array<{ name: string; annotations?: Record<string, unknown> }> }).tools;
  assert.deepEqual(tools.map((t) => t.name), [
    "claude_code",
    "claude_start",
    "claude_status",
    "claude_result",
    "claude_stop",
    "claude_list",
  ]);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.equal(byName.claude_status.annotations?.readOnlyHint, true);
  assert.equal(byName.claude_result.annotations?.readOnlyHint, true);
  assert.equal(byName.claude_list.annotations?.readOnlyHint, true);
  assert.equal(byName.claude_stop.annotations?.destructiveHint, true);
  assert.equal(byName.claude_code.annotations, undefined);
});

test("claude_code returns the mock output for a fast run", async () => {
  const { echo } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: echo });
  try {
    const result = await call(handle, "claude_code", { prompt: "hello world" });
    assert.ok(!isErr(result));
    assert.match(result.content[0].text, /^MOCK:hello world\|ARGS:/);
  } finally {
    stopAll();
  }
});

test("claude_code hands off to a job when the run outlasts syncWaitMs", async () => {
  const { sleeper } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: sleeper, syncWaitMs: 300 });
  try {
    const result = await call(handle, "claude_code", { prompt: "long task" });
    const body = payload(result);
    assert.equal(body.state, "running");
    assert.match(String(body.note), /claude_status/);
    const jobId = String(body.jobId);

    const stopped = await call(handle, "claude_stop", { jobId });
    assert.equal(payload(stopped).state, "stopped");

    const status = await call(handle, "claude_status", { jobId });
    assert.equal(payload(status).state, "stopped");

    const final = await call(handle, "claude_result", { jobId });
    assert.ok(isErr(final));
    assert.match(final.content[0].text, /stopped/);
  } finally {
    stopAll();
  }
});

test("async flow: start -> status(done) -> result -> list", async () => {
  const { echo } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: echo });
  try {
    const started = payload(await call(handle, "claude_start", { prompt: "quick", label: "quick job" }));
    assert.equal(started.state, "running");
    const jobId = String(started.jobId);
    assert.match(jobId, /^j-/);

    const status = payload(await call(handle, "claude_status", { jobId, waitSeconds: 5 }));
    assert.equal(status.state, "done");
    assert.equal(status.exitCode, 0);
    assert.ok((status.outputBytes as number) > 0);
    assert.match(String(status.outputTail), /^MOCK:quick\|/);

    const final = await call(handle, "claude_result", { jobId });
    assert.ok(!isErr(final));
    assert.match(final.content[0].text, /^MOCK:quick\|/);

    const list = payload(await call(handle, "claude_list", {}));
    const entry = (list.jobs as Array<Record<string, unknown>>).find((j) => j.jobId === jobId);
    assert.ok(entry, "finished job appears in claude_list");
    assert.equal(entry.label, "quick job");
    assert.equal(entry.state, "done");
  } finally {
    stopAll();
  }
});

test("failed runs surface stderr and exit code", async () => {
  const { failer } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: failer });
  try {
    const started = payload(await call(handle, "claude_start", { prompt: "will fail" }));
    const jobId = String(started.jobId);
    const status = payload(await call(handle, "claude_status", { jobId, waitSeconds: 5 }));
    assert.equal(status.state, "failed");
    assert.equal(status.exitCode, 3);
    assert.equal(status.stderrTail, "boom\n");

    const final = await call(handle, "claude_result", { jobId });
    assert.ok(isErr(final));
    assert.match(final.content[0].text, /boom/);
    assert.match(final.content[0].text, /exited with code 3/);
  } finally {
    stopAll();
  }
});

test("missing workFolder is an error, not a silent fallback", async () => {
  const { echo } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: echo });
  try {
    const result = await call(handle, "claude_start", { prompt: "x", workFolder: "/nonexistent-tcm-xyz" });
    assert.ok(isErr(result));
    assert.match(result.content[0].text, /does not exist/);
  } finally {
    stopAll();
  }
});

test("schema violations return invalid params", async () => {
  const { echo } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: echo });
  try {
    const noPrompt = await raw(1, "tools/call", { name: "claude_start", arguments: {} }, handle);
    assert.equal(noPrompt?.error?.code, -32602);
    const badWait = await raw(2, "tools/call", { name: "claude_status", arguments: { jobId: "j-x-aabbcc", waitSeconds: 5000 } }, handle);
    assert.equal(badWait?.error?.code, -32602);
    const unknown = await call(handle, "claude_frobnicate", {});
    assert.ok(isErr(unknown));
    const traversal = await call(handle, "claude_status", { jobId: "../../etc" });
    assert.ok(isErr(traversal));
  } finally {
    stopAll();
  }
});

test("concurrent running jobs are capped", async () => {
  const { sleeper } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: sleeper, maxRunningJobs: 1 });
  try {
    const first = payload(await call(handle, "claude_start", { prompt: "one" }));
    const second = await call(handle, "claude_start", { prompt: "two" });
    assert.ok(isErr(second));
    assert.match(second.content[0].text, /cap/);
    await call(handle, "claude_stop", { jobId: first.jobId });
    const third = await call(handle, "claude_start", { prompt: "three" });
    assert.ok(!isErr(third));
  } finally {
    stopAll();
  }
});

test("timeoutSeconds kills the run and marks the job timed out", async () => {
  const { sleeper } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: sleeper });
  try {
    const started = payload(await call(handle, "claude_start", { prompt: "slow", timeoutSeconds: 1 }));
    const jobId = String(started.jobId);
    const status = payload(await call(handle, "claude_status", { jobId, waitSeconds: 5 }));
    assert.equal(status.state, "timeout");
    const final = await call(handle, "claude_result", { jobId });
    assert.ok(isErr(final));
  } finally {
    stopAll();
  }
});

test("a new handler reattaches to running jobs from the same state dir", async () => {
  const { sleeper } = mockSetup(tmpDir());
  const first = newHandler({ cli: sleeper, maxRunningJobs: 4 });
  const started = payload(await call(first.handle, "claude_start", { prompt: "survives", label: "orphan-check" }));
  const jobId = String(started.jobId);

  // Simulate a server restart: brand-new handler over the same state dir.
  const second = createHandler({
    stateDir: first.stateDir,
    cliPath: sleeper,
    syncWaitMs: 300,
    killGraceMs: 300,
  });
  try {
    const status = payload(await call(second.handle, "claude_status", { jobId }));
    assert.equal(status.state, "running", "live orphan process is reattached as running");

    const stopped = await call(second.handle, "claude_stop", { jobId });
    assert.equal(payload(stopped).state, "stopped");
  } finally {
    second.stopAll();
    first.stopAll();
  }
});

test("a job that finished while the server was away is recovered from the exit file", async () => {
  const { echo } = mockSetup(tmpDir());
  const stateDir = path.join(tmpDir(), "state");
  const id = makeJobId();
  const dir = path.join(stateDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const meta: JobMeta = {
    id,
    label: "posthumous",
    state: "running",
    workFolder: "/tmp",
    startedAt: new Date().toISOString(),
    deadline: Date.now() + 60_000,
  };
  writeMetaAtomic(dir, meta);
  fs.writeFileSync(path.join(dir, "output.txt"), "RECOVERED-TEXT");
  fs.writeFileSync(path.join(dir, "exit"), "0");

  const { handle, stopAll } = createHandler({ stateDir, cliPath: echo, syncWaitMs: 300, killGraceMs: 300 });
  try {
    const status = payload(await call(handle, "claude_status", { jobId: id }));
    assert.equal(status.state, "done");
    assert.equal(status.exitCode, 0);

    const final = await call(handle, "claude_result", { jobId: id });
    assert.equal(final.content[0].text, "RECOVERED-TEXT");
  } finally {
    stopAll();
  }
});

test("a job whose process died without an exit file is interrupted", async () => {
  const { echo } = mockSetup(tmpDir());
  const stateDir = path.join(tmpDir(), "state");
  const id = makeJobId();
  const dir = path.join(stateDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const { pid } = spawnSync("true", { shell: false });
  const meta: JobMeta = {
    id,
    state: "running",
    workFolder: "/tmp",
    pid: pid!,
    startedAt: new Date().toISOString(),
    deadline: Date.now() + 60_000,
  };
  writeMetaAtomic(dir, meta);
  fs.writeFileSync(path.join(dir, "output.txt"), "partial output");

  const { handle, stopAll } = createHandler({ stateDir, cliPath: echo, syncWaitMs: 300, killGraceMs: 300 });
  try {
    const status = payload(await call(handle, "claude_status", { jobId: id }));
    assert.equal(status.state, "interrupted");
    const final = await call(handle, "claude_result", { jobId: id });
    assert.ok(isErr(final));
    assert.match(final.content[0].text, /partial output/);
  } finally {
    stopAll();
  }
});

test("default permissions are the deny-by-default reviewer set", async () => {
  const { echo } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: echo });
  try {
    const started = payload(await call(handle, "claude_start", { prompt: "review pls", label: "perm-default" }));
    assert.equal(started.permissionMode, "allowlist");
    assert.match(String(started.permissionNote), /deny-by-default/);
    const jobId = String(started.jobId);
    const status = payload(await call(handle, "claude_status", { jobId, waitSeconds: 5 }));
    assert.equal(status.permissionMode, "allowlist");
    assert.ok(Array.isArray(status.allowedTools));
    const args = String(status.outputTail);
    assert.ok(args.includes("--permission-mode dontAsk"), "dontAsk mode set");
    assert.ok(args.includes("--permission-prompts none"), "prompts auto-denied");
    assert.ok(args.includes("--allowedTools"), "allowlist passed");
    assert.ok(args.includes("Bash(rg *)"), "reviewer rules present");
    assert.ok(args.includes("npm run typecheck"), "gate commands allowed");
    assert.ok(!args.includes("--dangerously-skip-permissions"), "no bypass flag");
  } finally {
    stopAll();
  }
});

test("dangerouslySkipPermissions is an explicit opt-in", async () => {
  const { echo } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: echo });
  try {
    const started = payload(await call(handle, "claude_start", { prompt: "full access", dangerouslySkipPermissions: true }));
    assert.equal(started.permissionMode, "bypass");
    const jobId = String(started.jobId);
    const status = payload(await call(handle, "claude_status", { jobId, waitSeconds: 5 }));
    assert.equal(status.permissionMode, "bypass");
    const args = String(status.outputTail);
    assert.ok(args.includes("--dangerously-skip-permissions"));
    assert.ok(!args.includes("--allowedTools"));
    assert.ok(!args.includes("--permission-mode"));
  } finally {
    stopAll();
  }
});

test("allowedTools overrides the default set exactly", async () => {
  const { echo } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: echo });
  try {
    const started = payload(
      await call(handle, "claude_start", { prompt: "scoped", allowedTools: ["Read", "Bash(foo *)"] }),
    );
    const jobId = String(started.jobId);
    const status = payload(await call(handle, "claude_status", { jobId, waitSeconds: 5 }));
    const args = String(status.outputTail);
    assert.ok(args.includes("--allowedTools Read Bash(foo *)"));
    assert.ok(!args.includes("Bash(rg *)"), "default set not merged in");
    assert.ok(!args.includes("--dangerously-skip-permissions"));
    const final = await call(handle, "claude_result", { jobId });
    assert.ok(final.content[0].text.includes("--allowedTools Read Bash(foo *) -p scoped"));
  } finally {
    stopAll();
  }
});

test("permission parameter validation", async () => {
  const { echo } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: echo });
  try {
    const empty = await raw(1, "tools/call", { name: "claude_start", arguments: { prompt: "x", allowedTools: [] } }, handle);
    assert.equal(empty?.error?.code, -32602);
    const both = await raw(
      2,
      "tools/call",
      { name: "claude_start", arguments: { prompt: "x", allowedTools: ["Read"], dangerouslySkipPermissions: true } },
      handle,
    );
    assert.equal(both?.error?.code, -32602);
    const wrongType = await raw(
      3,
      "tools/call",
      { name: "claude_code", arguments: { prompt: "x", dangerouslySkipPermissions: "yes" } },
      handle,
    );
    assert.equal(wrongType?.error?.code, -32602);
  } finally {
    stopAll();
  }
});

test("claude_code still returns output for a run that failed mid-flight", async () => {
  const { failer } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: failer, syncWaitMs: 3000 });
  try {
    const result = await call(handle, "claude_code", { prompt: "boom please" });
    assert.ok(isErr(result));
    assert.match(result.content[0].text, /boom/);
  } finally {
    stopAll();
  }
});

test("initialize and ping work through the standard dispatch", async () => {
  const { handle, stopAll } = newHandler({ cli: "/bin/true" });
  try {
    const init = await raw(1, "initialize", { protocolVersion: "2025-06-18" }, handle);
    assert.equal((init?.result as { serverInfo: { name: string } }).serverInfo.name, SERVER_INFO.name);
    const ping = await raw(2, "ping", {}, handle);
    assert.deepEqual(ping?.result, {});
  } finally {
    stopAll();
  }
});

// A status call the way pi makes it: with a progress token in params._meta, and a notify sink for the server's notifications.
async function callWithProgress(handle: RpcHandler, name: string, args: unknown, notes: Array<Record<string, unknown>>): Promise<ToolResult> {
  const response = await handleRpcMessage(
    JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args, _meta: { progressToken: 7 } } }),
    handle,
    SERVER_INFO,
    (message) => notes.push(message),
  );
  assert.ok(response?.result, `no result for ${name}`);
  return response.result as ToolResult;
}

test("claude_status waits past 20s for a client that sent a progress token, reporting progress meanwhile, and returns when the job ends", async () => {
  const base = tmpDir();
  const slow = writeMock(base, "slow-cli", "sleep 1.5; echo finished");
  const { handle, stopAll } = newHandler({ cli: slow, progressIntervalMs: 200 });
  try {
    const { jobId } = payload(await call(handle, "claude_start", { prompt: "go" }));
    const notes: Array<Record<string, unknown>> = [];
    const started = Date.now();
    const status = payload(await callWithProgress(handle, "claude_status", { jobId, waitSeconds: 600 }, notes));
    assert.ok(Date.now() - started < 10_000, "it answered when the job ended, not after the full wait");
    assert.equal(status.state, "done");
    assert.match(String(status.outputTail), /finished/, "an ended job carries its output tail");
    assert.ok(notes.length >= 2, `progress was reported while waiting (${notes.length} notifications)`);
    const first = notes[0] as { method: string; params: { progressToken: unknown; progress: number; message: string } };
    assert.equal(first.method, "notifications/progress");
    assert.equal(first.params.progressToken, 7);
    assert.match(first.params.message, /still running/);
    const progress = notes.map((n) => (n.params as { progress: number }).progress);
    assert.deepEqual(progress, [...progress].sort((a, b) => a - b), "progress never goes down");
  } finally {
    stopAll();
  }
});

test("claude_status leaves the output tail out while the job runs unless asked, and caps the wait for a client without a progress token", async () => {
  const { sleeper } = mockSetup(tmpDir());
  const { handle, stopAll } = newHandler({ cli: sleeper });
  try {
    const { jobId } = payload(await call(handle, "claude_start", { prompt: "slow" }));
    const quiet = payload(await call(handle, "claude_status", { jobId }));
    assert.equal(quiet.state, "running");
    assert.equal("outputTail" in quiet, false, "a running job's poll carries no tail");
    assert.equal(typeof quiet.outputBytes, "number");
    const asked = payload(await call(handle, "claude_status", { jobId, tail: true }));
    assert.equal("outputTail" in asked, true);
    const badTail = await raw(3, "tools/call", { name: "claude_status", arguments: { jobId, tail: "yes" } }, handle);
    assert.equal(badTail?.error?.code, -32602);
    // no progress token: a long wait is cut to 20s, and the answer says so (timed with a stop so the test stays short)
    setTimeout(() => {
      void call(handle, "claude_stop", { jobId });
    }, 300);
    const capped = payload(await call(handle, "claude_status", { jobId, waitSeconds: 600 }));
    assert.notEqual(capped.state, "running");
    const again = payload(await call(handle, "claude_status", { jobId, waitSeconds: 600 }));
    assert.match(String(again.note), /capped at 20s/);
  } finally {
    stopAll();
  }
});
