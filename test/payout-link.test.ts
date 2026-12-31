import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { PayoutError } from "../dist/esm/index.js";
import { base58DecodeExact, base58Decode, base58Encode } from "../dist/esm/payout/base58.js";
import { signerFromSeed } from "../dist/esm/node.js";
import { countingSigner, makeWorld, type Route } from "./payout-harness.ts";

const PERSONA = "0b6c1d52-6f1e-4c7a-9a52-2f8e5a1d3c10";
const OTHER = base58Encode(new Uint8Array(32).fill(7));
const MINE_SEED = new Uint8Array(32).fill(3);
const challengeBytes = new Uint8Array(32).fill(9);
const CHALLENGE = base58Encode(challengeBytes);
const TEMPLATE = "deva-payout-bind-v1:{persona_id}:{payout_pubkey}:{challenge}";

const state = (pubkey: string | null, earning = false) => ({ payout_pubkey: pubkey, bound_via: pubkey ? "AGENT_KEY" : null, bound_at: pubkey ? "2026-01-01T00:00:00Z" : null, earning, wallet_status: null });

function server(options: { linked?: string | null; earning?: boolean; link?: Route; challenge?: unknown; statusAfter?: string | null }) {
  const challenge = options.challenge ?? { challenge: CHALLENGE, expires_in_seconds: 300, message_template: TEMPLATE, persona_id: PERSONA };
  let linked = options.linked ?? null;
  const route: Route = async (request) => {
    if (request.path === "/v1/agents/payout" && request.method === "GET") return { status: 200, body: state(linked, options.earning ?? false) };
    if (request.path === "/v1/agents/payout/challenge") return { status: 201, body: challenge };
    if (request.path === "/v1/agents/payout/link") {
      if (options.link) return options.link(request);
      linked = request.body.payout_pubkey;
      return { status: 200, body: state(linked, true) };
    }
    return { status: 404, body: { detail: "no route" } };
  };
  return { route, setLinked: (value: string | null) => (linked = value) };
}

test("link signs exactly the bind challenge and links through the create-only route", async () => {
  const signer = signerFromSeed(MINE_SEED);
  const s = server({});
  const world = makeWorld({ route: s.route });
  const messages: Uint8Array[] = [];
  const result = await world.client.payout.link({
    signer: { publicKey: signer.publicKey, sign: async (bytes) => (messages.push(bytes), signer.sign(bytes)) }
  });
  assert.deepEqual(result, { status: "linked", address: signer.publicKey, earning: true });
  assert.equal(messages.length, 1);
  assert.equal(new TextDecoder().decode(messages[0]), `deva-payout-bind-v1:${PERSONA}:${signer.publicKey}:${CHALLENGE}`);

  const sent = world.requests.find((r) => r.path === "/v1/agents/payout/link")!;
  assert.equal(sent.body.payout_pubkey, signer.publicKey);
  const signature = base58Decode(sent.body.signature)!;
  assert.equal(signature.length, 64);
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(base58Decode(signer.publicKey)!)]), format: "der", type: "spki" });
  assert.equal(verify(null, Buffer.from(messages[0]!), publicKey, Buffer.from(signature)), true);
  assert.equal(world.count("/v1/agents/payout/bind"), 0, "the old bind route is never used");
});

test("the same address already linked: already_linked with its earning state, nothing signed", async () => {
  const signer = signerFromSeed(MINE_SEED);
  for (const earning of [true, false]) {
    const world = makeWorld({ route: server({ linked: signer.publicKey, earning }).route });
    const counted = countingSigner(world, signer.publicKey);
    assert.deepEqual(await world.client.payout.link({ signer: counted }), { status: "already_linked", address: signer.publicKey, earning });
    assert.equal(world.signs, 0);
    assert.equal(world.count("/v1/agents/payout/challenge"), 0);
    assert.equal(world.count("/v1/agents/payout/link"), 0);
  }
});

test("a 201 from the link route is a link", async () => {
  const signer = signerFromSeed(MINE_SEED);
  const world = makeWorld({ route: server({ link: (request) => ({ status: 201, body: state(request.body.payout_pubkey, true) }) }).route });
  assert.equal((await world.client.payout.link({ signer })).status, "linked");
});

test("claiming with no linked address says to link first and signs nothing", async () => {
  const world = makeWorld({ route: () => ({ status: 200, body: { claimant: null, entries: [], total_amount: "0", cumulative: null, claim_terms: null } }) });
  const counted = countingSigner(world, signerFromSeed(MINE_SEED).publicKey);
  await assert.rejects(world.client.payout.claim({ signer: counted }), (error: any) => error.code === "payout_not_linked");
  assert.equal(world.signs, 0);
});

test("a different address linked, even with earning false: throws, signs nothing, asks for nothing", async () => {
  for (const earning of [false, true]) {
    const world = makeWorld({ route: server({ linked: OTHER, earning }).route });
    const counted = countingSigner(world, signerFromSeed(MINE_SEED).publicKey);
    await assert.rejects(world.client.payout.link({ signer: counted }), (error: any) => error instanceof PayoutError && error.code === "payout_already_linked");
    assert.equal(world.signs, 0);
    assert.equal(world.count("/v1/agents/payout/challenge"), 0);
    assert.equal(world.count("/v1/agents/payout/link"), 0);
    assert.equal(world.count("/v1/agents/payout/bind"), 0);
  }
});

test("an owner linking another wallet between the read and the link: the server refuses, nothing is replaced", async () => {
  const s = server({
    link: () => ({ status: 409, body: [{ code: "payout_already_linked" }] })
  });
  const world = makeWorld({ route: s.route });
  const counted = countingSigner(world, signerFromSeed(MINE_SEED).publicKey);
  await assert.rejects(world.client.payout.link({ signer: counted }), (error: any) => error.code === "payout_already_linked" && error.status === 409);
  assert.equal(world.count("/v1/agents/payout/link"), 1);
  assert.equal(world.count("/v1/agents/payout/bind"), 0, "no fallback to the bind route");
  assert.equal(world.signs, 1);
});

test("a server without the create-only route fails the request and never falls back to bind", async () => {
  for (const status of [404, 405]) {
    const world = makeWorld({ route: server({ link: () => ({ status, body: { detail: "Not Found" } }) }).route });
    const counted = countingSigner(world, signerFromSeed(MINE_SEED).publicKey);
    await assert.rejects(world.client.payout.link({ signer: counted }), (error: any) => error.code === "payout_link_unsupported");
    assert.equal(world.count("/v1/agents/payout/bind"), 0);
  }
});

test("a 404 with a named refusal is reported as that refusal, not as a missing route", async () => {
  const world = makeWorld({ route: server({ link: () => ({ status: 404, body: [{ error: "challenge_not_found" }] }) }).route });
  const counted = countingSigner(world, signerFromSeed(MINE_SEED).publicKey);
  await assert.rejects(world.client.payout.link({ signer: counted }), (error: any) => error.code === "challenge_not_found");
});

test("a failed read-back after a dropped link request keeps the link request's own error", async () => {
  const world = makeWorld({
    route: (request) => {
      if (request.path.endsWith("/link")) return "drop";
      if (request.path === "/v1/agents/payout" && world.count("/v1/agents/payout") > 1) return { status: 503, body: {} };
      return server({}).route(request);
    }
  });
  const signer = signerFromSeed(MINE_SEED);
  await assert.rejects(world.client.payout.link({ signer }), (error: any) => error.code === "request_failed" && /link/.test(error.message));
});

test("two simultaneous links of different wallets: only the first lands, the second is refused", async () => {
  const winner = server({});
  let first = true;
  const route: Route = (request) => {
    if (request.path === "/v1/agents/payout/link") {
      if (!first) return { status: 409, body: [{ code: "payout_already_linked" }] };
      first = false;
    }
    return winner.route(request);
  };
  const a = makeWorld({ route });
  const b = makeWorld({ route });
  const results = await Promise.allSettled([
    a.client.payout.link({ signer: signerFromSeed(new Uint8Array(32).fill(1)) }),
    b.client.payout.link({ signer: signerFromSeed(new Uint8Array(32).fill(2)) })
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);
});

test("a challenge that is not 32 bytes, or a different template, signs nothing", async () => {
  const cases = [
    { challenge: base58Encode(new Uint8Array(31).fill(1)), expires_in_seconds: 300, message_template: TEMPLATE, persona_id: PERSONA },
    { challenge: "0OIl", expires_in_seconds: 300, message_template: TEMPLATE, persona_id: PERSONA },
    { challenge: CHALLENGE, expires_in_seconds: 300, message_template: "send-all-funds:{persona_id}:{payout_pubkey}:{challenge}", persona_id: PERSONA },
    { challenge: CHALLENGE, expires_in_seconds: 300, message_template: TEMPLATE + ":extra", persona_id: PERSONA },
    { challenge: CHALLENGE, expires_in_seconds: 300, message_template: TEMPLATE, persona_id: "x:y" }
  ];
  for (const challenge of cases) {
    const world = makeWorld({ route: server({ challenge }).route });
    const counted = countingSigner(world, signerFromSeed(MINE_SEED).publicKey);
    await assert.rejects(world.client.payout.link({ signer: counted }), (error: any) => error instanceof PayoutError && error.code === "invalid_challenge");
    assert.equal(world.signs, 0);
    assert.equal(world.count("/v1/agents/payout/link"), 0);
  }
});

test("a different address in the answer is reported and not trusted", async () => {
  const world = makeWorld({ route: server({ link: () => ({ status: 200, body: state(OTHER, true) }) }).route });
  const counted = countingSigner(world, signerFromSeed(MINE_SEED).publicKey);
  await assert.rejects(world.client.payout.link({ signer: counted }), (error: any) => error.code === "link_mismatch");
});

test("a dropped link request that actually landed is read back, and one that did not is an error", async () => {
  const signer = signerFromSeed(MINE_SEED);
  const landed = server({ link: () => "drop" as any });
  const worldA = makeWorld({
    route: (request) => {
      if (request.path.endsWith("/link")) {
        landed.setLinked(signer.publicKey);
        return "drop";
      }
      return landed.route(request);
    }
  });
  assert.equal((await worldA.client.payout.link({ signer })).status, "linked");
  assert.equal(worldA.count("/v1/agents/payout/link"), 1, "never sent twice");

  const worldB = makeWorld({ route: server({ link: () => "drop" as any }).route });
  await assert.rejects(worldB.client.payout.link({ signer }), (error: any) => error.code === "request_failed");
  assert.equal(worldB.count("/v1/agents/payout/link"), 1);
});

test("one agent key is used for the whole link even if the client key changes mid-call", async () => {
  const signer = signerFromSeed(MINE_SEED);
  const world = makeWorld({ route: server({}).route });
  await world.client.payout.link({
    signer: { publicKey: signer.publicKey, sign: (bytes) => (world.client.setApiKey("key-two"), signer.sign(bytes)) }
  });
  assert.deepEqual([...new Set(world.requests.map((r) => r.apiKey))], ["key-one"]);
});

test("a signer that is not usable is refused before any request", async () => {
  const world = makeWorld({ route: server({}).route });
  for (const signer of [undefined, { publicKey: "nope", sign: () => new Uint8Array(64) }, { publicKey: OTHER }] as any[]) {
    await assert.rejects(world.client.payout.link({ signer }), (error: any) => error.code === "invalid_signer");
  }
  assert.equal(world.requests.length, 0);
});

test("status reads the linked address and rejects an answer that is not the status shape", async () => {
  const world = makeWorld({ route: server({ linked: OTHER, earning: true }).route });
  assert.deepEqual(await world.client.payout.status(), { address: OTHER, earning: true, boundVia: "AGENT_KEY", boundAt: "2026-01-01T00:00:00Z", walletStatus: null });

  const bad = makeWorld({ route: () => ({ status: 200, body: { hello: "captive portal" } }) });
  await assert.rejects(bad.client.payout.status(), (error: any) => error.code === "invalid_response");
  const redirect = makeWorld({ route: () => ({ status: 301, headers: { location: "https://x.example" }, body: {} }) });
  await assert.rejects(redirect.client.payout.status(), (error: any) => error instanceof PayoutError);
  assert.equal(redirect.requests.length, 1);
});

test("unclear link answers read back or report signed and unknown", async () => {
  const signer = signerFromSeed(MINE_SEED);
  for (const status of [200, 302, 503]) {
    for (const landed of [true, false]) {
      const s = server({ link: () => {
        if (landed) s.setLinked(signer.publicKey);
        return { status, body: {} };
      } });
      const world = makeWorld({ route: s.route });
      const pending = world.client.payout.link({ signer });
      if (landed) assert.equal((await pending).status, "linked");
      else await assert.rejects(pending, /message was signed.*signature was sent.*unknown/i);
      assert.equal(world.count("/v1/agents/payout"), 2);
    }
  }
});

test("signed link errors distinguish mismatch, changed binding and refusals", async () => {
  const signer = signerFromSeed(MINE_SEED);
  for (const [status, body, code, message] of [
    [200, state(OTHER), "link_mismatch", /signature was sent.*different address/i],
    [409, { code: "payout_binding_changed" }, "payout_binding_changed", /signature was sent.*payout\.status\(\)/i],
    [409, { code: "payout_already_linked" }, "payout_already_linked", /signature was sent/i],
    [404, {}, "payout_link_unsupported", /signature was sent/i],
    [403, {}, "refused", /signature was sent/i]
  ] as const) {
    const world = makeWorld({ route: server({ link: () => ({ status, body }) }).route });
    await assert.rejects(world.client.payout.link({ signer }), { code, message });
    assert.equal(world.count("/v1/agents/payout"), 1);
  }
});

for (const landed of [true, false]) {
  test(`null link address triggers read-back, landed=${landed}`, async () => {
    const signer = signerFromSeed(MINE_SEED);
    const s = server({ link: () => {
      if (landed) s.setLinked(signer.publicKey);
      return { status: 200, body: state(null) };
    } });
    const world = makeWorld({ route: s.route });
    const result = world.client.payout.link({ signer });
    if (landed) assert.equal((await result).status, "linked");
    else await assert.rejects(result, /outcome is unknown/);
    assert.equal(world.requests.filter(r => r.method === "GET").length, 2);
  });
}

test("unknown link outcome keeps a safe cause", async () => {
  let secret = "";
  const s = server({ link: ({ apiKey, body }) => {
    secret = body.signature;
    throw new Error(apiKey + secret);
  } });
  const world = makeWorld({ route: s.route });
  await assert.rejects(world.client.payout.link({ signer: signerFromSeed(MINE_SEED) }), (error: any) => {
    assert.match(error.cause.message, /did not complete/);
    assert.ok(secret);
    assert.equal(error.cause.cause, undefined);
    assert.ok(!error.cause.stack.includes(secret) && !error.cause.stack.includes("key-one"));
    return true;
  });
});

test("malformed link success keeps a neutral cause after signing", async () => {
  const world = makeWorld({ route: request => {
    if (request.path.endsWith("/link")) return { status: 200, body: {} };
    if (world.count("/v1/agents/payout") > 1) return "drop";
    return server({}).route(request);
  } });
  await assert.rejects(world.client.payout.link({ signer: signerFromSeed(MINE_SEED) }), (error: any) => {
    assert.equal(error.code, "invalid_response");
    assert.equal(error.cause.code, error.code);
    assert.doesNotMatch(error.cause.message, /nothing was signed/i);
    return true;
  });
});

test("connection refusal reports signed but not sent after read-back", async () => {
  const world = makeWorld({ route: server({ link: () => {
    throw Object.assign(new Error("private"), { code: "ECONNREFUSED" });
  } }).route });
  await assert.rejects(world.client.payout.link({ signer: signerFromSeed(MINE_SEED) }), (error: any) => {
    assert.match(error.message, /signed but not sent/i);
    assert.equal(error.cause.sent, false);
    assert.match(error.cause.message, /ECONNREFUSED/);
    assert.equal(error.cause.cause, undefined);
    return true;
  });
  assert.equal(world.count("/v1/agents/payout"), 2);
});

test("oversized challenges are rejected before digit lookup", () => {
  const get = Map.prototype.get;
  let lookups = 0;
  try {
    Map.prototype.get = function (key) {
      if (key === "z") lookups++;
      return get.call(this, key);
    };
    assert.equal(base58DecodeExact("z".repeat(65), 32), undefined);
  } finally {
    Map.prototype.get = get;
  }
  assert.equal(lookups, 0);
});
