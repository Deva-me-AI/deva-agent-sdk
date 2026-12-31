import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const dist = new URL("../dist/", import.meta.url).pathname;
const require = createRequire(import.meta.url);

function reachable(entry: string): Map<string, string> {
  const seen = new Map<string, string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const source = readFileSync(file, "utf8");
    seen.set(file, source);
    for (const match of source.matchAll(/(?:from\s+|import\s+|import\(\s*)["'](\.[^"']+)["']/g)) queue.push(path.resolve(path.dirname(file), match[1]!));
  }
  return seen;
}

test("the main entry never reaches the Node-only entry, node: modules or Buffer", () => {
  const graph = reachable(path.join(dist, "esm/index.js"));
  assert.ok(graph.size > 20);
  for (const [file, source] of graph) {
    assert.ok(!file.endsWith("/node.js"), `${file} must not be reachable from the main entry`);
    assert.doesNotMatch(source, /["']node:/, file);
    assert.doesNotMatch(source, /\brequire\(\s*["'](fs|os|path|crypto|child_process)["']/, file);
    assert.doesNotMatch(source, /\bBuffer\b/, `${file} uses Buffer, which browsers do not have`);
  }
});

test("the CommonJS build of the main entry does not load the Node-only entry", () => {
  const cjs = path.join(dist, "cjs");
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/require\(["'](\.[^"']+)["']\)/g)) walk(path.resolve(path.dirname(file), match[1]!));
  };
  walk(path.join(cjs, "index.js"));
  assert.ok([...seen].every((file) => !file.endsWith("/node.js")));
});

test("both entry points load as CommonJS and expose the payout methods", () => {
  const main = require("../dist/cjs/index.js");
  const node = require("../dist/cjs/node.js");
  const client = new main.DevaClient({ apiKey: "k" });
  for (const method of ["status", "link", "claim"]) assert.equal(typeof client.payout[method], "function");
  assert.equal(typeof node.loadPayoutKey, "function");
  assert.equal(typeof node.createPayoutKey, "function");
  assert.equal(typeof main.PayoutError, "function");
  assert.equal(main.loadPayoutKey, undefined, "the key helpers live only in the Node entry");
});

test("the package declares the Bitplanet dependency, Node 18, and a ./node export", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, "0.5.0");
  assert.match(manifest.dependencies["@bitplanet/sdk"], /^\^?0\.1\.0$/);
  assert.doesNotMatch(JSON.stringify(manifest), /file:|\.tgz/);
  assert.equal(manifest.engines.node, ">=18");
  for (const entry of [".", "./node"]) {
    for (const mode of ["import", "require"]) {
      const { types, default: js } = manifest.exports[entry][mode];
      for (const target of [types, js]) assert.ok(statSync(new URL(`../${target}`, import.meta.url)).isFile(), target);
    }
  }
  assert.ok(readdirSync(path.join(dist, "types")).includes("node.d.ts"));
});

test("node16 resolves both entries for import and require", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(dist, "consumer-"));
  try {
    const files = ["mts", "cts"].map(ext => {
      const file = path.join(dir, "use." + ext);
      writeFileSync(file, `import { DevaClient } from "@deva-me/agent-sdk";
        import { loadPayoutKey } from "@deva-me/agent-sdk/node";
        new DevaClient({apiKey:"test"}).payout.claim({signer: loadPayoutKey()});`);
      return file;
    });
    execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "--module", "node16", "--noEmit", ...files], { stdio: "inherit" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetch wrapper for stream-incompatible globals is documented", () => {
  for (const file of ["README.md", "src/types.ts"]) {
    assert.ok(readFileSync(new URL("../" + file, import.meta.url), "utf8").includes("fetch: (url, init) => globalThis.fetch(url, init)"));
  }
});
