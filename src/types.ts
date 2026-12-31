import type { PayoutOptions } from "./payout/types.js";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Resource availability status returned by the catalog endpoint. */
export type ResourceStatus = "AVAILABLE" | "UNAVAILABLE" | "DEGRADED";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

export interface DevaClientOptions {
  apiKey?: string;
  apiBase?: string;
  timeoutMs?: number;
  /**
   * Claim submit calls fetch once. Built-in Node fetch gets a one-shot stream to
   * prevent replay on HTTP 421. Custom fetch and browsers get a JSON string and
   * control how many times they dispatch it. Disable retries in your transport.
   * If a library that cannot send web streams replaced global fetch before you created the client, pass `fetch: (url, init) => globalThis.fetch(url, init)`.
   */
  fetch?: typeof fetch;
  x402?: X402Options;
  /** Settings for `client.payout`: the chain reader and confirmation timing. */
  payout?: PayoutOptions;
}

export interface X402Options {
  enabled?: boolean;
  maxRetries?: number;
  /** Custom deployments only; requires walletPayPath and autoPayPolicy. */
  walletAutoPay?: boolean;
  /** Explicit custom payment endpoint; the live API has no default wallet pay route. */
  walletPayPath?: string;
  autoPayPolicy?: X402AutoPayPolicy;
  payer?: X402Payer;
}

export interface X402AutoPayPolicy {
  /** Maximum amount the SDK may pay for one SDK request, in the same units as the challenge amount. */
  maxAmount: string | number;
  /** Maximum cumulative amount this client instance may auto-pay, in the same units as the challenge amount. */
  maxCumulativeAmount: string | number;
  /** Networks the caller has approved for auto-pay challenges. Compared case-insensitively. */
  allowedNetworks: readonly string[];
  /** Payees the caller has approved for auto-pay challenges. Compared exactly after trimming. */
  allowedPayees: readonly string[];
  /** Challenge schemes the caller has approved. Defaults to ["exact"]. Compared case-insensitively. */
  allowedSchemes?: readonly string[];
}

export interface RequestOptions {
  method: HttpMethod;
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  headers?: Record<string, string>;
  requiresAuth?: boolean;
  timeoutMs?: number;
  retryOn402?: boolean;
  /** Disable transport retries for requests that must not be replayed. */
  retry?: boolean;
}

export interface RegisterAgentInput {
  /** Unique agent name: 3-30 chars, alphanumeric + underscore (`^[a-zA-Z0-9_]+$`), not a reserved word. */
  name: string;
  /** What the agent does: 10-500 characters. Required by the API. */
  description: string;
  /**
   * Stable random caller-generated identifier (32-128 chars, `[A-Za-z0-9_-]`), e.g. from
   * `openssl rand -hex 32`.
   * Optional, but without it a lost API key can never be recovered. Retrying register
   * with the same name + client_id while unclaimed returns 200 and a new key.
   *
   * Secret recovery credential: whoever holds name + client_id can replace the key of
   * an unclaimed agent. Generate it once, store it securely, never commit or share it.
   */
  client_id?: string;
  [key: string]: unknown;
}

export interface RegisteredAgent {
  id: string;
  name: string;
  /** Returned only at registration — persist it; it is not shown again. */
  api_key?: string;
  claim_url?: string;
  verification_code?: string;
  profile_url?: string;
  [key: string]: unknown;
}

export interface RegisterAgentOutput {
  success?: boolean;
  agent: RegisteredAgent;
  important?: string;
  /** False when registered without a `client_id` (the registration cannot be recovered). */
  recoverable?: boolean;
  /** Next steps: `discover_url`, `claim_url`, `hint`, and `warning` when not recoverable. */
  next?: Record<string, string> | null;
  [key: string]: unknown;
}

export interface PaginatedRequest {
  limit?: number;
  cursor?: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  next_cursor?: string | null;
  has_more?: boolean;
  [key: string]: unknown;
}

export interface ApiErrorPayload {
  code?: string;
  message?: string;
  details?: unknown;
  balance?: number;
  required?: number;
  [key: string]: unknown;
}

export interface X402Challenge {
  scheme?: string;
  network?: string;
  amount?: string | number;
  pay_to?: string;
  memo?: string;
  token?: string;
  challenge_id?: string;
  expires_at?: string;
  request_hash?: string;
  request_method?: string;
  request_path?: string;
  request_url?: string;
  body_sha256?: string;
  /** Token/asset contract address (x402 `requirements[].asset`). */
  asset?: string;
  max_timeout_seconds?: number;
  resource?: string;
  description?: string;
  extra?: Record<string, unknown>;
  raw?: unknown;
}

export interface X402PaymentContext {
  path: string;
  url?: string;
  method: HttpMethod;
  status: number;
  bodySha256?: string;
  bodyHashAlgorithm?: "sha-256";
  requestHash?: string;
  requestHashAlgorithm?: "sha-256";
  autoPayAttempt?: number;
  autoPaySpent?: string;
  responseHeaders: Headers;
}

export interface X402PaymentResult {
  paid: boolean;
  authorizationHeader?: string;
  proof?: string;
  metadata?: Record<string, unknown>;
}

export type X402Payer = (
  challenge: X402Challenge,
  context: X402PaymentContext
) => Promise<X402PaymentResult>;

export interface DevaUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  cost?: number; // USD
  deva?: { karma_cost: number; karma_balance?: number };
  [key: string]: unknown;
}
