/* generated from src/jobs.ts by scripts/build.mjs: do not edit; npm run build */ // Job store: on-disk layout, liveness checks, state reconciliation.
// Each job is a directory under <stateDir>/jobs/<id>/ holding:
//   request.json  the original request (record, not read back for logic)
//   meta.json     job state, written atomically on every transition
//   output.txt    claude stdout, streamed by the child
//   stderr.txt    claude stderr, streamed by the child
//   exit          exit code, written by the wrapper shell after the CLI exits
// The exit file lets a restarted server recover the real outcome of a job it
// no longer has a ChildProcess for (the child survives a server kill).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

                                                                                             

                          
             
                 
                  
                     
               
                                                                            
                                     
                   
                                                          
                    
                  
                                                                        
                                                                                   
 

export const TAIL_BYTES = 2000;
export const STDERR_TAIL_BYTES = 1000;

const JOB_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function defaultStateDir()         {
  const base = process.env.TORIEL_CLAUDE_MCP_STATE_DIR;
  if (base) {
    return base;
  }
  const xdg = process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state");
  return path.join(xdg, "toriel-claude-mcp", "jobs");
}

export function makeJobId(now         = Date.now())         {
  const rand = Math.floor(Math.random() * 0x1000000)
    .toString(16)
    .padStart(6, "0");
  return `j-${now.toString(36)}-${rand}`;
}

export function isValidJobId(id        )          {
  return JOB_ID_RE.test(id);
}

export function jobDir(stateDir        , id        )         {
  if (!isValidJobId(id)) {
    throw new Error(`invalid job id: ${JSON.stringify(id)}`);
  }
  return path.join(stateDir, id);
}

export function writeMetaAtomic(dir        , meta         )       {
  const tmp = path.join(dir, `meta.json.tmp-${process.pid}-${Math.floor(Math.random() * 1e6)}`);
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, "meta.json"));
}

export function readMeta(dir        )                 {
  try {
    const raw = fs.readFileSync(path.join(dir, "meta.json"), "utf8");
    const meta = JSON.parse(raw)           ;
    if (typeof meta?.id !== "string" || typeof meta?.state !== "string") {
      return null;
    }
    return meta;
  } catch {
    return null;
  }
}

export function readExitCode(dir        )                {
  try {
    const raw = fs.readFileSync(path.join(dir, "exit"), "utf8").trim();
    const code = Number.parseInt(raw, 10);
    return Number.isInteger(code) ? code : null;
  } catch {
    return null;
  }
}

// /proc/<pid>/stat field 22 (starttime). The comm field may contain spaces
// and parens, so parse everything after the last ')'.
export function procStarttime(pid        )                     {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const afterComm = stat.slice(stat.lastIndexOf(")") + 2);
    const fields = afterComm.split(" ");
    // fields[0] is state (field 3); field N is fields[N - 3].
    return fields[22 - 3];
  } catch {
    return undefined;
  }
}

export function pidAlive(pid        , pidStart         )          {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0); // EPERM means alive but owned by someone else
  } catch (err) {
    return (err                         ).code === "EPERM";
  }
  const current = procStarttime(pid);
  if (pidStart !== undefined && current !== undefined) {
    return current === pidStart;
  }
  return true;
}

// Last `bytes` of a file, decoded lossily so a cut multibyte sequence cannot
// crash anything; a leading replacement char marks the cut.
export function tailFile(filePath        , bytes        )                                 {
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    if (size === 0) {
      return { tail: "", size };
    }
    const start = Math.max(0, size - bytes);
    const fd = fs.openSync(filePath, "r");
    try {
      const length = size - start;
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, start);
      let tail = buf.toString("utf8");
      if (start > 0 && tail.startsWith("\uFFFD")) {
        tail = tail.slice(1);
      }
      return { tail, size };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { tail: "", size: 0 };
  }
}

export function listJobs(stateDir        )            {
  let entries          ;
  try {
    entries = fs.readdirSync(stateDir);
  } catch {
    return [];
  }
  const metas            = [];
  for (const entry of entries) {
    if (!isValidJobId(entry)) {
      continue;
    }
    const meta = readMeta(path.join(stateDir, entry));
    if (meta) {
      metas.push(meta);
    }
  }
  metas.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  return metas;
}

// For a job whose meta says "running" but whose ChildProcess is unknown to
// this process (server restarted): decide the real state from disk evidence.
// Returns the updated meta; the caller decides whether to persist it.
export function reconcileMeta(dir        , meta         )                                      {
  if (meta.state !== "running") {
    return { meta, changed: false };
  }
  const exitCode = readExitCode(dir);
  if (exitCode !== null) {
    const finished           = exitCode === 0 ? "done" : "failed";
    const updated          = {
      ...meta,
      state: finished,
      exitCode,
      endedAt: endedAtFrom(dir) ?? new Date().toISOString(),
    };
    return { meta: updated, changed: true };
  }
  if (meta.pid !== undefined && !pidAlive(meta.pid, meta.pidStart)) {
    const updated          = {
      ...meta,
      state: "interrupted",
      error: "process died without recording an exit code (server killed or machine crashed)",
      endedAt: new Date().toISOString(),
    };
    return { meta: updated, changed: true };
  }
  return { meta, changed: false };
}

function endedAtFrom(dir        )                     {
  try {
    return fs.statSync(path.join(dir, "exit")).mtime.toISOString();
  } catch {
    return undefined;
  }
}

// Delete finished jobs older than 7 days. Returns the ids removed.
export function pruneJobs(stateDir        , now         = Date.now())           {
  const removed           = [];
  for (const meta of listJobs(stateDir)) {
    if (meta.state === "running") {
      continue;
    }
    const started = Date.parse(meta.startedAt);
    if (Number.isFinite(started) && now - started > PRUNE_AGE_MS) {
      try {
        fs.rmSync(path.join(stateDir, meta.id), { recursive: true, force: true });
        removed.push(meta.id);
      } catch {
        // leave it; the next startup tries again
      }
    }
  }
  return removed;
}
