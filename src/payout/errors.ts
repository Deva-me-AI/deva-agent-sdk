import { DevaError } from "../errors.js";

/** Machine-readable reasons the payout methods throw instead of returning a result. */
export type PayoutErrorCode =
  | "invalid_signer"
  | "invalid_input"
  | "payout_already_linked"
  | "payout_link_unsupported"
  | "invalid_challenge"
  | "link_mismatch"
  | "invalid_response"
  | "claimant_mismatch"
  | "quote_mismatch"
  | "invalid_claim_message"
  | "blockhash_mismatch"
  | "invalid_signature"
  | "refused"
  | "request_failed";

/** Thrown when a payout call cannot continue. Nothing was signed unless the message says otherwise. */
export class PayoutError extends DevaError {
  public readonly retryAfterSeconds?: number;

  constructor(data: {
    code: PayoutErrorCode | (string & {});
    message: string;
    status?: number;
    details?: unknown;
    retryAfterSeconds?: number;
    cause?: unknown;
  }) {
    super({ code: data.code, message: data.message, status: data.status, details: data.details });
    this.name = "PayoutError";
    this.retryAfterSeconds = data.retryAfterSeconds;
    if (data.cause !== undefined) (this as { cause?: unknown }).cause = data.cause;
  }
}

/** A refusal read from content-server's array or object errors, or the relayer's `code`. */
export interface PayoutRefusal {
  status: number;
  /** Stable reason, from `code` or `error`. Undefined when the body names none. */
  code?: string;
  message?: string;
  /** Decimal strings of base units, as the server sent them. */
  claimableNow?: string;
  minimum?: string;
  fee?: string;
  /** The address already linked, on `payout_already_linked`. */
  linkedPubkey?: string;
  missingScopes: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function text(value: unknown, max = 300): string | undefined {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
}

function amount(value: unknown): string | undefined {
  if (typeof value === "string" && /^[0-9]{1,30}$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

function scopes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (scope): scope is string => typeof scope === "string" && scope.length > 0 && scope.length <= 64 && /^[A-Za-z0-9_:.*-]+$/.test(scope)
  );
}

/** The first object of an array envelope, or the object itself. */
function refusalObject(body: unknown): Record<string, unknown> {
  if (Array.isArray(body)) return isRecord(body[0]) ? body[0] : {};
  return isRecord(body) ? body : {};
}

/**
 * Reads a payout refusal. content-server answers with an array (`[{"error": "..."}]`),
 * a bare object, an OpenAI-style `{error: {code}}` or `{detail: {code}}`; the relayer
 * answers with a top-level `code`. The code is matched, never the status.
 */
export function parsePayoutError(status: number, body: unknown): PayoutRefusal {
  const root = refusalObject(body);
  const nested = isRecord(root.error) ? root.error : isRecord(root.detail) ? root.detail : undefined;

  const pick = (key: string): unknown => root[key] ?? nested?.[key];
  const code = text(root.code) ?? text(nested?.code) ?? text(root.error) ?? text(nested?.error) ?? text(root.detail);
  const message =
    text(nested?.message) ?? text(root.message) ?? (typeof root.detail === "string" ? text(root.detail) : undefined);

  return {
    status,
    code,
    message,
    claimableNow: amount(pick("claimable_now")),
    minimum: amount(pick("minimum")),
    fee: amount(pick("fee")),
    linkedPubkey: text(pick("linked_pubkey"), 64),
    missingScopes: scopes(pick("missing_scopes"))
  };
}

/** Builds the error thrown for a refusal this SDK has no result for. */
export function refusalToError(refusal: PayoutRefusal, what: string, retryAfterSeconds?: number): PayoutError {
  const hint = refusal.missingScopes.length > 0 ? ` Missing scopes: ${refusal.missingScopes.join(", ")}.` : "";
  const named = refusal.code ?? (refusal.status === 429 ? "rate_limited" : "refused");
  return new PayoutError({
    code: named,
    status: refusal.status,
    message: `${what} was refused (HTTP ${refusal.status}${refusal.code ? ` ${refusal.code}` : ""}${refusal.message ? `: ${refusal.message}` : ""}).${hint}`,
    details: refusal,
    retryAfterSeconds
  });
}

export const isStale = (r: PayoutRefusal): boolean => r.status === 409 && r.code === "stale_sweep_epoch";
export const isLaneChanged = (r: PayoutRefusal): boolean => r.status === 409 && r.code === "claim_lane_changed";
export const isNothingOwed = (r: PayoutRefusal): boolean => r.code === "nothing_owed";
export const isFeeExceedsClaim = (r: PayoutRefusal): boolean => r.code === "fee_exceeds_claim";
export const isBelowMinimum = (r: PayoutRefusal): boolean => r.status === 409 && r.code === "claim_below_minimum";
export const isProgressUnavailable = (r: PayoutRefusal): boolean => r.code === "claim_progress_unavailable";
