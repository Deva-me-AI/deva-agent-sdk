import { test } from "node:test";
import assert from "node:assert/strict";
import { DevaClient, InsufficientQuotaError, X402PaymentRequiredError } from "../dist/esm/index.js";
import { parseX402Challenge } from "../dist/esm/x402.js";

// Captured from a live keyless 402 response.
const LIVE_BODY = {
  error: "Payment Required",
  credits_cost: 0.005,
  usdc_amount: "5000",
  requirements: [
    {
      scheme: "exact",
      network: "eip155:8453",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      amount: "5000",
      pay_to: "0x9019384D4175c6e2F8C62A1Cc625acf37Eae216f",
      max_timeout_seconds: 300,
      extra: { name: "USD Coin", version: "2", resource: "https://api.deva.me/v1/agents/resources/search", method: "POST" }
    }
  ],
  description: "Pay 0.005000 USDC for 0.0050 credits"
};
const LIVE_HEADERS = { "content-type": "application/json", "x-payment-required": "true", "x-deva-credits-cost": "0.0050" };

function res(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

test("parses the live top-level requirements[] challenge", () => {
  const c = parseX402Challenge(res(402, LIVE_BODY, LIVE_HEADERS), LIVE_BODY);
  assert.ok(c);
  assert.equal(c.scheme, "exact");
  assert.equal(c.network, "eip155:8453");
  assert.equal(c.amount, "5000");
  assert.equal(c.pay_to, "0x9019384D4175c6e2F8C62A1Cc625acf37Eae216f");
  assert.equal(c.asset, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(c.max_timeout_seconds, 300);
  assert.equal(c.resource, "https://api.deva.me/v1/agents/resources/search");
  assert.equal(c.description, "Pay 0.005000 USDC for 0.0050 credits");
});

test("accepts camelCase payTo and picks the exact scheme from several requirements", () => {
  const body = { requirements: [{ scheme: "other", network: "n", amount: "1", payTo: "0xa" }, { scheme: "exact", network: "n", amount: "2", payTo: "0xb", maxTimeoutSeconds: 60 }] };
  const c = parseX402Challenge(res(402, body), body);
  assert.equal(c?.amount, "2");
  assert.equal(c?.pay_to, "0xb");
  assert.equal(c?.max_timeout_seconds, 60);
});

test("legacy formats still parse", () => {
  const nested = { error: { payment_challenge: { scheme: "exact", network: "base", amount: "7", pay_to: "0xabc", challenge_id: "c1" } } };
  assert.equal(parseX402Challenge(res(402, nested), nested)?.challenge_id, "c1");
  const top = { x402: { scheme: "exact", amount: 3, payTo: "0xdef" } };
  assert.equal(parseX402Challenge(res(402, top), top)?.pay_to, "0xdef");
  const c = parseX402Challenge(res(402, { error: "x" }, { "x-payment-scheme": "exact", "x-payment-pay-to": "0xh", "x-payment-amount": "9" }), { error: "x" });
  assert.equal(c?.pay_to, "0xh");
});

test("x-payment-required header alone is a payment-required signal", () => {
  assert.ok(parseX402Challenge(res(402, { error: "Payment Required" }, { "x-payment-required": "true" }), { error: "Payment Required" }));
});

test("no challenge returns undefined", () => {
  assert.equal(parseX402Challenge(res(402, { error: "Payment Required" }), { error: "Payment Required" }), undefined);
  assert.equal(parseX402Challenge(res(402, { requirements: [] }), { requirements: [] }), undefined);
});

test("live 402 throws X402PaymentRequiredError carrying the challenge", async () => {
  const client = new DevaClient({
    apiKey: "deva_test",
    fetch: (async () => res(402, LIVE_BODY, LIVE_HEADERS)) as unknown as typeof fetch
  });
  await assert.rejects(
    () => client.embeddings.create({ model: "m", input: "hi" }),
    (err: unknown) => err instanceof X402PaymentRequiredError && (err as any).paymentChallenge?.amount === "5000"
  );
});

test("402 with no challenge stays InsufficientQuotaError", async () => {
  const client = new DevaClient({
    apiKey: "deva_test",
    fetch: (async () => res(402, { error: "Payment Required" })) as unknown as typeof fetch
  });
  await assert.rejects(
    () => client.embeddings.create({ model: "m", input: "hi" }),
    (err: unknown) => err instanceof InsufficientQuotaError && !(err instanceof X402PaymentRequiredError)
  );
});

test("auto-pay with a mocked payer retries with the payment header", async () => {
  const seen: Array<Record<string, string>> = [];
  const payerCalls: unknown[] = [];
  const client = new DevaClient({
    apiKey: "deva_test",
    x402: {
      payer: async (challenge) => {
        payerCalls.push(challenge);
        return { paid: true, authorizationHeader: "signed-payment" };
      }
    },
    fetch: (async (_url: unknown, init?: RequestInit) => {
      const headers = { ...(init?.headers as Record<string, string>) };
      seen.push(headers);
      return headers["x-payment-authorization"]
        ? res(200, { data: [] }, { "content-type": "application/json" })
        : res(402, LIVE_BODY, LIVE_HEADERS);
    }) as unknown as typeof fetch
  });
  assert.deepEqual(await client.embeddings.create({ model: "m", input: "hi" }), { data: [] });
  assert.equal(payerCalls.length, 1);
  assert.equal((payerCalls[0] as any).pay_to, "0x9019384D4175c6e2F8C62A1Cc625acf37Eae216f");
  assert.equal(seen.length, 2);
  assert.equal(seen[1]["x-payment-authorization"], "signed-payment");
});
