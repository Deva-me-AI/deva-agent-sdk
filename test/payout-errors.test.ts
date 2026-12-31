import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePayoutError } from "../dist/esm/index.js";
import { base58Decode, base58Encode } from "../dist/esm/payout/base58.js";

test("the API's array error", () => {
  const r = parsePayoutError(409, [{ error: "claim_below_minimum", claimable_now: "5", minimum: "9", fee: "1" }]);
  assert.deepEqual([r.status, r.code, r.claimableNow, r.minimum, r.fee], [409, "claim_below_minimum", "5", "9", "1"]);
});

test("the API's array with a code, and the link conflict", () => {
  assert.equal(parsePayoutError(409, [{ code: "payout_already_linked", linked_pubkey: "abc" }]).code, "payout_already_linked");
  assert.equal(parsePayoutError(409, [{ code: "payout_already_linked", linked_pubkey: "abc" }]).linkedPubkey, "abc");
});

test("object, OpenAI-style, detail and relayer errors", () => {
  assert.equal(parsePayoutError(409, { error: "stale_sweep_epoch" }).code, "stale_sweep_epoch");
  assert.equal(parsePayoutError(429, { error: { code: "rate_limited", message: "slow" } }).code, "rate_limited");
  assert.equal(parsePayoutError(429, { error: { code: "rate_limited", message: "slow" } }).message, "slow");
  assert.equal(parsePayoutError(403, { detail: { code: "sanctioned_address" } }).code, "sanctioned_address");
  assert.equal(parsePayoutError(409, { code: "nothing_owed", message: "done" }).code, "nothing_owed");
  assert.equal(parsePayoutError(403, { error: "RPID_HALTED" }).code, "RPID_HALTED");
});

test("scopes are kept only when scope-shaped; amounts only when whole numbers", () => {
  const r = parsePayoutError(403, [{ error: "missing_scopes", missing_scopes: ["PAYOUT:CLAIM", "not a scope!", 5, "x".repeat(80)], minimum: "-3", fee: 1.5, claimable_now: 12 }]);
  assert.deepEqual(r.missingScopes, ["PAYOUT:CLAIM"]);
  assert.equal(r.minimum, undefined);
  assert.equal(r.fee, undefined);
  assert.equal(r.claimableNow, "12");
});

test("bodies that name nothing give no code", () => {
  for (const body of [null, "html", 5, [], [1], {}, { raw: "<html>" }]) assert.equal(parsePayoutError(500, body).code, undefined);
});

test("base58 matches known vectors and keeps leading zeros", () => {
  assert.equal(base58Encode(new TextEncoder().encode("Hello World!")), "2NEpo7TZRRrLZSi2U");
  assert.equal(base58Encode(new Uint8Array([0, 0, 1])), "112");
  assert.deepEqual([...base58Decode("112")!], [0, 0, 1]);
  assert.equal(base58Decode("0OIl"), undefined);
  assert.equal(base58Decode(""), undefined);
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i * 37) % 256);
  assert.deepEqual([...base58Decode(base58Encode(bytes))!], [...bytes]);
});
