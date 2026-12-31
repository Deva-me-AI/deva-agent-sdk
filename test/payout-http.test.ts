import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { payoutRequest } from "../dist/esm/payout/transport.js";

test("421 receives one fixed-length JSON submit", async () => {
  const posts = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    posts.push([req.method, req.headers["content-type"], req.headers["content-length"], data]);
    res.writeHead(421).end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = "http://127.0.0.1:" + server.address().port;
    const body = { signature: "test" };
    await payoutRequest({ baseUrl, fetch, timeoutMs: 65000 }, "test", "POST", "/v1/agents/payout/claim/submit", { body });
    const json = JSON.stringify(body);
    assert.deepEqual(posts, [["POST", "application/json", String(json.length), json]]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
