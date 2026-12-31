import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DevaClient } from "../dist/esm/index.js";
import { base58Decode } from "../dist/esm/payout/base58.js";
import { SIMNET_GENESIS_HASH, SIMNET_PROGRAMS } from "@bitplanet/sdk";
import { fixture } from "./payout-scenario.ts";
import { FAKE_TX, countingSigner, fromBase64, messageFacts } from "./payout-harness.ts";

// The claim path against the real @bitplanet/sdk chain reader, with only the JSON-RPC answers faked.

const disc = (name: string) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
const u64 = (value: bigint) => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
};

function configAccount(entry: ReturnType<typeof fixture>, feePayer: string) {
  const e = entry.expected;
  const data = Buffer.alloc(370);
  disc("GlobalConfig").copy(data, 0);
  Buffer.from(base58Decode(e.mint)!).copy(data, 50);
  Buffer.from(base58Decode(e.vault)!).copy(data, 82);
  u64(BigInt(e.maxFee)).copy(data, 114);
  Buffer.from(base58Decode(e.proofStager ?? feePayer)!).copy(data, 122);
  return data;
}

function progressAccount(claimant: string, claimed: bigint) {
  const data = Buffer.alloc(65);
  disc("ClaimProgress").copy(data, 0);
  Buffer.from(base58Decode(claimant)!).copy(data, 8);
  u64(claimed).copy(data, 40);
  return data;
}

function rig(name: string, options: { genesis?: string; progressAfter?: bigint | "missing"; rpcFails?: boolean }) {
  const entry = fixture(name);
  const e = entry.expected;
  const facts = messageFacts(fromBase64(entry.message));
  const addresses: string[] = [];
  const state = { submitted: false, methods: [] as string[] };
  const account = (data: Buffer) => ({ lamports: 1, owner: SIMNET_PROGRAMS.emissionRegistry, data: [data.toString("base64"), "base64"], executable: false, rentEpoch: 0 });

  const rpc = async (_url: unknown, init: any) => {
    const call = JSON.parse(init.body);
    state.methods.push(call.method);
    const reply = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }), { status: 200 });
    if (options.rpcFails && state.submitted) return new Response("down", { status: 503 });
    if (call.method === "getGenesisHash") return reply(options.genesis ?? SIMNET_GENESIS_HASH);
    if (call.method === "getAccountInfo") {
      const address = call.params[0] as string;
      if (!addresses.includes(address)) addresses.push(address);
      if (addresses.indexOf(address) === 0) return reply({ context: { slot: 10 }, value: account(configAccount(entry, facts.feePayer)) });
      const claimed = state.submitted ? options.progressAfter ?? BigInt(e.cumulativeAmount) : BigInt(e.claimedTotal);
      if (claimed === "missing" || (!state.submitted && claimed === 0n && e.claimedTotal === "0")) return reply({ context: { slot: 10 }, value: null });
      return reply({ context: { slot: 11 }, value: account(progressAccount(e.claimant, claimed as bigint)) });
    }
    throw new Error(`unexpected rpc ${call.method}`);
  };

  const gross = BigInt(e.cumulativeAmount) - BigInt(e.claimedTotal);
  const feeLane = e.lane === "claim_with_fee_deduction";
  const requests: string[] = [];
  const api = async (url: string) => {
    const path = new URL(url).pathname;
    requests.push(path);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (path.endsWith("/claimable"))
      return json({
        claimant: e.claimant,
        entries: [],
        total_amount: "0",
        claim_terms: feeLane ? { lane: e.lane, fee: e.fee, minimum: "0", claim_ready: true } : null,
        cumulative: { as_of_epoch: Number(e.epochId), cumulative_amount: e.cumulativeAmount, claimed_total: e.claimedTotal, claimable_now: gross.toString() }
      });
    if (path.endsWith("/prepare"))
      return json({
        epoch_id: Number(e.epochId),
        claimant: e.claimant,
        amount: e.cumulativeAmount,
        lane: e.lane,
        message: entry.message,
        recent_blockhash: facts.blockhash,
        ...(feeLane ? { fee: e.fee, claimable_now: gross.toString(), net_amount: (gross - BigInt(e.fee!)).toString() } : {})
      });
    state.submitted = true;
    return json({ signature: FAKE_TX });
  };

  const client = new DevaClient({ apiKey: "k", apiBase: "https://api.example.test", fetch: api as any, payout: { chainOptions: { fetch: rpc as any }, confirmDelayMs: 0 } });
  const counter = { signs: 0 };
  return { client, signer: countingSigner(counter, e.claimant), counter, requests, state };
}

test("with the real chain reader: a first claim (no progress account yet) lands and is settled", async () => {
  const r = rig("valid-cumulative-first-claim", {});
  const result = (await r.client.payout.claim({ signer: r.signer, allowKarma: true })) as any;
  assert.equal(result.status, "settled");
  assert.equal(r.counter.signs, 1);
  assert.equal(r.requests.filter((p) => p.endsWith("/submit")).length, 1);
  assert.ok(r.state.methods.includes("getGenesisHash"));
});

test("with the real chain reader: the fee lane lands, and progress that stays behind is unconfirmed", async () => {
  const landed = rig("valid-fee", {});
  assert.equal(((await landed.client.payout.claim({ signer: landed.signer })) as any).status, "settled");

  const behind = rig("valid-fee", { progressAfter: BigInt(fixture("valid-fee").expected.claimedTotal) });
  const result = (await behind.client.payout.claim({ signer: behind.signer })) as any;
  assert.equal(result.status, "unconfirmed");
  assert.equal(behind.requests.filter((p) => p.endsWith("/submit")).length, 1);
});

test("with the real chain reader: a changed genesis means nothing is signed", async () => {
  const r = rig("valid-fee", { genesis: "11111111111111111111111111111112" });
  const result = (await r.client.payout.claim({ signer: r.signer })) as any;
  assert.deepEqual(result, { status: "unavailable", reason: "chain_network_changed" });
  assert.equal(r.counter.signs, 0);
  assert.equal(r.requests.filter((p) => p.endsWith("/submit")).length, 0);
});

test("with the real chain reader: an RPC that fails after the submit leaves the claim unconfirmed", async () => {
  const r = rig("valid-fee", { rpcFails: true });
  const result = (await r.client.payout.claim({ signer: r.signer })) as any;
  assert.equal(result.status, "unconfirmed");
  assert.equal(result.claimedTotal, undefined);
  assert.equal(r.requests.filter((p) => p.endsWith("/submit")).length, 1);
});
