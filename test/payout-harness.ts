import { DevaClient } from "../dist/esm/index.js";
import { base58Encode } from "../dist/esm/payout/base58.js";
import type { PayoutSigner } from "../dist/esm/payout/types.js";

export type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | "drop" | "hang";
export type Route = (request: { method: string; path: string; body: any; apiKey: string }) => Reply | Promise<Reply>;

export const API = "https://api.example.test";

/** Counts what a payout call does: requests, signatures, submits, payer calls. */
export function makeWorld(options: { route: Route; chain?: any; payout?: Record<string, unknown>; apiKey?: string; x402Payer?: boolean }) {
  const world = {
    requests: [] as { method: string; path: string; body: any; apiKey: string }[],
    signs: 0,
    payerCalls: 0,
    count(path: string) {
      return world.requests.filter((r) => r.path === path).length;
    },
    get submits() {
      return world.count("/v1/agents/payout/claim/submit");
    },
    client: undefined as unknown as DevaClient
  };

  const fetchImpl = (async (url: string, init: any) => {
    const path = new URL(url).pathname;
    const body = init.body ? await new Response(init.body).json() : undefined;
    const request = { method: init.method, path, body, apiKey: String(init.headers?.authorization ?? "").replace("Bearer ", "") };
    world.requests.push(request);
    const reply = await options.route(request);
    if (reply === "drop") throw new TypeError("fetch failed");
    if (reply === "hang") {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    }
    const status = reply.status;
    return new Response(status === 204 ? null : JSON.stringify(reply.body ?? {}), {
      status,
      headers: { "content-type": "application/json", ...(reply.headers ?? {}) }
    });
  }) as unknown as typeof fetch;

  world.client = new DevaClient({
    apiKey: options.apiKey ?? "key-one",
    apiBase: API,
    fetch: fetchImpl,
    x402: options.x402Payer
      ? {
          payer: async () => {
            world.payerCalls += 1;
            return { paid: false };
          }
        }
      : undefined,
    payout: { chain: options.chain, confirmDelayMs: 0, ...(options.payout ?? {}) }
  });
  return world;
}

/** A signer that counts signatures and returns 64 zero bytes (the server, not the SDK, verifies signatures). */
export function countingSigner(world: { signs: number }, publicKey: string, signature: Uint8Array = new Uint8Array(64)): PayoutSigner {
  return {
    publicKey,
    sign: () => {
      world.signs += 1;
      return signature.slice();
    }
  };
}

export const fromBase64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"));

/** Reads the fee payer and blockhash straight from a legacy message's bytes. */
export function messageFacts(bytes: Uint8Array): { feePayer: string; blockhash: string } {
  try {
    let offset = 3;
    let count = bytes[offset]!;
    offset += 1;
    if (count & 0x80) {
      count = (count & 0x7f) | (bytes[offset]! << 7);
      offset += 1;
    }
    const feePayer = base58Encode(bytes.subarray(offset, offset + 32));
    const blockhash = base58Encode(bytes.subarray(offset + count * 32, offset + count * 32 + 32));
    return { feePayer, blockhash };
  } catch {
    return { feePayer: "1".repeat(32), blockhash: "1".repeat(32) };
  }
}

export const FAKE_TX = "5".repeat(88);

/** A chain reader whose claimed total can be scripted. */
export function fakeChain(state: { config: any; claimed: bigint | (() => bigint | Promise<bigint>); progressError?: Error; configError?: Error }) {
  const chain = {
    configReads: 0,
    progressReads: 0,
    async getEmissionConfig() {
      chain.configReads += 1;
      if (state.configError) throw state.configError;
      return state.config;
    },
    async getClaimProgress(address: string) {
      chain.progressReads += 1;
      if (state.progressError) throw state.progressError;
      const claimed = typeof state.claimed === "function" ? await state.claimed() : state.claimed;
      return { address: "progress", claimant: address, claimedTotal: claimed, lastEpoch: 0n, claimedAt: 0n };
    }
  };
  return chain;
}
