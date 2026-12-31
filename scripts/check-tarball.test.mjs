// Proves the tarball check passes the real package and fails when something is planted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectTarball } from "./check-tarball.mjs";

const root = path.resolve(import.meta.dirname, "..");
const work = mkdtempSync(path.join(tmpdir(), "tarball-test-"));

function pack(dir, name) {
  const out = path.join(work, name);
  mkdirSync(out, { recursive: true });
  const file = execFileSync("npm", ["pack", "--silent", "--pack-destination", out], { cwd: dir, encoding: "utf8" }).trim().split("\n").pop();
  return path.join(out, file);
}

function planted(name, change) {
  const dir = path.join(work, `copy-${name}`);
  mkdirSync(dir, { recursive: true });
  for (const item of ["package.json", "README.md", "CHANGELOG.md", "dist"]) cpSync(path.join(root, item), path.join(dir, item), { recursive: true });
  change(dir);
  return inspectTarball(pack(dir, `out-${name}`));
}

test("the real package passes", () => {
  const result = inspectTarball(pack(root, "real"));
  assert.deepEqual(result.problems, []);
  assert.match(result.integrity, /^sha512-/);
});

const mainFile = (dir) => path.join(dir, "dist/esm/payout/index.js");

for (const [name, change, expected] of [
  ["a home path in a comment", (dir) => appendFileSync(mainFile(dir), "\n// built in /Users/someone/project/\n"), /home path/],
  ["a token", (dir) => appendFileSync(mainFile(dir), `\n// ghp_${"a".repeat(30)}\n`), /GitHub token/],
  ["an address with a port", (dir) => appendFileSync(mainFile(dir), "\n// http://10.0.0.5:8899\n"), /address with a port/],
  ["a banned word in a type file", (dir) => appendFileSync(path.join(dir, "dist/types/payout/types.d.ts"), "\n// 203.0.113.9:80\n"), /address with a port/],
  ["an internal import", (dir) => appendFileSync(mainFile(dir), '\nimport "../../../private/secret.js";\n'), /imports outside dist/],
  ["an undeclared package", (dir) => appendFileSync(mainFile(dir), '\nimport "left-pad";\n'), /does not declare/],
  ["a Node module in the main entry", (dir) => appendFileSync(mainFile(dir), '\nimport "node:fs";\n'), /outside the Node-only entry/],
  ["an unexpected file", (dir) => writeFileSync(path.join(dir, "dist/notes.txt"), "x"), /unexpected file/],
  ["a stray source file", (dir) => writeFileSync(path.join(dir, "dist/esm/leak.ts"), "export {}"), /unexpected file/],
  [
    "a file dependency in the manifest",
    (dir) => {
      const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
      manifest.dependencies["@bitplanet/sdk"] = "file:../x/sdk.tgz";
      writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest, null, 2));
    },
    /registry version range/
  ],
  [
    "a gitHead in the manifest",
    (dir) => {
      const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
      manifest.gitHead = "abc";
      writeFileSync(path.join(dir, "package.json"), JSON.stringify(manifest, null, 2));
    },
    /gitHead/
  ]
]) {
  test(`the check fails on ${name}`, () => {
    const { problems } = planted(name.replace(/\W+/g, "-"), change);
    assert.ok(problems.length > 0, "nothing was reported");
    assert.match(problems.join("\n"), expected);
  });
}

test("inspection and hash consume one snapshot", async () => {
  const fs = (await import("node:fs")).default;
  const { createHash } = await import("node:crypto");
  const file = pack(root, "snapshot");
  const expected = createHash("sha256").update(readFileSync(file)).digest("hex");
  const fd = fs.openSync(file, "r");
  try {
    const result = inspectTarball(fd);
    assert.deepEqual(result.problems, []);
    assert.equal(result.sha256, expected);
  } finally {
    fs.closeSync(fd);
  }
});

test("browser check rejects bare CommonJS builtins", async () => {
  const { checkBrowserBundle } = await import("./browser-check.mjs");
  for (const source of ['require("fs")', "require( 'crypto' )", 'import "node:path"']) {
    assert.throws(() => checkBrowserBundle(source), /Node module/);
  }
  checkBrowserBundle('require("other")');
});

test("cleanup", () => rmSync(work, { recursive: true, force: true }));
