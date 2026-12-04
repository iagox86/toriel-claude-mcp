/* generated from src/claude.ts by scripts/build.mjs: do not edit; npm run build */ // Locating and running the claude CLI, and stopping it safely.
// The CLI is spawned detached (its own process group) through /bin/sh so the
// group can be killed whole - the CLI spawns subprocesses of its own - and so
// the exit code lands in a file even when this server dies mid-run.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn,                   } from "node:child_process";
import { procStarttime } from "./jobs.js";

export const SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions";

// Default permission set when a call does not pass allowedTools: a
// reviewer/consult profile. Read-only file tools, read-only git, grep, and
// running the test gates. Everything else that would prompt is denied by
// --permission-mode dontAsk (verified on CLI 2.1.319: mutating bash, Write
// and network commands are denied; trivially-safe reads like whoami are
// auto-allowed by the mode itself).
export const DEFAULT_ALLOWED_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "TodoWrite",
  "Bash(git status)",
  "Bash(git diff *)",
  "Bash(git log *)",
  "Bash(git show *)",
  "Bash(git blame *)",
  "Bash(git grep *)",
  "Bash(rg *)",
  "Bash(ls *)",
  "Bash(npm test)",
  "Bash(npm run typecheck)",
  "Bash(npm run lint)",
];

                                   
                          
                              
 

// The claude argv for one run. Deny-by-default unless bypass is requested:
// dontAsk denies anything that would prompt (nobody is listening in -p mode),
// --allowedTools carves out exactly the permitted set.
export function buildClaudeArgs(opts                                       )           {
  if (opts.bypassPermissions) {
    return [SKIP_PERMISSIONS_FLAG, "-p", opts.prompt];
  }
  const rules = opts.allowedTools ?? DEFAULT_ALLOWED_TOOLS;
  return ["--permission-mode", "dontAsk", "--permission-prompts", "none", "--allowedTools", ...rules, "-p", opts.prompt];
}

// The wrapper: run the CLI with the caller's flags (args 3..N, where the
// prompt is always the final argument), then record the exit code. sh itself
// is killed by group signals on stop/timeout, so the exit file is missing for
// deliberate kills - that distinction is recorded in meta.json instead.
const WRAPPER_SCRIPT = 'cli="$1"; exitf="$2"; shift 2; "$cli" "$@"; code=$?; printf %s "$code" > "$exitf"';

                              
                  
                                   
 

export function resolveCli()              {
  const fromEnv = process.env.TORIEL_CLAUDE_MCP_CLI;
  if (fromEnv) {
    if (!path.isAbsolute(fromEnv) || !isExecutable(fromEnv)) {
      throw new Error(
        `TORIEL_CLAUDE_MCP_CLI is set to ${fromEnv} but that is not an executable absolute path`,
      );
    }
    return { cliPath: fromEnv, source: "env" };
  }
  const local = path.join(os.homedir(), ".claude", "local", "claude");
  if (isExecutable(local)) {
    return { cliPath: local, source: "local" };
  }
  const onPath = findInPath("claude");
  if (onPath) {
    return { cliPath: onPath, source: "path" };
  }
  throw new Error(
    "claude CLI not found: looked at ~/.claude/local/claude and PATH. Install the CLI or set TORIEL_CLAUDE_MCP_CLI to its absolute path",
  );
}

function isExecutable(filePath        )          {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(name        )                     {
  const dirs = (process.env.PATH ?? "").split(":").filter((dir) => dir !== "");
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

                             
                      
              
                    
 

export function spawnJob(opts   
                  
                                                                                
                     
                     
                                                                             
                                
 )             {
  const exitFile = path.join(opts.jobDirPath, "exit");
  const outFd = fs.openSync(path.join(opts.jobDirPath, "output.txt"), "a", 0o600);
  const errFd = fs.openSync(path.join(opts.jobDirPath, "stderr.txt"), "a", 0o600);
  const child = spawn(
    "/bin/sh",
    // argv after the script: "sh" becomes $0, so the CLI is $1, the exit file
    // $2, and $3.. the CLI argv (permission flags, then -p and the prompt).
    ["-c", WRAPPER_SCRIPT, "sh", opts.cliPath, exitFile, ...opts.claudeArgs],
    {
      cwd: opts.workFolder,
      detached: true, // own process group: group-kill reaches CLI subprocesses
      stdio: ["ignore", outFd, errFd],
    },
  );
  const closeFds = () => {
    try {
      fs.closeSync(outFd);
    } catch {
      // already closed
    }
    try {
      fs.closeSync(errFd);
    } catch {
      // already closed
    }
  };
  child.on("spawn", closeFds);
  child.on("error", (err) => {
    closeFds();
    opts.onError(err);
  });
  child.on("exit", (exitCode, signal) => opts.onExit({ exitCode, signal }));
  const pid = child.pid ?? -1;
  return { child, pid, pidStart: pid > 0 ? procStarttime(pid) : undefined };
}

// Signal the whole process group (pid == pgid because of detached:true).
// Falls back to the single pid when the group is already gone.
export function groupKill(pid        , signal                )          {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    if ((err                         ).code === "ESRCH") {
      return false;
    }
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}
