#!/usr/bin/env node
// Inspects a packed tarball. The file that passes is the file that gets published.
//   node scripts/check-tarball.mjs <package.tgz>
// Exits non-zero on an unexpected file, a banned string, an import that leaves the package,
// or a manifest that points at anything but the public registry.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { builtinModules } from "node:module";

const ALLOWED_FILES = [
  /^package\/package\.json$/,
  /^package\/README\.md$/,
  /^package\/CHANGELOG\.md$/,
  /^package\/LICENSE(\.md)?$/,
  /^package\/dist\/(esm|cjs|types)\/.+\.(js|d\.ts|js\.map|d\.ts\.map)$/,
  /^package\/dist\/cjs\/package\.json$/
];

// Classes of text that must never ship. Extra patterns can be added without touching the repo:
// set BANNED_EXTRA to a newline-separated list of regular expressions.
const BANNED = [
  [/\/Users\/[A-Za-z0-9._-]+\//, "an absolute home path"],
  [/\/home\/[A-Za-z0-9._-]+\//, "an absolute home path"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\b(ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}/, "a GitHub token"],
  [/\bnpm_[A-Za-z0-9]{30,}/, "an npm token"],
  [/\bsk-[A-Za-z0-9]{20,}/, "an API key"],
  [/\b(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}\b/, "an address with a port"],
  [/\bfile:[./~]/, "a local file dependency"],
  [/[A-Za-z0-9._-]+\.tgz\b/, "a tarball path"],
  [/\.internal\b/, "an internal host name"],
  [/\bTODO\(?internal/i, "an internal note"],
  ...(process.env.BANNED_EXTRA ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => [new RegExp(line, "i"), "a configured banned pattern"])
];

const BANNED_MANIFEST_KEYS = ["gitHead", "_resolved", "_from"];
const REGISTRY_RANGE = /^[\^~]?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export function inspectTarball(tgz) {
  const bytes = readFileSync(tgz);
  const problems = [];
  const work = mkdtempSync(path.join(tmpdir(), "tarball-check-"));
  try {
    const listing = execFileSync("tar", ["-tzf", "-"], { input: bytes, encoding: "utf8" }).split("\n").filter(Boolean);
    for (const entry of listing) {
      if (entry.endsWith("/")) continue;
      if (!ALLOWED_FILES.some((rule) => rule.test(entry))) problems.push(`unexpected file: ${entry}`);
    }

    execFileSync("tar", ["-xzf", "-", "-C", work], { input: bytes });
    const root = path.join(work, "package");

    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    for (const key of BANNED_MANIFEST_KEYS) if (key in manifest) problems.push(`package.json must not carry "${key}"`);
    if (manifest.repository && /^(git\+)?https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(manifest.repository.url ?? "") === false) {
      problems.push("package.json repository is not a plain public GitHub URL");
    }
    const declared = new Set(Object.keys(manifest.dependencies ?? {}));
    for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
      if (!REGISTRY_RANGE.test(range)) problems.push(`dependency ${name} is not a registry version range: ${range}`);
    }

    const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else files.push(full);
      }
    };
    walk(root);

    for (const file of files) {
      const relative = path.relative(work, file);
      const text = readFileSync(file, "utf8");
      for (const [pattern, label] of BANNED) {
        const hit = pattern.exec(text);
        if (hit) problems.push(`${relative} holds ${label}: ${JSON.stringify(hit[0].slice(0, 60))}`);
      }
      if (!/\.(js|ts)$/.test(file)) continue;
      const nodeOnly = /\/dist\/(esm|cjs|types)\/node\.(js|d\.ts)$/.test(file);
      const specifiers = [...text.matchAll(/(?:from\s+|import\s+|import\(\s*|require\(\s*)["']([^"']+)["']/g)].map((match) => match[1]);
      for (const specifier of specifiers) {
        if (specifier.startsWith(".")) {
          const target = path.resolve(path.dirname(file), specifier);
          if (!target.startsWith(path.join(root, "dist") + path.sep)) problems.push(`${relative} imports outside dist: ${specifier}`);
        } else if (builtins.has(specifier)) {
          if (!nodeOnly) problems.push(`${relative} imports a Node module outside the Node-only entry: ${specifier}`);
        } else {
          const name = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
          if (!declared.has(name)) problems.push(`${relative} imports ${specifier}, which package.json does not declare`);
        }
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  return {
    problems,
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    sha256: createHash("sha256").update(bytes).digest("hex")
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const tgz = process.argv[2];
  if (!tgz) {
    console.error("usage: node scripts/check-tarball.mjs <package.tgz>");
    process.exit(2);
  }
  const { problems, integrity, sha256 } = inspectTarball(path.resolve(tgz));
  if (problems.length > 0) {
    console.error(`Tarball check FAILED (${problems.length}):\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log(`Tarball check passed.\nintegrity ${integrity}\nsha256 ${sha256}`);
}
