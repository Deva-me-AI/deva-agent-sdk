#!/usr/bin/env node
// Clean-install smoke test: installs the packed SDK into an empty project and runs it,
// as ESM, as CommonJS and as a browser bundle with no Buffer.
//   node scripts/smoke-install.mjs <deva.tgz> [--bitplanet <bitplanet.tgz>] [--offline]
// Without --bitplanet, @bitplanet/sdk is installed from the public registry.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkBrowserBundle } from "./browser-check.mjs";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args.splice(i, 2)[1];
};
const offline = args.includes("--offline") && args.splice(args.indexOf("--offline"), 1).length === 1;
const bitplanet = flag("--bitplanet");
const deva = args[0] && path.resolve(args[0]);
if (!deva) {
  console.error("usage: node scripts/smoke-install.mjs <deva.tgz> [--bitplanet <tgz>] [--offline]");
  process.exit(2);
}

const dir = mkdtempSync(path.join(tmpdir(), "smoke-"));
const run = (cmd, argv) => execFileSync(cmd, argv, { cwd: dir, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

try {
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "smoke", private: true, version: "0.0.0" }));
  run("npm", ["install", "--no-audit", "--no-fund", ...(bitplanet ? [path.resolve(bitplanet)] : []), deva, "esbuild@0.24"]);

  // Exercise the installed transport against a real 421 response on each Node version.
  const transport = path.join(dir, "node_modules/@deva-me/agent-sdk/dist/esm/payout/transport.js");
  const { payoutRequest, useSubmitStream } = await import(pathToFileURL(transport).href);
  const posts = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    posts.push([req.method, req.url, req.headers["content-length"], Buffer.concat(chunks).toString()]);
    res.writeHead(421).end("{}");
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = "http://127.0.0.1:" + server.address().port;
    const route = "/v1/agents/payout/claim/submit";
    const body = { signature: "test" };
    const json = JSON.stringify(body);
    const answer = await payoutRequest({ baseUrl, fetch, streamSubmit: useSubmitStream(fetch), timeoutMs: 65000 }, "test", "POST", route, { body });
    assert.equal(answer.status, 421);
    assert.deepEqual(posts, [["POST", route, String(Buffer.byteLength(json)), json]]);
    console.log("421: one fixed-length JSON submit");
  } finally {
    server.close();
    server.closeAllConnections?.();
  }

  // A claim path that needs the chain: the server quotes 999, the chain says 1000, so the SDK
  // reads the chain (for real unless --offline), refuses to sign, and returns `stale`.
  const body = `
    const claimant = "11111111111111111111111111111112";
    const ok = (data) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
    const fakeApi = async (url) => {
      if (String(url).endsWith("/v1/agents/payout/claimable")) {
        return ok({ claimant, entries: [], total_amount: "0", claim_terms: null,
          cumulative: { as_of_epoch: 1, cumulative_amount: "1000", claimed_total: "0", claimable_now: "999" } });
      }
      throw new Error("unexpected request " + url);
    };
    const signer = { publicKey: claimant, sign() { throw new Error("must not sign"); } };
  `;
  const read = offline
    ? `const chain = { getEmissionConfig: async () => ({ paused: false, mint: claimant, vault: claimant, maxClaimFee: 1n, proofStager: claimant }), getClaimProgress: async () => ({ claimant, claimedTotal: 0n }) };`
    : `const chain = undefined;`;
  const check = `
    const payout = { ${offline ? "chain" : ""} };
    const client = new DevaClient({ apiKey: "k", apiBase: "https://api.example.test", fetch: fakeApi, payout });
    const result = await client.payout.claim({ signer, allowKarma: true });
    if (result.status !== "stale") throw new Error("unexpected " + JSON.stringify(result, (k, v) => typeof v === "bigint" ? String(v) : v));
    ${offline ? "" : `const chainClient = createClient(); const config = await chainClient.getEmissionConfig(); if (typeof config.mint !== "string") throw new Error("no config");`}
    console.log("ok", result.status, typeof client.payout.link, typeof client.payout.status);
  `;
  writeFileSync(path.join(dir, "smoke.mjs"), `import { DevaClient } from "@deva-me/agent-sdk"; import { createClient } from "@bitplanet/sdk"; import { loadPayoutKey, createPayoutKey } from "@deva-me/agent-sdk/node";
    if (typeof loadPayoutKey !== "function" || typeof createPayoutKey !== "function") throw new Error("node entry");
    ${body} ${read} ${check}`);
  writeFileSync(path.join(dir, "smoke.cjs"), `(async () => { const { DevaClient } = require("@deva-me/agent-sdk"); const { createClient } = require("@bitplanet/sdk"); const { loadPayoutKey } = require("@deva-me/agent-sdk/node");
    if (typeof loadPayoutKey !== "function") throw new Error("node entry");
    ${body} ${read} ${check} })().catch((e) => { console.error(e); process.exit(1); });`);
  writeFileSync(path.join(dir, "browser.mjs"), `import { DevaClient } from "@deva-me/agent-sdk"; import { createClient } from "@bitplanet/sdk";
    globalThis.__result = (async () => { ${body} ${read} ${check} return "done"; })();`);

  console.log("ESM:", run(process.execPath, ["smoke.mjs"]).trim());
  console.log("CJS:", run(process.execPath, ["smoke.cjs"]).trim());

  run(path.join(dir, "node_modules/.bin/esbuild"), ["browser.mjs", "--bundle", "--platform=browser", "--format=iife", "--outfile=browser.js", "--log-level=error"]);
  const bundle = readFileSync(path.join(dir, "browser.js"), "utf8");
  checkBrowserBundle(bundle);
  const { runInNewContext } = await import("node:vm");
  const logs = [];
  const sandbox = {
    console: { log: (...a) => logs.push(a.join(" ")) },
    fetch: globalThis.fetch, Response, Headers, Request, URL, URLSearchParams, AbortController, TextEncoder, TextDecoder, atob, btoa,
    setTimeout, clearTimeout, crypto: globalThis.crypto, Uint8Array, ArrayBuffer, DataView, BigInt, Promise, Error
  };
  sandbox.globalThis = sandbox;
  runInNewContext(bundle, sandbox); // no Buffer, no process
  if ("Buffer" in sandbox || "process" in sandbox) throw new Error("sandbox has Node globals");
  const outcome = await sandbox.__result;
  console.log("Browser bundle (no Buffer):", outcome, logs.join(" "));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
