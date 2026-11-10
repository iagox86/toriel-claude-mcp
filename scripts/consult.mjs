// End-to-end validation driver: spawn the server over stdio, start a long
// claude job, long-poll it, fetch the result. Usage:
//   node scripts/consult.mjs [short]
// With "short", runs a sync claude_code call instead of the async consult.

import { spawn } from "node:child_process";

const proc = spawn("node", [new URL("../src/index.ts", import.meta.url).pathname], {
  stdio: ["pipe", "pipe", "inherit"],
});
proc.on("exit", (code) => process.exitCode ?? (process.exitCode = code === 0 ? 0 : 1));

let buffer = "";
const pending = new Map();
let nextId = 1;
proc.stdout.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line === "") continue;
    const message = JSON.parse(line);
    if (message.id !== undefined && message.id !== null && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  }
});

function rpc(method, params) {
  return new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function callTool(name, args) {
  const response = await rpc("tools/call", { name, arguments: args });
  if (response.error) {
    throw new Error(`${name} RPC error: ${JSON.stringify(response.error)}`);
  }
  return response.result;
}

const mode = process.argv[2];
const short = mode === "short";
const t0 = Date.now();
const elapsed = () => `${Math.round((Date.now() - t0) / 1000)}s`;

const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
console.log("initialize:", init.result.serverInfo.name, init.result.serverInfo.version);
proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

if (mode === "perm") {
  const result = await callTool("claude_code", {
    prompt:
      'Work folder contains a git repo. Do these four things in order: 1) Read the file /tmp/tcm-perm-read.txt with Read. 2) Run "git status" via Bash. 3) Run "touch /tmp/tcm-perm-live" via Bash. 4) Create the file /tmp/tcm-perm-live2 with Write. Then reply with exactly four lines: line 1 the exact content of the file you read, line 2 the git branch name from git status, line 3 DONE or DENIED for the touch, line 4 DONE or DENIED for the Write.',
  });
  console.log(`perm probe finished at ${elapsed()}, isError=${result.isError ?? false}`);
  console.log(result.content[0].text);
  proc.kill("SIGTERM");
  process.exit(0);
}

if (short) {
  const result = await callTool("claude_code", {
    prompt: "Reply with exactly: pong",
  });
  console.log(`claude_code finished at ${elapsed()}:`, JSON.stringify(result.content[0].text));
  proc.kill("SIGTERM");
  process.exit(0);
}

const consult = `You are being consulted on a design. Work folder is a checkout of "toriel", a daemon + terminal controller that hosts pi (coding agent) sessions. Read ALL of these IN FULL before answering: docs/file-handling-proposal.md, docs/design.md, docs/reference.md, README.md, AGENTS.md, and skim src/shared.ts. Then answer these 6 questions in depth - for EACH question quote at least one short verbatim snippet (1-3 lines) with its file path as evidence, and reason about at least two alternatives before concluding. This is analysis only: do NOT modify any files. Take the space you need; a thorough 400+ word answer per question is expected.

1. Ownership model: how does the proposal assign ownership of files opened by scoped agents, and at which specific points does that model break down when a file watcher is involved? Consider concurrent sessions and renamed files explicitly.
2. Freshness tracking: how is staleness detected, and what failure modes appear when tool overrides change which process reads or writes a file mid-session? Enumerate at least four distinct failure modes with concrete scenarios.
3. Scoped agents: what is the minimal MCP surface the proposal needs for scoped agents, and what should be denied by construction rather than by policy? Compare "deny by default with explicit grants" against "allow with audits" on at least three axes.
4. Escape hatches: under a future deny-bash-globally regime, what are ALL the current escape hatches a session could use to run arbitrary code (MCP servers, extensions, skills, tool indirection), and for each one state whether it is enforceable to contain today, and how.
5. Daemon vs controller: which responsibilities belong in the daemon rather than the controller per docs/design.md, and why would putting them in the controller be wrong (protocol, lifecycle, or trust reasons)? Cover at least: pi child ownership, job scheduling, state files, and secret handling.
6. Verdict: name the single riskiest part of the current file-handling design and give a concrete, minimal change that reduces that risk without redesigning the whole proposal. Then list the two next-riskiest as runners-up with one-line justifications.

Answer as a numbered list matching the questions, with a short verdict paragraph at the end.`;

const started = JSON.parse((await callTool("claude_start", {
  prompt: consult,
  workFolder: "/home/ron/projects/toriel",
  label: "design consult (6 questions)",
  timeoutSeconds: 1800,
})).content[0].text);
console.log(`started jobId=${started.jobId} at ${elapsed()}`);

let status;
for (;;) {
  const statusResult = JSON.parse((await callTool("claude_status", { jobId: started.jobId, waitSeconds: 20 })).content[0].text);
  status = statusResult;
  console.log(`poll @${elapsed()}: state=${status.state} outputBytes=${status.outputBytes} elapsed=${status.elapsedSeconds}s remaining=${status.secondsRemaining}s`);
  if (status.state !== "running") break;
}

console.log(`final state=${status.state} after ${elapsed()}`);
if (status.state === "done" && status.exitCode === 0) {
  const final = (await callTool("claude_result", { jobId: started.jobId })).content[0].text;
  console.log(`result length: ${final.length} chars`);
  console.log("--- first 600 chars ---");
  console.log(final.slice(0, 600));
  console.log("--- last 300 chars ---");
  console.log(final.slice(-300));
} else {
  console.log("NOT DONE:", JSON.stringify(status, null, 2));
  process.exitCode = 1;
}
proc.kill("SIGTERM");
