# Changelog

## 0.5.0

- Add payouts. `client.payout.status()` reads the linked payout address, `client.payout.link({ signer })` links a wallet, and `client.payout.claim({ signer, maxFee?, allowKarma? })` claims BIP on Bitplanet Simulation Net. Simulation Net may reset, has no uptime promise, and its rewards are not exchangeable yet.
- `link` never replaces a wallet. The same address already linked returns `already_linked`; a different one, even when it is not earning, throws and signs nothing. It uses a create-only server route and never falls back to the old bind route.
- `claim` reads the claimed total and limits from the chain, checks every figure the server quotes against it, inspects the exact bytes with `@bitplanet/sdk`, signs only those bytes, sends the submit once, and never resubmits. After an unclear answer it re-reads the claimed total and returns `settled` or `unconfirmed`. On the karma lane it returns `karma_authorization_required` and signs nothing unless `allowKarma` is `true`.
- Refusals that are not faults are results, not exceptions: `nothing_owed`, `claim_below_minimum`, `fee_exceeds_claim`, `fee_above_limit`, `stale`, `unavailable`.
- New Node-only entry point `@deva-me/agent-sdk/node` with `loadPayoutKey()` and `createPayoutKey()`, using the 32-byte hex key file at `~/.deva/payout.key`. Nothing creates a key implicitly. The main entry does not import any Node module.
- New dependency: `@bitplanet/sdk`. Both entry points provide separate ESM and CommonJS declarations for TypeScript.
- The release workflow now publishes the tarball it inspected instead of rebuilding it.

## 0.4.1

- Fix: x402 challenges delivered as a top-level `requirements[]` array (the shape the live API returns on `402 Payment Required`) are now parsed. Previously these responses surfaced as `InsufficientQuotaError` and auto-pay never ran; they now throw `X402PaymentRequiredError` with the parsed challenge, and a configured `x402.payer` is invoked.
- `x-payment-required: true` is treated as a payment-required signal even when no details are provided.
- `X402Challenge` gains optional `asset`, `max_timeout_seconds`, `resource`, `description` and `extra` fields.
- Built-in policy checks for `walletAutoPay` are unchanged: challenges without an expiry, replay identifier or request binding are still declined.
