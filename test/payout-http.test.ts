import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createServer } from "node:http";
import { DevaClient } from "../dist/esm/index.js";
import { payoutRequest, useSubmitStream } from "../dist/esm/payout/transport.js";

test("421 receives one fixed-length JSON submit after global fetch is wrapped", async () => {
  const posts = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    posts.push([req.method, req.headers["content-type"], req.headers["content-length"], data]);
    res.writeHead(421).end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const original = globalThis.fetch;
  try {
    const baseUrl = "http://127.0.0.1:" + server.address().port;
    const body = { signature: "test" };
    const client = new DevaClient({ apiBase: baseUrl });
    globalThis.fetch = (...args) => original(...args);
    await payoutRequest(client["http"].getTransport(), "test", "POST", "/v1/agents/payout/claim/submit", { body });
    const json = JSON.stringify(body);
    assert.deepEqual(posts, [["POST", "application/json", String(json.length), json]]);
  } finally {
    globalThis.fetch = original;
    server.close();
    server.closeAllConnections();
  }
});

test("custom fetch receives exact JSON for submit", async () => {
  const body = { signature: "test" };
  let sent: RequestInit | undefined;
  const custom: typeof fetch = async (_url, init) => {
    sent = init;
    return new Response("{}");
  };
  await payoutRequest({ baseUrl: "https://example.test", fetch: custom, streamSubmit: useSubmitStream(custom), timeoutMs: 65000 },
    "test", "POST", "/v1/agents/payout/claim/submit", { body });
  assert.equal(sent?.body, JSON.stringify(body));
  assert.equal(new Headers(sent?.headers).has("content-length"), false);
  assert.ok(!("duplex" in sent!));
});

test("browser, renderer and process shim get JSON even with global fetch", async () => {
  const source = readFileSync(new URL("../dist/cjs/payout/transport.js", import.meta.url), "utf8");
  const renderer = Object.create(process, { type: { value: "renderer" } });
  for (const globals of [{ window: {}, process }, { process: renderer }, { process: { versions: { node: "18" } } }]) {
    const exports = {};
    let sent;
    const fetch = async (_url, init) => {
      sent = init.body;
      return new Response("{}");
    };
    runInNewContext(source, { ...globals, exports, fetch, AbortController, setTimeout, clearTimeout, TextEncoder, ReadableStream });
    await exports.payoutRequest({ baseUrl: "https://example.test", fetch, streamSubmit: exports.useSubmitStream(fetch), timeoutMs: 65000 },
      "test", "POST", "/v1/agents/payout/claim/submit", { body: {} });
    assert.equal(sent, "{}");
  }
});

for (const suffix of ["", "/challenge", "/link", "/claimable"]) {
  test(`payout${suffix} discards fetch exceptions and unknown codes`, async () => {
    const transport = {
      baseUrl: "https://example.test", timeoutMs: 1000, streamSubmit: false,
      fetch: async (_url: unknown, config: unknown) => {
        throw Object.assign(new Error("private"), { code: "private", config });
      }
    };
    const post = suffix === "/challenge" || suffix === "/link";
    await assert.rejects(payoutRequest(transport, "secret", post ? "POST" : "GET",
      "/v1/agents/payout" + suffix, suffix === "/link" ? { body: { signature: "private" } } : {}),
    (error: any) => {
      assert.equal(error.name, "PayoutTransportError");
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.message, /private|secret/);
      return true;
    });
  });
}

for (const field of ["headers", "text"]) {
  test(`status discards exceptions reading response ${field}`, async () => {
    const client = new DevaClient({ apiKey: "secret", fetch: async (_, config) =>
      Object.defineProperty(new Response("{}"), field, {
        get() { throw Object.assign(new Error("private"), { config }); }
      })
    });
    await assert.rejects(client.payout.status(), (error: any) => {
      assert.equal(error.cause.name, "PayoutTransportError");
      assert.equal(error.cause.cause, undefined);
      return true;
    });
  });
}
