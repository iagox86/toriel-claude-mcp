import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  isValidJobId,
  jobDir,
  listJobs,
  makeJobId,
  pidAlive,
  pruneJobs,
  readExitCode,
  readMeta,
  reconcileMeta,
  tailFile,
  writeMetaAtomic,
  type JobMeta,
} from "../src/jobs.ts";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tcm-jobs-"));
}

function makeMeta(overrides: Partial<JobMeta> = {}): JobMeta {
  return {
    id: makeJobId(),
    state: "running",
    workFolder: "/tmp",
    startedAt: new Date().toISOString(),
    deadline: Date.now() + 60_000,
    ...overrides,
  };
}

test("job ids are lowercase-safe and jobDir rejects traversal", () => {
  const id = makeJobId();
  assert.match(id, /^j-[a-z0-9]+-[a-f0-9]{6}$/);
  assert.ok(isValidJobId(id));
  assert.ok(!isValidJobId("../escape"));
  assert.ok(!isValidJobId("a/b"));
  assert.throws(() => jobDir("/tmp/state", "../escape"));
});

test("meta writes are atomic and read back", () => {
  const dir = path.join(tmpDir(), makeJobId());
  fs.mkdirSync(dir, { recursive: true });
  const meta = makeMeta({ label: "test" });
  writeMetaAtomic(dir, meta);
  const back = readMeta(dir);
  assert.ok(back);
  assert.equal(back.id, meta.id);
  assert.equal(back.label, "test");
  const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith("meta.json.tmp"));
  assert.deepEqual(leftovers, []);
});

test("procStarttime reads field 22 and detects pid reuse", () => {
  const start = procStarttimeOfSelf();
  assert.ok(start !== undefined && start.length > 0);
  assert.ok(pidAlive(process.pid, start));
  assert.ok(!pidAlive(process.pid, "999999999"));
});

// tiny helper so the test file does not import claude.ts (which imports
// spawn machinery); parse /proc the same way jobs.ts does
function procStarttimeOfSelf(): string | undefined {
  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const afterComm = stat.slice(stat.lastIndexOf(")") + 2);
  return afterComm.split(" ")[22 - 3];
}

test("pidAlive says false for a finished process and for junk pids", () => {
  const { pid } = spawnSync("true", { shell: false });
  assert.ok(!pidAlive(pid!, undefined));
  assert.ok(!pidAlive(-1, undefined));
  assert.ok(!pidAlive(0, undefined));
});

test("readExitCode parses the exit file", () => {
  const dir = tmpDir();
  assert.equal(readExitCode(dir), null);
  fs.writeFileSync(path.join(dir, "exit"), "0");
  assert.equal(readExitCode(dir), 0);
  fs.writeFileSync(path.join(dir, "exit"), "3");
  assert.equal(readExitCode(dir), 3);
  fs.writeFileSync(path.join(dir, "exit"), "not a number");
  assert.equal(readExitCode(dir), null);
});

test("tailFile returns size and cut-safe utf8", () => {
  const dir = tmpDir();
  const filePath = path.join(dir, "output.txt");
  const content = "ab" + "\u{20AC}".repeat(10); // multibyte-heavy
  fs.writeFileSync(filePath, content);
  const { tail, size } = tailFile(filePath, 4);
  assert.equal(size, Buffer.byteLength(content));
  assert.ok(!tail.startsWith("\uFFFD"), "tail must not start with a replacement char");
  const whole = tailFile(filePath, 10_000);
  assert.equal(whole.tail, content);
});

test("listJobs sorts newest first and skips junk", () => {
  const stateDir = tmpDir();
  for (const [id, secondsAgo] of [["j-1-aabbcc", 300], ["j-2-aabbcc", 100]] as Array<[string, number]>) {
    const dir = path.join(stateDir, id);
    fs.mkdirSync(dir, { recursive: true });
    writeMetaAtomic(dir, makeMeta({ id, startedAt: new Date(Date.now() - secondsAgo * 1000).toISOString() }));
  }
  fs.writeFileSync(path.join(stateDir, "junkfile"), "x");
  fs.mkdirSync(path.join(stateDir, "not-a-job"), { recursive: true }); // dir without meta
  const jobs = listJobs(stateDir);
  assert.deepEqual(jobs.map((j) => j.id), ["j-2-aabbcc", "j-1-aabbcc"]);
});

test("reconcileMeta finalizes from the exit file", () => {
  const dir = path.join(tmpDir(), makeJobId());
  fs.mkdirSync(dir, { recursive: true });
  const meta = makeMeta({ id: path.basename(dir), pid: process.pid }); // alive
  writeMetaAtomic(dir, meta);

  const unchanged = reconcileMeta(dir, meta);
  assert.equal(unchanged.changed, false); // alive, no exit file: still running

  fs.writeFileSync(path.join(dir, "exit"), "0");
  const finished = reconcileMeta(dir, meta);
  assert.equal(finished.changed, true);
  assert.equal(finished.meta.state, "done");
  assert.equal(finished.meta.exitCode, 0);

  fs.writeFileSync(path.join(dir, "exit"), "2");
  const failed = reconcileMeta(dir, meta);
  assert.equal(failed.meta.state, "failed");
  assert.equal(failed.meta.exitCode, 2);
});

test("reconcileMeta marks dead-pid jobs interrupted", () => {
  const dir = path.join(tmpDir(), makeJobId());
  fs.mkdirSync(dir, { recursive: true });
  const { pid } = spawnSync("true", { shell: false });
  const meta = makeMeta({ id: path.basename(dir), pid: pid! });
  writeMetaAtomic(dir, meta);
  const { meta: updated, changed } = reconcileMeta(dir, meta);
  assert.equal(changed, true);
  assert.equal(updated.state, "interrupted");
  assert.match(updated.error ?? "", /exit code/);
});

test("pruneJobs removes old finished jobs, keeps running ones", () => {
  const stateDir = tmpDir();
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  for (const [id, startedAt, state] of [
    ["j-old-done-aabbcc", old, "done"],
    ["j-old-run-aabbcc", old, "running"],
    ["j-new-done-aabbcc", new Date().toISOString(), "done"],
  ] as const) {
    const dir = path.join(stateDir, id);
    fs.mkdirSync(dir, { recursive: true });
    writeMetaAtomic(dir, makeMeta({ id, startedAt, state: state as JobMeta["state"] }));
  }
  const removed = pruneJobs(stateDir);
  assert.deepEqual(removed, ["j-old-done-aabbcc"]);
  assert.ok(fs.existsSync(path.join(stateDir, "j-old-run-aabbcc")));
  assert.ok(fs.existsSync(path.join(stateDir, "j-new-done-aabbcc")));
});
