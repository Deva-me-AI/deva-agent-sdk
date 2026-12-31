import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { PayoutError } from "../dist/esm/index.js";
import { fixture, scenario } from "./payout-scenario.ts";
import { FAKE_TX } from "./payout-harness.ts";

const FEE = "valid-fee";

// Lets the request reach the hanging submit (setImmediate is not mocked).
async function flush(s: ReturnType<typeof scenario>) {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  return s;
}
const KARMA = "valid-cumulative";

// Every unclear or refused submit: exactly one submit, one signature, no payer call, no resubmit.
function expectOneSubmit(s: ReturnType<typeof scenario>) {
  assert.equal(s.world.submits, 1, "submits");
  assert.equal(s.world.signs, 1, "signatures");
  assert.equal(s.world.payerCalls, 0, "payer calls");
  assert.equal(s.world.count("/v1/agents/payout/claim/prepare"), 1, "prepare calls");
}

for (const [label, reply] of [
  ["a dropped connection", "drop"],
  ["a redirect", { status: 302, headers: { location: "https://elsewhere.example/submit" }, body: {} }],
  ["a 502", { status: 502, body: { code: "claim_submit_unconfirmed" } }],
  ["a 503 with a plain body", { status: 503, body: { raw: "upstream down" } }],
  ["a 200 that is not JSON", { status: 200, body: undefined }],
  ["a 202 accepted", { status: 202, body: { signature: FAKE_TX } }],
  ["a 408 timeout", { status: 408, body: {} }]
] as const) {
  test(`${label}: one submit, no payer call, settled once the chain shows the signed total`, async () => {
    const s = scenario(fixture(FEE), { submit: reply as any, landsOnSubmit: true, x402Payer: true });
    const result = (await s.run()) as any;
    expectOneSubmit(s);
    assert.equal(result.status, "settled");
    assert.ok(s.chain.progressReads >= 2, "claimed total was re-read after the answer");
    assert.equal(s.world.requests.filter((r) => r.path.endsWith("/claim/submit")).length, 1);
  });

  test(`${label}: unconfirmed when the chain never reaches the signed total`, async () => {
    const s = scenario(fixture(FEE), { submit: reply as any, landsOnSubmit: false, x402Payer: true });
    const result = (await s.run()) as any;
    expectOneSubmit(s);
    assert.equal(result.status, "unconfirmed");
    assert.equal(result.signedTotal, BigInt(fixture(FEE).expected.cumulativeAmount));
    assert.equal(result.claimedTotal, BigInt(fixture(FEE).expected.claimedTotal));
  });

  test(`${label}: unconfirmed, not settled, when the chain cannot be read afterwards`, async () => {
    const s = scenario(fixture(FEE), { submit: reply as any, landsOnSubmit: true, chainDownAfterSubmit: true, x402Payer: true });
    const result = (await s.run()) as any;
    expectOneSubmit(s);
    assert.equal(result.status, "unconfirmed");
    assert.equal(result.claimedTotal, undefined);
    assert.match(result.reason, /chain_unreadable$/);
  });
}

test("a payable 402 with a payer configured: one submit, zero payer calls, an error, no replay", async () => {
  const s = scenario(fixture(FEE), {
    x402Payer: true,
    submit: {
      status: 402,
      headers: { "x-payment-required": "1" },
      body: { x402Version: 1, accepts: [{ scheme: "exact", network: "base", maxAmountRequired: "1000", payTo: "0x0000000000000000000000000000000000000001", asset: "USDC" }] }
    }
  });
  await assert.rejects(s.run(), (error: any) => error instanceof PayoutError && error.status === 402 && /signature was sent/i.test(error.message));
  expectOneSubmit(s);
});

test("a 429: one submit, zero payer calls, a rate-limit error with the wait, no retry", async () => {
  const s = scenario(fixture(FEE), { x402Payer: true, submit: { status: 429, headers: { "retry-after": "7" }, body: { error: { code: "rate_limited", message: "slow down" } } } });
  await assert.rejects(s.run(), (error: any) => error instanceof PayoutError && error.status === 429 && /signature was sent/i.test(error.message) && error.code === "rate_limited" && error.retryAfterSeconds === 7);
  expectOneSubmit(s);
});

test("a stale refusal: one submit, a stale result, no resubmit", async () => {
  const s = scenario(fixture(FEE), { x402Payer: true, submit: { status: 409, body: [{ error: "stale_sweep_epoch" }] } });
  const result = (await s.run()) as any;
  expectOneSubmit(s);
  assert.deepEqual(result, { status: "stale", reason: "stale_sweep_epoch" });
});

test("a lane change after prepare is a stale result with no resubmit", async () => {
  const s = scenario(fixture(FEE), { submit: { status: 409, body: [{ error: "claim_lane_changed" }] } });
  assert.deepEqual(await s.run(), { status: "stale", reason: "lane_changed" });
  expectOneSubmit(s);
});

test("a NaN timeout or confirmation setting falls back to the defaults instead of aborting at once", async () => {
  const s = scenario(fixture(FEE), { payout: { submitTimeoutMs: Number.NaN, confirmReads: Number.NaN, confirmDelayMs: Number.NaN } });
  assert.equal(((await s.run()) as any).status, "settled");
});

test("the submit carries the lane that was signed", async () => {
  const s = scenario(fixture(FEE));
  await s.run();
  const submit = s.world.requests.find((r) => r.path.endsWith("/claim/submit"))!;
  assert.equal(submit.body.lane, "claim_with_fee_deduction");
  assert.match(submit.body.signature, /^[0-9a-f]{128}$/);
  assert.equal(submit.body.epoch_id, Number(fixture(FEE).expected.epochId));
});

for (const [label, reply, code] of [
  ["nothing_owed from the relayer", { status: 409, body: { code: "nothing_owed" } }, "nothing_owed"],
  ["claim_below_minimum", { status: 409, body: [{ error: "claim_below_minimum", claimable_now: "100", minimum: "500", fee: "10" }] }, "claim_below_minimum"],
  ["fee_exceeds_claim", { status: 409, body: { code: "fee_exceeds_claim" } }, "fee_exceeds_claim"],
  ["claim_progress_unavailable", { status: 503, body: [{ error: "claim_progress_unavailable" }] }, "settled"],
  ["timeout with known code", { status: 408, body: { code: "nothing_owed" } }, "settled"]
] as const) {
  test(`submit answer ${label} is a result, not an exception`, async () => {
    const s = scenario(fixture(FEE), { submit: reply as any });
    const result = (await s.run()) as any;
    assert.equal(result.status, code);
    expectOneSubmit(s);
  });
}

test("a refused submit that is not a known result throws and is never retried", async () => {
  const s = scenario(fixture(FEE), { submit: { status: 403, body: { error: "RPID_HALTED" } } });
  await assert.rejects(s.run(), (error: any) => error instanceof PayoutError && error.code === "RPID_HALTED" && error.status === 403 && /signature was sent/i.test(error.message));
  expectOneSubmit(s);
});

test("a connection that never opened is reported as not sent, with no confirmation reads", async () => {
  const s = scenario(fixture(FEE), {
    submit: () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    }
  });
  assert.deepEqual(await s.run(), { status: "unavailable", reason: "not_sent" });
  assert.equal(s.world.submits, 1);
});

test("a successful submit reports the transaction once the chain shows the signed total", async () => {
  const s = scenario(fixture(FEE));
  const result = (await s.run()) as any;
  assert.equal(result.status, "settled");
  assert.equal(result.transaction, FAKE_TX);
  const e = fixture(FEE).expected;
  assert.equal(result.gross, BigInt(e.cumulativeAmount) - BigInt(e.claimedTotal));
  assert.equal(result.fee, BigInt(e.fee!));
  assert.equal(result.net, result.gross - result.fee);
  assert.equal(result.claimedTotal, BigInt(e.cumulativeAmount));
});

test("a 200 that never shows on the chain is unconfirmed, not settled", async () => {
  const s = scenario(fixture(FEE), { landsOnSubmit: false });
  const result = (await s.run()) as any;
  assert.equal(result.status, "unconfirmed");
  assert.equal(result.reason, "not_visible_yet");
  assert.equal(result.transaction, FAKE_TX);
  assert.equal(s.world.submits, 1);
});

test("the submit waits at least 65 seconds and the configured time is never lowered below that", async (t) => {
  for (const configured of [undefined, 1_000, 90_000, 2 ** 32]) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const s = scenario(fixture(FEE), { submit: "hang", landsOnSubmit: false, payout: { confirmReads: 1, ...(configured === undefined ? {} : { submitTimeoutMs: configured }) } });
    const running = s.run();
    await flush(s);
    const floor = Math.min(2_147_483_647, Math.max(65_000, configured ?? 70_000));
    t.mock.timers.tick(64_999);
    await flush(s);
    assert.equal(s.world.submits, 1);
    assert.equal(s.chain.progressReads, 1, "no confirmation read before the timeout");
    t.mock.timers.tick(floor - 64_999);
    const result = (await running) as any;
    assert.equal(result.status, "unconfirmed");
    assert.match(result.reason, /^timed_out/);
    assert.equal(s.world.submits, 1);
    t.mock.timers.reset();
  }
});

// Karma lane.
test("karma lane without allowKarma: karma_authorization_required, zero signatures, zero submits", async () => {
  const s = scenario(fixture(KARMA));
  assert.deepEqual(await s.run(), { status: "karma_authorization_required", lane: "claim_cumulative" });
  assert.equal(s.world.signs, 0);
  assert.equal(s.world.submits, 0);
  assert.equal(s.world.payerCalls, 0);
});

test("karma lane with allowKarma passes, and a response with no fee fields is fine", async () => {
  const s = scenario(fixture(KARMA));
  const result = (await s.run({ allowKarma: true })) as any;
  assert.equal(result.status, "settled");
  assert.equal(result.fee, undefined);
  assert.equal(result.net, result.gross);
  assert.equal(s.world.signs, 1);
  assert.equal(s.world.submits, 1);
});

test("allowKarma must be exactly true", async () => {
  const s = scenario(fixture(KARMA));
  const result = (await s.run({ allowKarma: "yes" as any })) as any;
  assert.equal(result.status, "karma_authorization_required");
  assert.equal(s.world.signs, 0);
});

test("a zero-fee claim on the fee lane needs no karma permission", async () => {
  const s = scenario(fixture("valid-fee-zero-fee"));
  const result = (await s.run()) as any;
  assert.equal(result.status, "settled");
  assert.equal(result.fee, 0n);
  assert.equal(result.net, result.gross);
  assert.equal(s.world.signs, 1);
});

// Checks before anything is signed.
test("an unreadable chain config: unavailable, nothing signed", async () => {
  const s = scenario(fixture(FEE), { chainOverride: { config: fixture(FEE), claimed: 0n, configError: new Error("rpc down") } });
  const result = (await s.run()) as any;
  assert.equal(result.status, "unavailable");
  assert.equal(s.world.signs, 0);
  assert.equal(s.world.count("/v1/agents/payout/claim/prepare"), 0);
});

test("an unreadable claimed total: unavailable, nothing signed", async () => {
  const s = scenario(fixture(FEE), { chainOverride: { config: undefined, claimed: 0n, progressError: new Error("rpc down") } });
  const result = (await s.run()) as any;
  assert.equal(result.status, "unavailable");
  assert.equal(s.world.signs, 0);
  assert.equal(s.world.submits, 0);
});

test("a missing progress account reads as zero claimed", async () => {
  const s = scenario(fixture("valid-cumulative-first-claim"));
  assert.equal(fixture("valid-cumulative-first-claim").expected.claimedTotal, "0");
  const result = (await s.run({ allowKarma: true })) as any;
  assert.equal(result.status, "settled");
});

test("the server's quote must agree with the chain: otherwise stale, nothing signed", async () => {
  const e = fixture(FEE).expected;
  const s = scenario(fixture(FEE), { claimable: (body) => ({ ...body, cumulative: { ...body.cumulative, claimable_now: (BigInt(body.cumulative.claimable_now) + 1n).toString() } }) });
  assert.deepEqual(await s.run(), { status: "stale", reason: "quote_disagrees_with_chain" });
  assert.equal(s.world.signs, 0);
  assert.ok(e);
});

test("a prepare quote that disagrees with the chain's gross is stale; a wrong net throws; nothing is signed", async () => {
  const grossWrong = scenario(fixture(FEE), { prepare: (b) => ({ ...b, claimable_now: "1" }) });
  assert.equal(((await grossWrong.run()) as any).status, "stale");
  assert.equal(grossWrong.world.signs, 0);

  const netWrong = scenario(fixture(FEE), { prepare: (b) => ({ ...b, net_amount: (BigInt(String(b.net_amount)) + 1n).toString() }) });
  await assert.rejects(netWrong.run(), (error: any) => error.code === "quote_mismatch");
  assert.equal(netWrong.world.signs, 0);

  const feeDiffers = scenario(fixture(FEE), { prepare: (b) => ({ ...b, fee: "1" }) });
  await assert.rejects(feeDiffers.run(), (error: any) => error.code === "quote_mismatch");
  assert.equal(feeDiffers.world.signs, 0);
});

test("a fee above the caller's maxFee or the chain's cap is refused, nothing signed", async () => {
  const e = fixture(FEE).expected;
  const low = scenario(fixture(FEE));
  const result = (await low.run({ maxFee: BigInt(e.fee!) - 1n })) as any;
  assert.equal(result.status, "fee_above_limit");
  assert.equal(result.limitSource, "maxFee");
  assert.equal(low.world.signs, 0);

  const chainLow = scenario(fixture(FEE), { configEdit: (c) => ({ ...c, maxClaimFee: BigInt(e.fee!) - 1n }) });
  const chainResult = (await chainLow.run({ maxFee: 10n ** 12n })) as any;
  assert.equal(chainResult.status, "fee_above_limit");
  assert.equal(chainResult.limitSource, "chain");
  assert.equal(chainLow.world.signs, 0);
  assert.equal(chainLow.world.submits, 0);
});

test("the lane quoted at the read and the lane prepared must match, else stale", async () => {
  const s = scenario(fixture(FEE), { claimable: (b) => ({ ...b, claim_terms: null }) });
  assert.deepEqual(await s.run(), { status: "stale", reason: "lane_changed" });
  assert.equal(s.world.signs, 0);
});

test("a blockhash that differs from prepare's recent_blockhash is refused", async () => {
  const s = scenario(fixture(FEE), { prepare: (b) => ({ ...b, recent_blockhash: "11111111111111111111111111111112" }) });
  await assert.rejects(s.run(), (error: any) => error.code === "blockhash_mismatch");
  assert.equal(s.world.signs, 0);
  assert.equal(s.world.submits, 0);
});

test("a claim for another wallet is refused before anything is signed", async () => {
  const s = scenario(fixture(FEE), { claimable: (b) => ({ ...b, claimant: "11111111111111111111111111111112" }) });
  await assert.rejects(s.run(), (error: any) => error.code === "claimant_mismatch");
  assert.equal(s.world.signs, 0);
});

test("server refusals before signing are results where the spec names them", async () => {
  for (const [reply, status] of [
    [{ status: 409, body: [{ error: "stale_sweep_epoch" }] }, "stale"],
    [{ status: 409, body: { code: "nothing_owed" } }, "nothing_owed"],
    [{ status: 409, body: [{ error: "claim_below_minimum", claimable_now: "5", minimum: "9", fee: "1" }] }, "claim_below_minimum"],
    [{ status: 503, body: [{ error: "claim_progress_unavailable" }] }, "unavailable"]
  ] as const) {
    const s = scenario(fixture(FEE), { prepareReply: reply as any });
    assert.equal(((await s.run()) as any).status, status);
    assert.equal(s.world.signs, 0);
    assert.equal(s.world.submits, 0);
  }
});

test("a signer that returns the wrong size is refused and nothing is sent", async () => {
  const s = scenario(fixture(FEE));
  const bad = { publicKey: fixture(FEE).expected.claimant, sign: () => new Uint8Array(63) };
  await assert.rejects(s.world.client.payout.claim({ signer: bad }), (error: any) => error.code === "invalid_signature");
  assert.equal(s.world.submits, 0);
});

test("the signer receives a copy: changing it cannot change what was inspected", async () => {
  const s = scenario(fixture(FEE));
  const received: Uint8Array[] = [];
  const signer = {
    publicKey: fixture(FEE).expected.claimant,
    sign: (bytes: Uint8Array) => {
      received.push(bytes);
      bytes.fill(0);
      return new Uint8Array(64);
    }
  };
  await s.world.client.payout.claim({ signer });
  assert.equal(received.length, 1);
  assert.deepEqual(Buffer.from(s.raw), Buffer.from(Buffer.from(fixture(FEE).message, "base64")));
});

test("one agent key is used from start to finish even if the client key changes mid-call", async () => {
  const s = scenario(fixture(FEE), {
    submit: () => ({ status: 200, body: { signature: FAKE_TX } })
  });
  const original = s.world.client.payout;
  const signer = {
    publicKey: fixture(FEE).expected.claimant,
    sign: () => {
      s.world.client.setApiKey("key-two");
      return new Uint8Array(64);
    }
  };
  await original.claim({ signer });
  assert.ok(s.world.requests.length >= 3);
  assert.deepEqual([...new Set(s.world.requests.map((r) => r.apiKey))], ["key-one"]);
});

test("without an API key nothing is requested", async () => {
  const s = scenario(fixture(FEE));
  s.world.client.setApiKey(undefined);
  await assert.rejects(s.run(), (error: any) => error.code === "client_missing_api_key");
  assert.equal(s.world.requests.length, 0);
});

mock.timers.reset();

test("claim snapshots consent, signer and chain once", async () => {
  for (const name of [FEE, KARMA]) {
    const s = scenario(fixture(name));
    const input = { signer: s.signer, maxFee: 0n, allowKarma: false };
    const pending = s.world.client.payout.claim(input);
    input.maxFee = 999999999n;
    input.allowKarma = true;
    assert.equal((await pending).status, name === FEE ? "fee_above_limit" : "karma_authorization_required");
    assert.equal(s.world.signs, 0);
  }
  const s = scenario(fixture(FEE));
  const reads = new Set();
  const once = (key, value) => {
    assert.ok(!reads.has(key), key);
    reads.add(key);
    return value;
  };
  const payout = s.world.client.payout;
  Object.defineProperty(payout.options, "chain", { get: () => once("chain", s.chain) });
  const result = await payout.claim({
    get maxFee() { return once("fee", undefined); },
    get allowKarma() { return once("karma", false); },
    signer: {
      get publicKey() { return once("key", s.signer.publicKey); },
      get sign() { return once("sign", s.signer.sign); }
    }
  });
  assert.equal(result.status, "settled");
  assert.equal(reads.size, 5);
});

test("claimable requires explicit nulls", async () => {
  for (const body of [{}, { claimant: fixture(FEE).expected.claimant }, { claimant: fixture(FEE).expected.claimant, cumulative: [] }]) {
    const s = scenario(fixture(FEE), { claimableReply: { status: 200, body } });
    await assert.rejects(s.run(), { code: "invalid_response" });
  }
});

test("zero quote must agree with progress", async () => {
  const s = scenario(fixture(FEE), { claimable: b => ({ ...b, cumulative: { ...b.cumulative, claimable_now: "0" } }) });
  assert.equal((await s.run()).status, "stale");
  assert.equal(s.chain.progressReads, 1);
});

test("claimable outage is unavailable", async () => {
  for (const claimableReply of ["drop", { status: 502 }]) {
    const s = scenario(fixture(FEE), { claimableReply });
    assert.equal((await s.run()).status, "unavailable");
    assert.equal(s.world.signs, 0);
  }
});

test("paused, unready and contradictory quotes never sign", async () => {
  for (const options of [
    { configEdit: c => ({ ...c, paused: true }) },
    ...[{ claim_ready: false }, { lane: "claim_cumulative" }].map(fields => ({
      claimable: b => ({ ...b, claim_terms: { ...b.claim_terms, ...fields } })
    }))
  ]) {
    const s = scenario(fixture(FEE), options);
    assert.ok(["stale", "unavailable"].includes((await s.run()).status));
    assert.equal(s.world.signs, 0);
  }
});

test("progress reader cannot raise the captured fee cap", async () => {
  let config;
  const s = scenario(fixture(FEE), { configEdit: c => (config = { ...c, maxClaimFee: 0n }) });
  const read = s.chain.getClaimProgress.bind(s.chain);
  s.chain.getClaimProgress = address => {
    config.maxClaimFee = 999999999n;
    return read(address);
  };
  const result = await s.run();
  assert.equal(result.status, "fee_above_limit");
  assert.equal(result.limit, 0n);
  assert.equal(s.world.signs, 0);
});

for (const phase of ["initial", "confirmation"]) {
  test(phase + " rejects foreign or invalid progress", async () => {
    for (const invalid of [{ claimant: "other" }, { claimedTotal: -1n }, { claimedTotal: 1n << 64n }, { claimedTotal: "99999999999999" }]) {
      const s = scenario(fixture(FEE));
      const read = s.chain.getClaimProgress.bind(s.chain);
      s.chain.getClaimProgress = async address => {
        const progress = await read(address);
        return phase === "initial" || s.state.submitted ? { ...progress, ...invalid } : progress;
      };
      const result = await s.run();
      assert.equal(result.status, phase === "initial" ? "unavailable" : "unconfirmed");
      assert.match(result.reason, /chain_unreadable$/);
      assert.equal(s.world.signs, phase === "initial" ? 0 : 1);
    }
  });
}

test("prepare transport failures take precedence over refusal codes", async () => {
  for (const prepareReply of ["drop" as const, ...[408, 500, 503].map(status => ({ status, body: { code: "nothing_owed" } }))]) {
    const s = scenario(fixture(FEE), { prepareReply });
    assert.equal((await s.run()).status, "unavailable");
    assert.equal(s.world.signs, 0);
  }
});

test("fee at or above gross precedes claim_not_ready", async () => {
  for (const extra of [0n, 1n]) {
    const s = scenario(fixture(FEE), { claimable: body => {
      body.claim_terms.claim_ready = false;
      body.claim_terms.fee = String(BigInt(body.cumulative.claimable_now) + extra);
      return body;
    } });
    assert.equal((await s.run()).status, "fee_exceeds_claim");
    assert.equal(s.world.signs, 0);
  }
});

test("transaction ids decode to exactly 64 bytes", async () => {
  for (const size of [63, 64, 65]) {
    const signature = "1".repeat(size);
    const s = scenario(fixture(FEE), { submit: { status: 200, body: { signature } } });
    assert.equal((await s.run()).transaction, size === 64 ? signature : undefined);
  }
});

test("missing or invalid chain config prevents signing", async () => {
  for (const [field, bad] of Object.entries({ paused: 0, maxClaimFee: -1n, mint: "1", vault: "0", proofStager: "1".repeat(33) })) {
    for (const value of [undefined, bad]) {
      const s = scenario(fixture(FEE), { configEdit(config) {
        if (value === undefined) delete config[field];
        else config[field] = value;
        return config;
      } });
      assert.equal((await s.run()).status, "unavailable", field);
      assert.equal(s.world.signs, 0, field);
    }
  }
});

for (const minimum of [null, undefined]) {
  test(`ready claim rejects ${minimum} minimum before signing`, async () => {
    const s = scenario(fixture(FEE), { claimable: body => {
      body.claim_terms.minimum = minimum;
      return body;
    } });
    await assert.rejects(s.run(), { code: "invalid_response" });
    assert.equal(s.world.signs, 0);
  });
}
