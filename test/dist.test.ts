// dist/ is what a dependent runs (toriel installs this server under node_modules, where node will not strip types; see
// scripts/build.mjs). It is committed, so these tests keep it honest: it must be exactly what the build writes from src/, and the
// built server must start and answer from a path under node_modules, the failure this exists to prevent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildAll } from "../scripts/build.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIST = path.join(ROOT, "dist");

test("dist/ is exactly what scripts/build.mjs writes from src/ (run npm run build after changing src)", () => {
  const want = buildAll(ROOT);
  assert.deepEqual(fs.readdirSync(DIST).sort(), Object.keys(want).sort(), "a file in dist/ with no source, or a source with no build: npm run build");
  for (const [name, text] of Object.entries(want)) {
    assert.equal(fs.readFileSync(path.join(DIST, name), "utf8"), text, `dist/${name} is stale: npm run build`);
  }
});

test("the built files import each other as .js and contain no TypeScript the runtime would choke on", () => {
  for (const name of fs.readdirSync(DIST)) {
    const text = fs.readFileSync(path.join(DIST, name), "utf8");
    assert.doesNotMatch(text, /from\s*["']\.{1,2}\/[^"']*\.ts["']/, `${name} still imports a .ts file`);
    assert.doesNotMatch(text, /^\s*import\s+type\b/m, `${name} has a type-only import`);
  }
});

test("the built server starts from under node_modules and lists its tools", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "toriel-dist-"));
  try {
    const pkg = path.join(root, "node_modules", "toriel-claude-mcp");
    fs.mkdirSync(pkg, { recursive: true });
    fs.cpSync(DIST, path.join(pkg, "dist"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "package.json"), path.join(pkg, "package.json"));
    const names = await toolNames(path.join(pkg, "dist", "index.js"), root);
    for (const want of ["claude_code", "claude_start", "claude_status", "claude_result", "claude_stop", "claude_list"]) {
      assert.ok(names.includes(want), `${want} is not among ${names.join(", ")}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, { timeout: 20_000 });

/** Start the server the way an mcp.yaml entry does (node <script>) and ask for its tools over stdio. */
function toolNames(script: string, scratch: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TORIEL_CLAUDE_MCP_CLI: process.execPath, TORIEL_CLAUDE_MCP_STATE_DIR: path.join(scratch, "state") },
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`no answer in 10 s; stderr: ${err.slice(0, 300)}`));
    }, 10_000);
    child.stderr.on("data", (d: Buffer) => (err += d));
    child.stdout.on("data", (d: Buffer) => {
      out += d;
      for (const line of out.split("\n")) {
        if (line.trim() === "") {
          continue;
        }
        const message = JSON.parse(line);
        if (message.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve((message.result.tools as Array<{ name: string }>).map((t) => t.name));
          return;
        }
      }
    });
    const send = (o: unknown) => child.stdin.write(JSON.stringify(o) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    }, 300);
  });
}
