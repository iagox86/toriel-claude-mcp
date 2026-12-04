// Builds dist/: src/*.ts with the types stripped, as plain JavaScript, committed to the repository.
//
// Why: toriel installs this server as an npm dependency, so it lives under node_modules, and node refuses to strip types from
// any file there (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING). The server's own entry point must therefore be JavaScript.
// The sources stay TypeScript run directly by node (no build step in development: `npm start`, `npm test`); dist/ is what a
// dependent runs. test/dist.test.ts fails when dist/ is not what this script would write, and runs the built server from a path
// under node_modules, which is the failure this exists to prevent.
//
// The same module.stripTypeScriptTypes that node uses at run time does the work, in "strip" mode: types are replaced by
// whitespace, so line numbers match the source. That is also why the sources may use no enum, namespace or parameter property
// (they could not run under type stripping either; tsconfig's erasableSyntaxOnly keeps it so). Only the relative import
// specifiers change: "./x.ts" becomes "./x.js".
import { stripTypeScriptTypes } from "node:module";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** One source file as JavaScript: types stripped, relative `.ts` specifiers turned into `.js`, a one-line marker at the start of line 1. */
export function compile(name, source) {
  const stripped = stripTypeScriptTypes(source, { mode: "strip" });
  const rewritten = stripped
    // import x from "./a.ts" / export { x } from "./a.ts" / import("./a.ts")
    .replace(/(\bfrom\s*|\bimport\s*\(\s*)(["'])(\.{1,2}\/[^"']*)\.ts\2/g, "$1$2$3.js$2")
    // import "./a.ts"
    .replace(/(\bimport\s+)(["'])(\.{1,2}\/[^"']*)\.ts\2/g, "$1$2$3.js$2");
  return `/* generated from src/${name}.ts by scripts/build.mjs: do not edit; npm run build */ ${rewritten}`;
}

/** What dist/ should hold: file name to contents, for every src/*.ts. */
export function buildAll(root = ROOT) {
  const out = {};
  for (const file of readdirSync(join(root, "src")).sort()) {
    if (file.endsWith(".ts")) {
      const name = file.slice(0, -".ts".length);
      out[`${name}.js`] = compile(name, readFileSync(join(root, "src", file), "utf8"));
    }
  }
  return out;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dist = join(ROOT, "dist");
  const files = buildAll();
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dist, name), text);
  }
  process.stdout.write(`dist/: ${Object.keys(files).length} files\n`);
}
