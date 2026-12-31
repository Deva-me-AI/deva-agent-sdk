import type { Client as BitplanetClient, ClientOptions as BitplanetClientOptions } from "@bitplanet/sdk";

/**
 * Signs payout messages. `publicKey` is the base58 address of an Ed25519 key and
 * `sign` returns the 64-byte Ed25519 signature over exactly the bytes it is given.
 */
export interface PayoutSigner {
  publicKey: string;
  sign(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

/** The two chain reads a claim needs. A client from `@bitplanet/sdk` fits. */
export type PayoutChain = Pick<BitplanetClient, "getEmissionConfig" | "getClaimProgress">;

export interface PayoutOptions {
  /** Chain reader. Defaults to a `@bitplanet/sdk` client built from `chainOptions`. */
  chain?: PayoutChain;
  /** Options for the default chain reader (RPC URL, genesis, timeout, fetch). */
  chainOptions?: BitplanetClientOptions;
  /** How long to wait for the claim submit, in milliseconds. Never below 65000. */
  submitTimeoutMs?: number;
  /** How many times to re-read the claimed total after a submit. Default 4. */
  confirmReads?: number;
  /** Wait between those reads, in milliseconds. Default 5000. */
  confirmDelayMs?: number;
}

/** Where the agent's payout address stands. */
export interface PayoutStatus {
  /** The linked base58 address, or null when none is linked. */
  address: string | null;
  earning: boolean;
  boundVia: string | null;
  boundAt: string | null;
  walletStatus: string | null;
}

export interface LinkResult {
  /** `linked` when this call linked the address, `already_linked` when it was linked before. */
  status: "linked" | "already_linked";
  address: string;
  earning: boolean;
}

export type ClaimLaneName = "claim_cumulative" | "claim_with_fee_deduction";

/** Base-unit amounts of a claim, as bigint. BIP has 9 decimals. */
export interface ClaimAmounts {
  lane: ClaimLaneName;
  epochId: number;
  /** What this claim pays out before any fee: the cumulative total minus what was already claimed. */
  gross: bigint;
  /** The relay fee taken from the claim. Only on the fee lane. */
  fee?: bigint;
  /** What reaches the wallet. */
  net: bigint;
  /** The wallet's cumulative total this claim signed for. */
  signedTotal: bigint;
}

export type ClaimResult =
  | ({ status: "settled"; transaction?: string; claimedTotal: bigint } & ClaimAmounts)
  | ({
      status: "unconfirmed";
      /** Why settlement is not shown: the answer was unclear, or progress had not reached the signed total. */
      reason: string;
      transaction?: string;
      /** The finalized claimed total at the last read, when a read succeeded. */
      claimedTotal?: bigint;
    } & ClaimAmounts)
  | { status: "nothing_owed" }
  | { status: "claim_below_minimum"; claimableNow?: bigint; minimum?: bigint; fee?: bigint }
  | { status: "fee_exceeds_claim"; fee?: bigint; claimableNow?: bigint }
  | { status: "fee_above_limit"; fee: bigint; limit: bigint; limitSource: "maxFee" | "chain" }
  | { status: "stale"; reason: string }
  | { status: "unavailable"; reason: string }
  | { status: "karma_authorization_required"; lane: "claim_cumulative" };
