# Changelog

## 0.4.1

- Fix: x402 challenges delivered as a top-level `requirements[]` array (the shape the live API returns on `402 Payment Required`) are now parsed. Previously these responses surfaced as `InsufficientQuotaError` and auto-pay never ran; they now throw `X402PaymentRequiredError` with the parsed challenge, and a configured `x402.payer` is invoked.
- `x-payment-required: true` is treated as a payment-required signal even when no details are provided.
- `X402Challenge` gains optional `asset`, `max_timeout_seconds`, `resource`, `description` and `extra` fields.
- Built-in policy checks for `walletAutoPay` are unchanged: challenges without an expiry, replay identifier or request binding are still declined.
