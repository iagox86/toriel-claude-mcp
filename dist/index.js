/* generated from src/index.ts by scripts/build.mjs: do not edit; npm run build */ // toriel-claude-mcp entry point: stdio MCP server wrapping the claude CLI.
// Environment:
//   TORIEL_CLAUDE_MCP_STATE_DIR  override the job store directory
//                                (default: $XDG_STATE_HOME/toriel-claude-mcp/jobs)
//   TORIEL_CLAUDE_MCP_CLI        absolute path to the claude CLI
//                                (default: ~/.claude/local/claude, then PATH)

import { resolveCli } from "./claude.js";
import { defaultStateDir } from "./jobs.js";
import { serve,                 } from "./protocol.js";
import { createHandler } from "./server.js";

const SERVER_INFO             = { name: "toriel-claude-mcp", version: "0.1.0" };

function printHelp()       {
  process.stderr.write(
    "usage: node src/index.ts [--help]\n\n" +
      "MCP stdio server wrapping the Claude Code CLI:\n" +
      "  claude_code   synchronous run, hands off to a job after 50s\n" +
      "  claude_start  start a background job, returns the jobId at once\n" +
      "  claude_status long-poll a job (output tail, state, timing)\n" +
      "  claude_result full final output of a finished job\n" +
      "  claude_stop   kill a running job (process group)\n" +
      "  claude_list   recent jobs (recover jobIds after a restart)\n\n" +
      `Job store: ${defaultStateDir()}\n` +
      "  TORIEL_CLAUDE_MCP_STATE_DIR overrides it; TORIEL_CLAUDE_MCP_CLI pins the CLI path.\n",
  );
}

async function main()                {
  if (process.argv.slice(2).includes("--help") || process.argv.slice(2).includes("-h")) {
    printHelp();
    return;
  }
  // Fail fast with a clear message instead of erroring inside the first call.
  resolveCli();

  const { handle, stopAll } = createHandler({});
  await serve(process.stdin, process.stdout, handle, SERVER_INFO);
  shutdown("stdin closed", stopAll);
}

// Deliberate exits take the children down (SIGTERM the process groups, then
// SIGKILL stragglers). A hard kill (SIGKILL/power loss) leaves them running;
// their exit files let the next startup reconcile the real outcomes.
let shuttingDown = false;
let stopRunningChildren                          ;

function shutdown(reason        , stopAll             )       {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  stopRunningChildren = stopAll;
  process.stderr.write(`toriel-claude-mcp: shutting down (${reason})\n`);
  stopRunningChildren?.();
  setTimeout(() => {
    stopRunningChildren?.();
    process.exit(0);
  }, 1500);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

main().catch((err         ) => {
  process.stderr.write(`toriel-claude-mcp: ${String(err)}\n`);
  process.exit(1);
});
