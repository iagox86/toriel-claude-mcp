# toriel-claude-mcp

MCP stdio server wrapping the Claude Code CLI for pi sessions: a synchronous
tool for short calls and asynchronous job tools for long ones. Zero
dependencies. From a checkout it runs `src/` as TypeScript directly under node
(>= 22.18); an installed copy runs `dist/`, the same code as plain JavaScript
(see Development).

## Why

The previous server (@steipete/claude-code-mcp) is one-shot synchronous: pi's
MCP client caps each request at its configured timeout (60s default), so any
Claude task that ran longer than a minute died with the result lost. This
server runs the same CLI invocation (`claude --dangerously-skip-permissions
-p <prompt>`, cwd = workFolder) but adds a job layer: start a run, get a
jobId at once, long-poll for status, fetch the full result whenever it
finishes. No pi-side timeout can kill the underlying run.

## Config (pi `~/.pi/agent/mcp.json`)

```json
"claude-code": {
  "command": "node",
  "args": ["~/projects/toriel-claude-mcp/src/index.ts"],
  "timeout": 120,
  "description": "Claude Code delegation: sync for short calls, async jobs (start/status/result/stop) for long ones"
}
```

`timeout` is pi's per-request cap in seconds and only bounds individual tool
calls (sync runs and status waits); a background job keeps running no
matter what happens to the session or the server. A `claude_status` wait can
run far longer than it: while waiting, the server sends
`notifications/progress` every 15s, and pi's client re-arms its request
timeout on each one. A client that sends no progress token is capped at 20s
per wait.

## Tools

| tool | purpose |
| --- | --- |
| `claude_code` | synchronous run; waits up to 50s, then hands off (`{jobId, state: "running"}`) so callers that ignore the async tools still survive |
| `claude_start` | spawn a background job, returns `{jobId}` immediately; `label` and `timeoutSeconds` (default 1800, max 7200) optional |
| `claude_status` | wait for a job (`waitSeconds` 0-1800, 600 recommended; returns as soon as it ends): state, elapsed/remaining, output size, and the last 2KB of output once it has ended (`tail: true` for it while running) |
| `claude_result` | full final output of a finished job (2MB cap); errors while still running |
| `claude_stop` | SIGTERM the job's process group, SIGKILL after a grace period |
| `claude_list` | recent jobs, newest first - recovers jobIds after context loss |

Recommended loop for anything that could take more than ~45 seconds:

```
claude_start -> claude_status({jobId, waitSeconds: 600}) -> claude_result({jobId})
```

One `claude_status` call usually covers a whole review; repeat it only if it
comes back still `running`. Each call is a model turn that re-sends the
conversation, so a few long waits are much cheaper than many short polls.

## Job states

`running` | `done` | `failed` | `timeout` | `stopped` | `interrupted`

Each job is a directory under the job store holding `request.json`,
`meta.json`, `output.txt`, `stderr.txt` and `exit` (the CLI's exit code,
written by the wrapper shell). Directories are created 0700: prompts and
output may contain secrets.

## Restart behavior

Jobs live on disk, so results survive server restarts. On the next status
call a "running" job found on disk is reconciled against evidence:

- `exit` file present -> real outcome (`done`/`failed` with that code);
- pid alive -> still running, timer re-armed from the stored deadline;
- pid dead, no exit file -> `interrupted`, output written so far preserved.

Children are spawned detached in their own process group; a clean server exit
(SIGTERM/SIGINT/stdin close) SIGTERMs them, but a hard kill (SIGKILL, power
loss) leaves them running to finish and record their exit code.

## Environment

- `TORIEL_CLAUDE_MCP_STATE_DIR` - job store directory (default:
  `$XDG_STATE_HOME/toriel-claude-mcp/jobs`, i.e. `~/.local/state/...`).
- `TORIEL_CLAUDE_MCP_CLI` - absolute path to the claude CLI (default:
  `~/.claude/local/claude`, then `claude` on PATH).

Finished jobs are pruned after 7 days on startup. At most 8 jobs run at once;
`claude_start` errors beyond that.

## Permissions

Runs are deny-by-default. Without extra arguments the CLI is invoked with
`--permission-mode dontAsk --permission-prompts none` (anything that would
prompt is auto-denied - verified on CLI 2.1.319) plus this allowlist, the
built-in reviewer set:

- `Read`, `Grep`, `Glob`, `TodoWrite`
- read-only git: `Bash(git status)`, `Bash(git diff *)`, `Bash(git log *)`,
  `Bash(git show *)`, `Bash(git blame *)`, `Bash(git grep *)`
- `Bash(rg *)`, `Bash(ls *)`
- the test gates: `Bash(npm test)`, `Bash(npm run typecheck)`, `Bash(npm run lint)`

Both tools accept:

- `allowedTools: string[]` - replaces the default set entirely (claude
  permission rules, space-`*` means prefix match, e.g. `"Bash(git diff *)"`).
- `dangerouslySkipPermissions: true` - the old behavior: `--dangerously-skip-permissions`,
  all checks off. **Strongly discouraged**: prefer narrowing `allowedTools`, or
  rewording the task read-only. Use only when no allowlist can make the task
  work, ideally with explicit user approval; the run can then edit files and
  reach your credentials (MCP tokens, auth files).

The effective set is recorded in the job's `request.json`, reported by
`claude_start` (as `permissionMode`/`allowedTools`) and included in every
`claude_status` snapshot. This is CLI-level enforcement - the same rules
claude would apply interactively - but bash commands still execute arbitrary
code once allowed (e.g. `npm test` runs package.json scripts), so it bounds
what the model may attempt, not what an allowed command can itself do. The
bwrap sandbox profiles in Vikunja ticket 154 remain the designed (unbuilt)
next layer.

## Security notes

- The reviewer set is deliberately read-only-ish; word review/analysis tasks
  as read-only anyway, and widen `allowedTools` only when a task needs it.
  `dangerouslySkipPermissions` is a last resort - the tool descriptions and
  the bypass status read-back say so to the model at call time.
- Trusted-session tool by design (Vikunja ticket 154 scope note): the
  endgame is denying bash globally and routing delegation through MCP
  surfaces; agent-facing use would need a sanitized oracle bridge first.
- The prompt travels as an argv element to `/bin/sh -c`; it is quoted, never
  interpolated into the script.

## Development

```sh
npm test          # node --test, uses mock CLIs, no network
npm run build     # rewrite dist/ from src/ (do this after changing src/)
tsc -p .          # typecheck (node_modules symlinked from toriel)
node scripts/consult.mjs short   # live sync check against the real CLI
node scripts/consult.mjs perm    # live default-permissions probe (allow/deny)
node scripts/consult.mjs         # live long-job check (minutes, real CLI)
```

`dist/` is the same code as plain JavaScript, committed, for a copy installed under
`node_modules` (toriel installs this server as a dependency): node refuses to strip
types from any file there (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so an
installed copy runs `dist/index.js`. After changing `src/`, run `npm run build`;
`test/dist.test.ts` fails when `dist/` is stale, and runs the built server from a
path under `node_modules`.
