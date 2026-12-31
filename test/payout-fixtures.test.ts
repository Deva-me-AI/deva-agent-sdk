import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectClaimMessage } from "@bitplanet/sdk";
import { PayoutError } from "../dist/esm/index.js";
import { fixtures, scenario } from "./payout-scenario.ts";
import { fromBase64 } from "./payout-harness.ts";

// Every labelled message in the shared fixture set goes through the claim path:
// valid ones are signed and submitted once, rejected ones make no signature and no submit.

test("the shared fixtures hold both valid and rejected entries", () => {
  assert.ok(fixtures.filter((f) => f.valid).length >= 15);
  assert.ok(fixtures.filter((f) => !f.valid).length >= 100);
  assert.ok(fixtures.every((f) => f.valid || typeof f.reason === "string"));
});

test("every labelled fixture gives its label through payout.claim", async (t) => {
  let rejectedByInspector = 0;
  let rejectedEarlier = 0;

  for (const entry of fixtures) {
    const s = scenario(entry);
    let outcome: unknown;
    let error: unknown;
    try {
      outcome = await s.run({ allowKarma: true });
    } catch (caught) {
      error = caught;
    }

    if (entry.valid) {
      assert.equal((outcome as any)?.status, "settled", `${entry.name}: expected settled, got ${JSON.stringify(outcome, (_k, v) => (typeof v === "bigint" ? `${v}n` : v))} ${String(error)}`);
      assert.equal(s.world.signs, 1, `${entry.name}: signatures`);
      assert.equal(s.world.submits, 1, `${entry.name}: submits`);
      assert.equal(s.world.payerCalls, 0, `${entry.name}: payer calls`);
    } else {
      assert.notEqual((outcome as any)?.status, "settled", `${entry.name}: a rejected message must not settle`);
      assert.equal(s.world.signs, 0, `${entry.name}: rejected but signed`);
      assert.equal(s.world.submits, 0, `${entry.name}: rejected but submitted`);
      if (error instanceof PayoutError && error.code === "invalid_claim_message") rejectedByInspector += 1;
      else rejectedEarlier += 1;
    }
  }

  t.diagnostic(`rejected by the inspector: ${rejectedByInspector}; rejected by an earlier check: ${rejectedEarlier}`);
  // The fixtures exist to exercise the inspector, so most rejections must reach it.
  assert.ok(rejectedByInspector >= 0.9 * fixtures.filter((f) => !f.valid).length, "most rejected fixtures should be refused by the inspector");
});

test("the claim path and the bare inspector agree on every fixture", () => {
  for (const entry of fixtures) {
    const e = entry.expected;
    const expected = {
      claimant: e.claimant,
      lane: e.lane,
      epochId: BigInt(e.epochId),
      cumulativeAmount: BigInt(e.cumulativeAmount),
      claimedTotal: BigInt(e.claimedTotal),
      mint: e.mint,
      vault: e.vault,
      maxFee: BigInt(e.maxFee),
      ...(e.fee !== undefined ? { fee: BigInt(e.fee) } : {}),
      ...(e.proofStager !== undefined ? { proofStager: e.proofStager } : {})
    };
    let ok = true;
    try {
      inspectClaimMessage(fromBase64(entry.message), expected);
    } catch {
      ok = false;
    }
    assert.equal(ok, entry.valid, entry.name);
  }
});
