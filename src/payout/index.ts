import { BitplanetError, createClient, inspectClaimMessage } from "@bitplanet/sdk";
import type { DevaHttpClient } from "../client.js";
import { DevaError } from "../errors.js";
import { base58DecodeExact, base58Encode } from "./base58.js";
import {
  PayoutError,
  isBelowMinimum,
  isFeeExceedsClaim,
  isLaneChanged,
  isNothingOwed,
  isProgressUnavailable,
  isStale,
  parsePayoutError,
  refusalToError,
  type PayoutRefusal
} from "./errors.js";
import { payoutRequest, PayoutTransportError, type PayoutResponse, type PayoutTransport } from "./transport.js";
import type {
  ClaimAmounts,
  ClaimLaneName,
  ClaimResult,
  LinkResult,
  PayoutChain,
  PayoutOptions,
  PayoutSigner,
  PayoutStatus
} from "./types.js";

export { PayoutError, parsePayoutError } from "./errors.js";
export type { PayoutErrorCode, PayoutRefusal } from "./errors.js";
export type * from "./types.js";

const BIND_PREFIX = "deva-payout-bind-v1:";
const BIND_TEMPLATE = "deva-payout-bind-v1:{persona_id}:{payout_pubkey}:{challenge}";
const MIN_SUBMIT_TIMEOUT_MS = 65_000;
const DEFAULT_SUBMIT_TIMEOUT_MS = 70_000;
const DEFAULT_CONFIRM_READS = 4;
const DEFAULT_CONFIRM_DELAY_MS = 5_000;
const CUMULATIVE = "claim_cumulative" as const;
const FEE_LANE = "claim_with_fee_deduction" as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function validAddress(value: unknown): boolean {
  return typeof value === "string" && value.length <= 44 && !!base58DecodeExact(value, 32);
}

function invalid(what: string): PayoutError {
  return new PayoutError({
    code: "invalid_response",
    message: `Unexpected answer from ${what}. Something other than the Deva API may be answering. Nothing was signed.`
  });
}

function big(value: unknown, what: string, field: string): bigint {
  if (typeof value === "string" && /^[0-9]{1,30}$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new PayoutError({
    code: "invalid_response",
    message: `${what} gave an unusable ${field}. Nothing was signed.`
  });
}

function bigOrNull(value: unknown, what: string, field: string): bigint | null {
  return value === null || value === undefined ? null : big(value, what, field);
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(value, 2_147_483_647) : fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Strict base64: canonical alphabet, padding and length, no whitespace. */
function decodeBase64(text: unknown): Uint8Array | undefined {
  if (typeof text !== "string" || text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    return undefined;
  }
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function snapshotSigner(source: PayoutSigner): PayoutSigner {
  const signer = { publicKey: source?.publicKey, sign: source?.sign };
  if (typeof signer.sign !== "function" || typeof signer.publicKey !== "string") {
    throw new PayoutError({ code: "invalid_signer", message: "signer must be { publicKey, sign(bytes) }." });
  }
  if (!base58DecodeExact(signer.publicKey, 32)) {
    throw new PayoutError({ code: "invalid_signer", message: "signer.publicKey must be a base58 address of 32 bytes." });
  }
  return { publicKey: signer.publicKey, sign: signer.sign.bind(source) };
}

/** Signs once, over a copy of the bytes, and returns a checked 64-byte signature. */
async function signOnce(signer: PayoutSigner, bytes: Uint8Array): Promise<Uint8Array> {
  let signature: Uint8Array;
  try {
    signature = await signer.sign(bytes.slice());
  } catch (error) {
    throw new PayoutError({ code: "invalid_signature", message: "The signer failed. Nothing was sent.", cause: error });
  }
  if (!(signature instanceof Uint8Array) || signature.length !== 64) {
    throw new PayoutError({ code: "invalid_signature", message: "The signer must return a 64-byte Ed25519 signature. Nothing was sent." });
  }
  return signature.slice();
}

/** What a transport failure or an unusable answer means for a call that may already have been processed. */
function transportError(what: string, error: unknown): PayoutError {
  return new PayoutError({
    code: "request_failed",
    message: `${what} did not complete (${error instanceof Error ? error.message : "request failed"}).`,
    cause: error
  });
}

/** Payout methods: read the linked address, link a wallet, claim BIP. Each call uses one agent key from start to finish. */
export class PayoutResource {
  private chainClient?: PayoutChain;

  constructor(
    private readonly http: DevaHttpClient,
    private readonly options: PayoutOptions = {}
  ) {}

  private chain(): PayoutChain {
    const chain = this.options.chain;
    if (chain) return chain;
    this.chainClient ??= createClient(this.options.chainOptions);
    return this.chainClient;
  }

  private begin(): { apiKey: string; transport: PayoutTransport } {
    const apiKey = this.http.getApiKey();
    if (!apiKey) {
      throw new DevaError({ code: "client_missing_api_key", message: "No API key configured. Pass apiKey when creating DevaClient." });
    }
    return { apiKey, transport: this.http.getTransport() };
  }

  private async get(transport: PayoutTransport, apiKey: string, path: string): Promise<PayoutResponse> {
    try {
      return await payoutRequest(transport, apiKey, "GET", path);
    } catch (error) {
      throw transportError(`GET ${path}`, error);
    }
  }

  private async post(transport: PayoutTransport, apiKey: string, path: string, body?: unknown): Promise<PayoutResponse> {
    try {
      return await payoutRequest(transport, apiKey, "POST", path, { body });
    } catch (error) {
      throw transportError(`POST ${path}`, error);
    }
  }

  /** Reads where the agent's payout address stands (`GET /v1/agents/payout`). */
  async status(): Promise<PayoutStatus> {
    const { apiKey, transport } = this.begin();
    const response = await this.get(transport, apiKey, "/v1/agents/payout");
    return this.readState(response, "the payout status endpoint");
  }

  private readState(response: PayoutResponse, what: string): PayoutStatus {
    if (response.status !== 200 || response.redirected) throw this.refused(response, what);
    const body = response.body;
    if (
      !isRecord(body) ||
      !(typeof body.payout_pubkey === "string" || body.payout_pubkey === null) ||
      typeof body.earning !== "boolean"
    ) {
      throw invalid(what);
    }
    const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
    return {
      address: body.payout_pubkey,
      earning: body.earning,
      boundVia: text(body.bound_via),
      boundAt: text(body.bound_at),
      walletStatus: text(body.wallet_status)
    };
  }

  private refused(response: PayoutResponse, what: string): PayoutError {
    if (response.redirected) {
      return new PayoutError({
        code: "refused",
        status: response.status,
        message: `${what} answered with a redirect, which is not followed. Check the API base URL.`
      });
    }
    return refusalToError(parsePayoutError(response.status, response.body), what, response.retryAfterSeconds);
  }

  /**
   * Links the signer's address as this agent's payout wallet, without ever replacing one.
   * The same address already linked returns `already_linked`. A different linked address,
   * even one that is not earning, throws and signs nothing.
   */
  async link(input: { signer: PayoutSigner }): Promise<LinkResult> {
    const signer = snapshotSigner(input?.signer);
    const { apiKey, transport } = this.begin();

    const before = this.readState(await this.get(transport, apiKey, "/v1/agents/payout"), "the payout status endpoint");
    if (before.address !== null) {
      if (before.address === signer.publicKey) {
        return { status: "already_linked", address: before.address, earning: before.earning };
      }
      throw new PayoutError({
        code: "payout_already_linked",
        message: `A different payout address (${before.address}) is already linked. Replacing a wallet is not offered. Nothing was signed.`,
        details: { linkedPubkey: before.address, earning: before.earning }
      });
    }

    const challenge = await this.post(transport, apiKey, "/v1/agents/payout/challenge");
    if (challenge.status !== 200 && challenge.status !== 201) throw this.refused(challenge, "the challenge request");
    const body = challenge.body;
    if (
      !isRecord(body) ||
      typeof body.challenge !== "string" ||
      typeof body.persona_id !== "string" ||
      typeof body.message_template !== "string"
    ) {
      throw invalid("the challenge endpoint");
    }
    if (body.message_template !== BIND_TEMPLATE || !body.message_template.startsWith(BIND_PREFIX)) {
      throw new PayoutError({
        code: "invalid_challenge",
        message: "Refusing to sign an unrecognised bind message. The payout key signs nothing but a bind challenge."
      });
    }
    if (!base58DecodeExact(body.challenge, 32)) {
      throw new PayoutError({ code: "invalid_challenge", message: "The bind challenge is not 32 bytes. Nothing was signed." });
    }
    if (!/^[0-9a-fA-F-]{32,40}$/.test(body.persona_id)) {
      throw new PayoutError({ code: "invalid_challenge", message: "The bind challenge names an unusable agent id. Nothing was signed." });
    }

    const message = `${BIND_PREFIX}${body.persona_id}:${signer.publicKey}:${body.challenge}`;
    const signature = await signOnce(signer, new TextEncoder().encode(message));

    let linked: PayoutResponse;
    try {
      linked = await payoutRequest(transport, apiKey, "POST", "/v1/agents/payout/link", {
        body: { payout_pubkey: signer.publicKey, signature: base58Encode(signature) }
      });
      if (linked.redirected || linked.status >= 500 || linked.status === 408 || (linked.status > 201 && linked.status < 300)) throw new Error("Unclear link response");
      if (linked.status === 200 || linked.status === 201) {
        const state = this.readState({ ...linked, status: 200 }, "the link endpoint");
        if (!validAddress(state.address)) throw new Error("Unclear link address");
        if (state.address === signer.publicKey) return { status: "linked", address: state.address, earning: state.earning };
        throw new PayoutError({ code: "link_mismatch", message: "A signature was sent, but the server returned a different address. Check payout.status()." });
      }
    } catch (error) {
      if (error instanceof PayoutError && error.code === "link_mismatch") throw error;
      const after = await this.get(transport, apiKey, "/v1/agents/payout")
        .then((response) => this.readState(response, "the payout status endpoint"))
        .catch(() => undefined);
      if (after?.address === signer.publicKey) return { status: "linked", address: after.address, earning: after.earning };
      // A custom fetch may include credentials or the signature in its original exception.
      if (error instanceof PayoutTransportError) {
        error = new PayoutTransportError(error.message, error.sent, error.timedOut);
      } else if (!(error instanceof PayoutError)) {
        error = new Error("Unclear link response");
      }
      throw new PayoutError({
        cause: error,
        code: error instanceof PayoutError && error.code ? error.code : "request_failed",
        message: "The link message was signed and a signature was sent. The outcome is unknown. Check payout.status() before trying again."
      });
    }

    if ((linked.status === 404 || linked.status === 405) && parsePayoutError(linked.status, linked.body).code === undefined) {
      throw new PayoutError({
        code: "payout_link_unsupported",
        status: linked.status,
        message: "A signature was sent. This server has no create-only link route yet, so nothing was linked. The old bind route is never used."
      });
    }
    const refusal = parsePayoutError(linked.status, linked.body);
    if (linked.status === 409 && refusal.code === "payout_already_linked") {
      throw new PayoutError({
        code: "payout_already_linked",
        status: 409,
        message: "A signature was sent. A different payout address was linked first. Nothing was changed.",
        details: { linkedPubkey: refusal.linkedPubkey }
      });
    }
    if (linked.status === 409 && refusal.code === "payout_binding_changed") {
      throw new PayoutError({
        code: refusal.code,
        status: 409,
        message: "A signature was sent, but the link was removed or replaced. Check payout.status() before trying again."
      });
    }
    throw this.refused(linked, "A signature was sent. The link request");
  }

  /**
   * Claims what the linked wallet is owed. Checks the server's numbers against the chain,
   * inspects the exact bytes, signs only those, submits once and never resubmits.
   */
  async claim(input: { signer: PayoutSigner; maxFee?: bigint; allowKarma?: boolean }): Promise<ClaimResult> {
    const signer = snapshotSigner(input?.signer);
    const maxFee = input.maxFee;
    const allowKarma = input.allowKarma === true;
    if (maxFee !== undefined && (typeof maxFee !== "bigint" || maxFee < 0n)) {
      throw new PayoutError({ code: "invalid_input", message: "maxFee must be a non-negative bigint of base units." });
    }
    const { apiKey, transport } = this.begin();
    const mine = signer.publicKey;

    // 1. What the server says is owed.
    let chain: PayoutChain;
    try {
      chain = this.chain();
    } catch {
      return { status: "unavailable", reason: "chain_unreadable" };
    }
    const read = await this.get(transport, apiKey, "/v1/agents/payout/claimable").catch(() => undefined);
    if (!read || read.status >= 500 || read.status === 408) return { status: "unavailable", reason: "claimable_unavailable" };
    const readResult = this.refusalResult(read);
    if (readResult) return readResult;
    if (read.status !== 200 || read.redirected) throw this.refused(read, "the claimable read");
    const claimable = read.body;
    if (!isRecord(claimable)) throw invalid("the claimable endpoint");
    if (claimable.claimant === null) {
      throw new PayoutError({ code: "payout_not_linked", message: "No payout address is linked to this agent. Call payout.link first. Nothing was signed." });
    }
    if (typeof claimable.claimant !== "string" || !base58DecodeExact(claimable.claimant, 32)) throw invalid("the claimable endpoint");
    const cumulative = claimable.cumulative;
    if (cumulative === null) return { status: "nothing_owed" };
    if (!isRecord(cumulative) || cumulative.claimable_now === undefined) throw invalid("the claimable endpoint");
    const owedNow = bigOrNull(cumulative.claimable_now, "The claimable read", "claimable_now");
    if (owedNow === null) return { status: "unavailable", reason: "server_progress_unavailable" };
    if (claimable.claimant !== mine) {
      throw new PayoutError({
        code: "claimant_mismatch",
        message: `The linked payout address is ${claimable.claimant} but this signer is ${mine}. Nothing was signed.`
      });
    }
    const committed = big(cumulative.cumulative_amount, "The claimable read", "cumulative_amount");
    const epochId = big(cumulative.as_of_epoch, "The claimable read", "as_of_epoch");
    if (epochId > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid("the claimable endpoint");
    if (claimable.claim_terms != null && !isRecord(claimable.claim_terms)) throw invalid("the claimable endpoint");
    const terms = isRecord(claimable.claim_terms) ? claimable.claim_terms : undefined;

    // 2. What the chain says. A failed read means nothing is signed.
    let config;
    let claimedOnChain: bigint;
    try {
      const { paused, maxClaimFee, mint, vault, proofStager } = await chain.getEmissionConfig();
      if (typeof paused !== "boolean" || typeof maxClaimFee !== "bigint" || maxClaimFee < 0n ||
          !validAddress(mint) || !validAddress(vault) || !validAddress(proofStager)) {
        return { status: "unavailable", reason: "chain_unreadable" };
      }
      config = { paused, maxClaimFee, mint, vault, proofStager };
      claimedOnChain = await readClaimedTotal(chain, mine);
    } catch (error) {
      return { status: "unavailable", reason: error instanceof BitplanetError ? `chain_${error.code}` : "chain_unreadable" };
    }
    const gross = committed > claimedOnChain ? committed - claimedOnChain : 0n;
    if (gross !== owedNow) return { status: "stale", reason: "quote_disagrees_with_chain" };
    const claimedQuoted = bigOrNull(cumulative.claimed_total, "The claimable read", "claimed_total");
    if (claimedQuoted !== null && claimedQuoted !== claimedOnChain) return { status: "stale", reason: "quote_disagrees_with_chain" };

    // 3. The server's claim message for this epoch.
    if (gross === 0n) return { status: "nothing_owed" };
    if (config.paused) return { status: "unavailable", reason: "paused" };
    if (terms && terms.lane !== FEE_LANE) return { status: "stale", reason: "lane_changed" };
    if (terms && terms.claim_ready !== true) {
      const minimum = big(terms.minimum, "The claimable read", "minimum");
      if (gross < minimum) return { status: "claim_below_minimum", claimableNow: gross, minimum };
      const fee = big(terms.fee, "The claimable read", "fee");
      if (fee >= gross) return { status: "fee_exceeds_claim", fee, claimableNow: gross };
      return { status: "unavailable", reason: "claim_not_ready" };
    }

    const prepared = await this.post(transport, apiKey, "/v1/agents/payout/claim/prepare", { epoch_id: Number(epochId) })
      .catch(() => undefined);
    if (!prepared || prepared.status === 408 || prepared.status >= 500) return { status: "unavailable", reason: "prepare_unavailable" };
    const preparedResult = this.refusalResult(prepared);
    if (preparedResult) return preparedResult;
    if (prepared.status !== 200 || prepared.redirected) throw this.refused(prepared, "the claim prepare request");
    const prep = prepared.body;
    if (!isRecord(prep)) throw invalid("the prepare endpoint");

    const laneValue: unknown = prep.lane;
    if (laneValue !== CUMULATIVE && laneValue !== FEE_LANE) {
      throw new PayoutError({
        code: "quote_mismatch",
        message: `Prepare answered for lane ${JSON.stringify(laneValue)}, not a cumulative claim. Nothing was signed.`
      });
    }
    const lane: ClaimLaneName = laneValue;
    if ((lane === FEE_LANE) !== (terms !== undefined)) return { status: "stale", reason: "lane_changed" };

    // The lower of the caller's ceiling and the chain's cap.
    const chainCap = config.maxClaimFee;
    const limit = maxFee !== undefined && maxFee < chainCap ? maxFee : chainCap;
    let fee: bigint | undefined;
    let net = gross;
    if (lane === CUMULATIVE) {
      if (!allowKarma) return { status: "karma_authorization_required", lane: CUMULATIVE };
    } else {
      const quoted = big(terms!.fee, "The claimable read", "fee");
      fee = big(prep.fee, "Prepare", "fee");
      if (fee !== quoted) {
        throw new PayoutError({
          code: "quote_mismatch",
          message: `Prepare names a relay fee of ${fee} but the claimable read quoted ${quoted}. Nothing was signed.`
        });
      }
      if (fee >= gross) return { status: "fee_exceeds_claim", fee, claimableNow: gross };
      const minimum = bigOrNull(terms!.minimum, "The claimable read", "minimum");
      if (minimum !== null && gross < minimum) return { status: "claim_below_minimum", claimableNow: gross, minimum, fee };
      const preparedGross = big(prep.claimable_now, "Prepare", "claimable_now");
      if (preparedGross !== gross) return { status: "stale", reason: "quote_disagrees_with_chain" };
      net = gross - fee;
      if (big(prep.net_amount, "Prepare", "net_amount") !== net || net <= 0n) {
        throw new PayoutError({
          code: "quote_mismatch",
          message: `Prepare says this claim pays ${String(prep.net_amount)} but ${gross} owed minus the ${fee} fee is ${net}. Nothing was signed.`
        });
      }
      if (fee > limit) {
        return { status: "fee_above_limit", fee, limit, limitSource: limit === maxFee ? "maxFee" : "chain" };
      }
    }

    if (prep.claimant !== mine) {
      throw new PayoutError({
        code: "claimant_mismatch",
        message: `Prepare names ${String(prep.claimant)} as the claimant but this signer is ${mine}. Nothing was signed.`
      });
    }
    if (big(prep.epoch_id, "Prepare", "epoch_id") !== epochId) {
      throw new PayoutError({ code: "quote_mismatch", message: `Prepare answered for epoch ${String(prep.epoch_id)}, not ${epochId}. Nothing was signed.` });
    }
    if (big(prep.amount, "Prepare", "amount") !== committed) {
      throw new PayoutError({
        code: "quote_mismatch",
        message: `Prepare commits ${String(prep.amount)} but the claimable read says ${committed}. Nothing was signed.`
      });
    }
    const raw = decodeBase64(prep.message);
    if (!raw || raw.length < 32) {
      throw new PayoutError({ code: "invalid_claim_message", message: "Prepare returned a message that is not base64 or is too short. Nothing was signed." });
    }
    const blockhash = prep.recent_blockhash;
    if (typeof blockhash !== "string") throw invalid("the prepare endpoint");

    // 4. Inspect the exact bytes. Only these bytes are signed.
    let inspected;
    try {
      inspected = inspectClaimMessage(raw, {
        claimant: mine,
        lane,
        epochId,
        cumulativeAmount: committed,
        claimedTotal: claimedOnChain,
        mint: config.mint,
        vault: config.vault,
        maxFee: limit,
        // The chain lets only its proof stager pay for a relayed claim, on both lanes.
        proofStager: config.proofStager,
        ...(lane === FEE_LANE ? { fee } : {})
      });
    } catch (error) {
      throw new PayoutError({
        code: "invalid_claim_message",
        message: `Refusing to sign: ${error instanceof Error ? error.message : "the claim message was rejected"}. Nothing was signed.`,
        cause: error
      });
    }
    if (inspected.blockhash !== blockhash) {
      throw new PayoutError({
        code: "blockhash_mismatch",
        message: "The message's blockhash is not the recent_blockhash prepare reported. Nothing was signed."
      });
    }

    // 5. Sign once, submit once.
    const signature = await signOnce(signer, raw);
    const amounts: ClaimAmounts = { lane, epochId: Number(epochId), gross, ...(fee !== undefined ? { fee } : {}), net, signedTotal: committed };
    return this.submit(chain, transport, apiKey, mine, amounts, blockhash, toHex(signature));
  }

  /** API and relayer refusals that are results, not exceptions. */
  private refusalResult(response: PayoutResponse): ClaimResult | undefined {
    if (response.redirected || response.status < 400) return undefined;
    const refusal = parsePayoutError(response.status, response.body);
    return this.refusalToResult(refusal);
  }

  private refusalToResult(refusal: PayoutRefusal): ClaimResult | undefined {
    if (isStale(refusal)) return { status: "stale", reason: "stale_sweep_epoch" };
    if (isLaneChanged(refusal)) return { status: "stale", reason: "lane_changed" };
    if (isNothingOwed(refusal)) return { status: "nothing_owed" };
    if (isFeeExceedsClaim(refusal)) return { status: "fee_exceeds_claim" };
    if (isBelowMinimum(refusal)) {
      return {
        status: "claim_below_minimum",
        ...(refusal.claimableNow !== undefined ? { claimableNow: BigInt(refusal.claimableNow) } : {}),
        ...(refusal.minimum !== undefined ? { minimum: BigInt(refusal.minimum) } : {}),
        ...(refusal.fee !== undefined ? { fee: BigInt(refusal.fee) } : {})
      };
    }
    if (isProgressUnavailable(refusal)) return { status: "unavailable", reason: "claim_progress_unavailable" };
    return undefined;
  }

  private async submit(
    chain: PayoutChain,
    transport: PayoutTransport,
    apiKey: string,
    mine: string,
    amounts: ClaimAmounts,
    blockhash: string,
    signatureHex: string
  ): Promise<ClaimResult> {
    const timeoutMs = Math.max(MIN_SUBMIT_TIMEOUT_MS, finiteOr(this.options.submitTimeoutMs, DEFAULT_SUBMIT_TIMEOUT_MS));

    let response: PayoutResponse;
    try {
      // One attempt: no retries, no payment replay, no redirects.
      response = await payoutRequest(transport, apiKey, "POST", "/v1/agents/payout/claim/submit", {
        body: { epoch_id: amounts.epochId, recent_blockhash: blockhash, signature: signatureHex, lane: amounts.lane },
        timeoutMs
      });
    } catch (error) {
      if (error instanceof PayoutTransportError && !error.sent) {
        return { status: "unavailable", reason: "not_sent" };
      }
      return this.confirm(chain, mine, amounts, error instanceof PayoutTransportError && error.timedOut ? "timed_out" : "connection_dropped");
    }

    if (response.redirected) return this.confirm(chain, mine, amounts, "redirect");

    if (response.status === 200) {
      if (response.unreadable) return this.confirm(chain, mine, amounts, "unreadable_response");
      return this.confirm(chain, mine, amounts, "submitted", transactionOf(response.body));
    }

    if (response.status >= 500 || response.status === 408 || (response.status > 200 && response.status < 300)) {
      return this.confirm(chain, mine, amounts, `http_${response.status}`, transactionOf(response.body));
    }
    const refusal = parsePayoutError(response.status, response.body);
    const known = this.refusalToResult(refusal);
    if (known) return known;
    throw this.refused(response, "A signature was sent. The claim submit");
  }

  /** Re-reads the finalized claimed total. Never resubmits. */
  private async confirm(chain: PayoutChain, mine: string, amounts: ClaimAmounts, why: string, transaction?: string): Promise<ClaimResult> {
    const reads = Math.max(1, Math.floor(finiteOr(this.options.confirmReads, DEFAULT_CONFIRM_READS)));
    const delay = Math.max(0, finiteOr(this.options.confirmDelayMs, DEFAULT_CONFIRM_DELAY_MS));
    let claimed: bigint | undefined;

    for (let attempt = 0; attempt < reads; attempt += 1) {
      if (attempt > 0) await sleep(delay);
      try {
        claimed = await readClaimedTotal(chain, mine);
      } catch {
        continue;
      }
      if (claimed >= amounts.signedTotal) {
        return { status: "settled", ...amounts, claimedTotal: claimed, ...(transaction ? { transaction } : {}) };
      }
    }
    return {
      status: "unconfirmed",
      ...amounts,
      reason: claimed === undefined ? `${why}_chain_unreadable` : why === "submitted" ? "not_visible_yet" : why,
      ...(claimed !== undefined ? { claimedTotal: claimed } : {}),
      ...(transaction ? { transaction } : {})
    };
  }
}

async function readClaimedTotal(chain: PayoutChain, mine: string): Promise<bigint> {
  const { claimant, claimedTotal } = await chain.getClaimProgress(mine);
  if (claimant !== mine || typeof claimedTotal !== "bigint" || claimedTotal < 0n) {
    throw new Error("Invalid claim progress");
  }
  return claimedTotal;
}

function transactionOf(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  for (const field of ["signature", "txSignature", "transaction"]) {
    const value = body[field];
    if (typeof value === "string" && value.length <= 88 && base58DecodeExact(value, 64)) return value;
  }
  return undefined;
}
