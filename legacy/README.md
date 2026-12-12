# Legacy Prototype Scripts

These files were archived from the repository root during Phase 0 hardening:

- `ema.js`: Early 1h EMA prototype with undefined `generateSignature` and `API_KEY` references (runtime error).
- `placeOrder.js`: Early hardcoded order script (`product_id: 1699`, `size: 2`) that printed HMAC signature payloads to stdout.

Use `bot.js` (with `DRY_RUN=true` by default) and `api.js` instead.
