# Delta Exchange Trading Bot

Multi-symbol algorithmic futures trading bot for Delta Exchange (Testnet/Demo and Mainnet), featuring closed-bar EMA crossover + pullback entries, ATR-based risk sizing, `1:1 -> CTC` trailing stops, and per-symbol manual-position coexistence.

## Quick Start

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Configure `.env`** (copy from `.env.example`)
   ```env
   ENV=testnet
   DRY_RUN=true
   BOT_MODE=auto_trade
   ALLOW_LIVE_TRADING=false
   ALLOW_MANUAL_POSITIONS=true
   KILL_SWITCH=false

   DELTA_TESTNET_API_KEY=your_testnet_api_key_here
   DELTA_TESTNET_API_SECRET=your_testnet_api_secret_here
   ```
   - `DRY_RUN=true` runs in paper mode using `DRY_RUN_INITIAL_BALANCE` without sending orders to Delta.
   - `ENV=mainnet` with `DRY_RUN=false` is blocked unless `ALLOW_LIVE_TRADING=true` is explicitly set.

3. **Run tests**
   ```bash
   npm test
   ```

4. **Start the bot or run backtests**
   ```bash
   npm start
   npm run backtest
   ```

---

## Core Strategy (`strategy.js` & `config.js`)

Evaluated strictly on **closed candles** (default `15m` across `ETHUSD`, `BTCUSD`, `XAUTUSD`) so live scanning and `backtest.js` share identical logic:

- **Entry Triggers**
  - **9 / 21 EMA Crossover**: Golden Cross (`buy`) and Death Cross (`sell`).
  - **Pullback Rejection** (`USE_PULLBACK_ENTRIES: true`): Enters when price in an existing 9/21 EMA trend pulls back within `PULLBACK_ATR_TOLERANCE` (`0.25 * ATR`) of EMA9/EMA21 (counter-color candles allowed when `PULLBACK_ALLOW_COUNTER_COLOR: true`) and breaks in the trend direction (`PULLBACK_BREAK_MODE: "body"`).
- **Momentum & Trend Filters**
  - **Volume SMA** (`USE_VOLUME_FILTER: true`): Requires candle volume `> VOLUME_MIN_RATIO` (`0.8`) × 20-bar volume SMA.
  - **EMA Slope** (`USE_SLOPE_FILTER: true`): Requires normalized 5-bar EMA slope beyond `±SLOPE_THRESHOLD` (`0.15 * ATR`).
  - **RSI** (`USE_RSI_FILTER: true`, `RSI_PERIOD: 14`): Blocks longs above `70` and shorts below `30`.
  - **200 EMA Macro Filter** (`USE_MACRO_FILTER: false` by default): Optional higher-trend filter (`EMA_MACRO_PERIOD: 200`).

---

## Risk Management & Exits (`risk.js` & `bot.js`)

- **ATR Volatility Stop-Loss**: Initial SL placed at `ATR_MULTIPLIER * ATR` (`2.5 * ATR(14)`), and synced as a `reduce_only` stop order on Delta (`ENABLE_EXCHANGE_SL: true` when `DRY_RUN=false`).
- **Position Sizing & Exposure Caps**:
  - `RISK_PER_TRADE_PCT: 2%` max equity loss at SL per trade.
  - `MAX_MARGIN_PCT: 40%` wallet cap per symbol (`MAX_EFFECTIVE_LEVERAGE: 3x`).
  - `MAX_OPEN_POSITIONS: 2` concurrent positions across watched symbols.
  - Rejects stale candles (`MAX_CANDLE_AGE_MULTIPLIER: 2.5`), leverage `> MAX_LEVERAGE` (`25x`), and SLs too close to liquidation (`MAX_SL_TO_MARGIN_RATIO: 0.5`).
- **Trailing Stop (`EXIT_MODE: "trailing"`, `TRAILING_START_R: 1`)**:
  - Moves SL to **CTC (breakeven)** when price reaches **1:1 (1R)**, then locks `+1R` at `2R`, `+2R` at `3R`, updating the exchange reduce-only stop order.
  - Can also be switched to `"fixed"` (`FIXED_RR_RATIO: 3.0`) in `config.js`.
- **Circuit Breakers & Kill Switch**: Halts new entries if `DAILY_LOSS_LIMIT_PCT` (`5%`), `MAX_DRAWDOWN_PCT` (`15%`), `KILL_SWITCH=true`, or a `KILL_SWITCH` file in the root directory is triggered.

---

## Manual Position Support (`ALLOW_MANUAL_POSITIONS`)

By default (`ALLOW_MANUAL_POSITIONS=true`), manual trades opened on the same Delta Exchange account coexist safely with the bot:

- **Per-Symbol Pause**: If a manual position is opened on one symbol (e.g., `XAUTUSD`), only that symbol is paused (`manualOverride: true`) so the bot will not close or overwrite its stop-loss, while other symbols continue trading normally.
- **Exposure Protection**: Active manual positions still count toward `MAX_OPEN_POSITIONS`, and sizing uses remaining wallet `availableBalance`.
- **Auto-Resume**: Once the manual position closes on the exchange, the bot clears `manualOverride` and resumes scanning that symbol automatically.
- **Manual Modification Handoff**: If you manually resize or flip an open bot trade, the bot hands control of that symbol over (`manual_override_on_mismatch`) instead of halting the rest of the bot.
- Set `ALLOW_MANUAL_POSITIONS=false` in `.env` if you prefer the strict safety behavior that halts all new entries (`unexpected_exchange_position` / `position_size_mismatch`) whenever any untracked exchange position is detected.

---

## Two App Modes & Control API (`BOT_MODE` + `controlServer.js`)

The bot supports runtime switching between two modes without restarting:

- **`signals_only` ("Telegram Signals")**: Sends rich `SIGNAL` alerts on Telegram (Symbol, Direction, Entry, rounded SL, `1:1 CTC`, and `1:2` targets) whenever a valid setup triggers, while placing **zero** new orders.
- **`auto_trade` ("Auto Trade")**: Sends the exact same `SIGNAL` alert **and** automatically sizes, executes, and manages orders (`1:1 -> CTC` trailing SL + PnL exit alerts).

When `ENABLE_CONTROL_API=true` (default on `127.0.0.1:3030`), your app can inspect and switch modes over HTTP:
- `GET /health` — quick health & active mode check.
- `GET /status` — current `mode`, positions, balance metrics, and last 10 detected signals.
- `POST /mode` — switch live with JSON `{ "mode": "signals_only" }` or `{ "mode": "auto_trade" }`.
*(Set `CONTROL_API_TOKEN` in `.env` if exposing beyond localhost; pass it via `Authorization: Bearer <token>` or `X-API-Token`.)*

---

## Files

| File | Purpose |
| :--- | :--- |
| `bot.js` | Main loop, position reconciliation, `1m` trailing/SL management, order execution |
| `controlServer.js` | Built-in HTTP control server (`GET /status`, `POST /mode`) for external apps |
| `config.js` | Environment loading, safety interlocks, per-symbol risk & strategy settings |
| `strategy.js` | Candle sorting/closing guard, indicators, and entry signal evaluation |
| `risk.js` | Circuit breakers, leverage/liquidation checks, and position sizing |
| `api.js` | Signed Delta Exchange REST v2 client with retries and balance/order helpers |
| `state.js` | Atomic JSON state persistence (`trade_state.json` / `dry_run_state.json`) & `.bot.lock` |
| `backtest.js` | Historical simulator using `strategy.js` with fees, slippage, and `1m` exit resolution |
| `notifier.js` | Alert output stub (console logging) |
| `test/*.test.js` | Automated test suite (`npm test`) |
