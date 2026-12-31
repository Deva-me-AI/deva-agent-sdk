import { readFileSync } from "node:fs";
import { FAKE_TX, countingSigner, fakeChain, fromBase64, makeWorld, messageFacts, type Reply } from "./payout-harness.ts";

export interface FixtureEntry {
  name: string;
  message: string;
  valid: boolean;
  reason?: string;
  expected: {
    claimant: string;
    lane: "claim_cumulative" | "claim_with_fee_deduction";
    epochId: string;
    cumulativeAmount: string;
    claimedTotal: string;
    mint: string;
    vault: string;
    maxFee: string;
    fee?: string;
    proofStager?: string;
  };
}

export const fixtures: FixtureEntry[] = JSON.parse(readFileSync(new URL("./fixtures/claim-messages.json", import.meta.url), "utf8"));
export const fixture = (name: string): FixtureEntry => {
  const found = fixtures.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing fixture ${name}`);
  return found;
};

const max0 = (value: bigint): bigint => (value < 0n ? 0n : value);

export interface ScenarioOptions {
  /** Replaces the submit answer. */
  submit?: Reply | (() => Reply | Promise<Reply>);
  /** Whether a 200 submit moves the chain's claimed total to the signed total. Default true. */
  landsOnSubmit?: boolean;
  /** Claimed total the chain reports from the confirmation reads on, when it is not landing. */
  claimedAfter?: bigint;
  /** Make the chain unreadable after the submit (reads before it work). */
  chainDownAfterSubmit?: boolean;
  /** Edit the prepare body before it is sent. */
  prepare?: (body: Record<string, unknown>) => Record<string, unknown>;
  claimable?: (body: Record<string, any>) => Record<string, any>;
  /** Chain reads. */
  chainOverride?: Parameters<typeof fakeChain>[0];
  payout?: Record<string, unknown>;
  x402Payer?: boolean;
  configEdit?: (config: any) => any;
  claimableReply?: Reply;
  prepareReply?: Reply;
}

/** Wires a server, a chain and a signer around one labelled claim message. */
export function scenario(entry: FixtureEntry, options: ScenarioOptions = {}) {
  const e = entry.expected;
  const raw = fromBase64(entry.message);
  const facts = messageFacts(raw);
  const cumulative = BigInt(e.cumulativeAmount);
  const claimedStart = BigInt(e.claimedTotal);
  const gross = max0(cumulative - claimedStart);
  const feeLane = e.lane === "claim_with_fee_deduction";
  const fee = e.fee === undefined ? undefined : BigInt(e.fee);

  const state = { claimed: claimedStart, submitted: false };
  const config = {
    address: "config",
    paused: false,
    currentEpoch: BigInt(e.epochId),
    mint: e.mint,
    vault: e.vault,
    maxClaimFee: BigInt(e.maxFee),
    proofStager: e.proofStager ?? facts.feePayer
  };
  const chain = fakeChain({
    config: options.configEdit ? options.configEdit(config) : config,
    claimed: () => {
      if (state.submitted && options.chainDownAfterSubmit) throw new Error("rpc down");
      return state.claimed;
    },
    ...(options.chainOverride ?? {})
  });

  const claimableBody = () => {
    const body: Record<string, any> = {
      claimant: e.claimant,
      entries: [],
      total_amount: "0",
      cumulative: {
        as_of_epoch: Number(e.epochId),
        cumulative_amount: e.cumulativeAmount,
        claimed_total: e.claimedTotal,
        claimable_now: gross.toString()
      },
      claim_terms: feeLane ? { lane: "claim_with_fee_deduction", fee: e.fee, minimum: "0", claim_ready: true } : null
    };
    return options.claimable ? options.claimable(body) : body;
  };

  const prepareBody = () => {
    const body: Record<string, unknown> = {
      epoch_id: Number(e.epochId),
      claimant: e.claimant,
      amount: e.cumulativeAmount,
      lane: e.lane,
      message: entry.message,
      recent_blockhash: facts.blockhash,
      ...(feeLane ? { fee: e.fee, claimable_now: gross.toString(), net_amount: max0(gross - (fee ?? 0n)).toString() } : {})
    };
    return options.prepare ? options.prepare(body) : body;
  };

  const world = makeWorld({
    chain,
    payout: options.payout,
    x402Payer: options.x402Payer,
    route: async ({ method, path }) => {
      if (method === "GET" && path === "/v1/agents/payout/claimable") return options.claimableReply ?? { status: 200, body: claimableBody() };
      if (method === "POST" && path === "/v1/agents/payout/claim/prepare") return options.prepareReply ?? { status: 200, body: prepareBody() };
      if (method === "POST" && path === "/v1/agents/payout/claim/submit") {
        state.submitted = true;
        const reply: Reply = options.submit
          ? typeof options.submit === "function"
            ? await options.submit()
            : options.submit
          : { status: 200, body: { signature: FAKE_TX } };
        if (options.claimedAfter !== undefined) state.claimed = options.claimedAfter;
        else if (options.landsOnSubmit !== false) state.claimed = cumulative;
        return reply;
      }
      return { status: 404, body: { detail: "no route" } };
    }
  });
  const signer = countingSigner(world, e.claimant);
  return {
    world,
    chain,
    signer,
    state,
    raw,
    run: (input: { maxFee?: bigint; allowKarma?: boolean } = {}) => world.client.payout.claim({ signer, ...input })
  };
}
