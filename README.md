# Delta Exchange Pro Trading Bot 📈

An algorithmic cryptocurrency trading bot for **Delta Exchange India**, running
multiple independent strategies with professional risk management.

Each strategy is fully self-contained — its own config block, its own signal
logic, its own state file and trade log. They never share code or interfere
with each other.

| Strategy | Signal | Default market | Entry point |
|---|---|---|---|
| **EMA Crossover** | 9/21 EMA cross + pullbacks, filtered by volume / RSI / slope / 200 EMA | ETHUSD 5m | `npm start` |
| **Riptide (IFVG)** | LuxAlgo Inversion Fair Value Gap retests | ETHUSD 15m | `npm run start:riptide` |

## 🚀 Quick Start

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Add your API credentials** — create a `.env` file in the project root:
   ```env
   DELTA_API_KEY="your_api_key_here"
   DELTA_API_SECRET="your_api_secret_here"
   ```
   `.env` is gitignored and must never be committed.

   Delta locks API keys to specific IPs. Whitelist your IP under
   **Settings → API Keys**, or orders fail with `ip_not_whitelisted_for_api_key`.

3. **Check the connection**
   ```bash
   npm run check-env    # are the keys loaded?
   npm run balance      # can we reach the account?
   ```

4. **Backtest before risking anything**
   ```bash
   npm run backtest             # EMA Crossover
   npm run backtest:riptide     # Riptide (IFVG)
   ```

5. **Pick a strategy and run it**
   ```bash
   npm start              # EMA Crossover only
   npm run start:riptide  # Riptide (IFVG) only
   npm run start:all      # every enabled strategy (see the warning below)
   ```

Settings for both strategies live in [config.js](config.js) — the EMA keys at
the top level, Riptide inside the `RIPTIDE` block.

## 📋 All Commands

| Command | What it does | Places orders? |
|---|---|---|
| `npm start` | EMA Crossover, live | **yes** |
| `npm run start:riptide` | Riptide (IFVG), live | **yes** |
| `npm run start:all` | All enabled strategies, live | **yes** |
| `npm run backtest` | EMA Crossover backtest | no |
| `npm run backtest:riptide` | Riptide backtest | no |
| `npm run balance` | Wallet balance | no |
| `npm run positions` | Open positions on the exchange | no |
| `npm run products` | Perpetual symbols + product IDs | no |
| `npm run check-env` | Confirm `.env` keys load | no |

---

## 📁 Project Structure

The bot was restructured into modules. **No strategy or business logic was changed** — only moved.

```
config.js               ← ALL settings for every strategy. The file you edit.

bot.js                  ← EMA Crossover, live      (npm start)
bot-riptide.js          ← Riptide (IFVG), live     (npm run start:riptide)
run-all.js              ← every enabled strategy   (npm run start:all)
backtest.js             ← EMA Crossover backtest   (npm run backtest)
backtest-riptide.js     ← Riptide backtest         (npm run backtest:riptide)

src/
  exchange/
    deltaClient.js      Delta REST client: HMAC signing, candles, positions,
                        orders, wallet balance
  core/
    ── shared infrastructure ──
    state.js            Per-strategy open-trade store (createStore)
    tradeLogger.js      Per-strategy event log (createLogger)
    notifier.js         Alert output (stub — swap in Telegram/Discord here)
    sizing.js           Position sizing, fixed or % of wallet
    pineMath.js         Pine-faithful ta.rma / ta.atr / ta.tr
    tradeJournal.js     Structured JSON trade journal
    strategyRunner.js   Generic live runner — used by ALL new strategies

    ── EMA Crossover only (kept frozen for behavioural fidelity) ──
    engine.js           Its poll loop and console output
    indicators.js       Its indicator snapshot
    positionManager.js  Its stop loss / take profit / trailing
    executor.js         Its order placement
    risk.js             Its sizing

  strategies/
    emaCross.js         EMA Crossover rules — LIVE variant      (pure)
    emaCrossBacktest.js EMA Crossover rules — BACKTEST variant  (pure)
    riptide.js          Riptide IFVG rules, live + backtest     (pure)
    riptide.def.js      Riptide config→params adapter

  backtest/
    history.js          Pages back through candle history
    indicators.js       EMA strategy indicators, aligned per bar
    simulator.js        EMA strategy bar-by-bar simulation
    runner.js           EMA strategy report table
    riptideRunner.js    Riptide simulation + report

data/
  trade_state.json              EMA Crossover open trade
  trade_history.json            EMA Crossover event log
  trade_state_riptide.json      Riptide open trade
  trade_history_riptide.json    Riptide event log

scripts/                One-off manual tools (see below)
```

### How the live loop flows

Two independent paths. The EMA strategy keeps its original engine; every new
strategy uses the generic runner.

```
bot.js                                   bot-riptide.js
  └─ core/engine.js                        └─ core/strategyRunner.js
       ── every POLL_INTERVAL_MS ──             ── every POLL_INTERVAL_MS ──
       │                                        │
       ├─ 1. core/positionManager.js            ├─ 1. managePosition()
       │       SL / TP / trailing               │       SL / TP / trailing
       │                                        │
       └─ 2. core/indicators.js                 └─ 2. drop the forming bar
              └─ strategies/emaCross.js               └─ strategies/riptide.js
                   (pure: signal + filters)                (pure: signals)
                   └─ core/executor.js                └─ core/sizing.js
                        └─ core/risk.js                    └─ exchange/deltaClient.js
                             └─ deltaClient.js

                          run-all.js  →  starts both, if enabled
```

Strategy files are **pure functions**: candles or indicator values in, signals
out. They never place orders, read state, or print anything — that all lives in
`core/`. This is the seam you plug a new indicator into.

### ⚠️ Why there are TWO emaCross files

The live bot and the backtester have **always** detected the crossover
differently. That difference predates this restructure and is preserved
deliberately, so that reorganising the code could not silently change how the
live bot trades:

| | Cross is checked on |
|---|---|
| `strategies/emaCross.js` (live) | the **currently forming** candle |
| `strategies/emaCrossBacktest.js` | the **last closed** candle |

**This means backtest results do not exactly describe live behaviour.**
Unifying the two is a real strategy decision, not a refactor — do it on
purpose, and re-run the backtest afterwards.

### Adding a new strategy

See **[Adding the next strategy](#adding-the-next-strategy)** below — Riptide
established the pattern, and it needs no changes to `core/` or `exchange/`.

### Manual tools (`scripts/`)

Standalone helpers, not used by the bot. Each runs on its own:

| Command | Does |
|---|---|
| `npm run balance` | Print wallet balance |
| `npm run positions` | Print raw open positions |
| `npm run products` | List perpetual futures + their product IDs |
| `npm run check-env` | Confirm API keys are loaded from `.env` |
| `node scripts/test.js` | Print the current ETHUSD ticker |
| `node scripts/candles.js` | Dump raw candle response |
| `node scripts/ema.js` | Original standalone EMA experiment (**can place orders**) |
| `node scripts/placeOrder.js` | Original standalone order helper |

### ⚠️ Note on stops

Stop loss and take profit are enforced **in software** on each poll tick —
in `core/positionManager.js` for the EMA strategy, in `core/strategyRunner.js`
for every other. **No stop order rests on the exchange**, so if the bot process
stops, any open position is left completely unprotected. Close positions
manually before shutting the bot down.

---

## 🌊 Strategy 2 — Riptide (Inversion Fair Value Gap)

Ported from *Inversion Fair Value Gaps (IFVG) [LuxAlgo]* (Pine v5, CC BY-NC-SA 4.0, © LuxAlgo).

**Why "Riptide":** a Fair Value Gap is a 3-bar imbalance. When price later closes
straight *through* that gap, the gap has failed and **inverts** — it flips polarity,
so a bullish gap becomes resistance and a bearish gap becomes support. Price then
gets pulled back the other way. A riptide.

```
bearish FVG inverts  →  BULLISH signal  →  BUY
bullish FVG inverts  →  BEARISH signal  →  SELL
```

Run it:

```bash
npm run start:riptide       # live, this strategy only
npm run backtest:riptide    # read-only backtest
```

Settings live in the `RIPTIDE` block of `config.js`. `ATR_PERIOD`,
`ATR_MULTIPLIER` and `SIGNAL_PREFERENCE` map 1:1 onto the TradingView inputs,
so you can match your chart exactly.


### Risk : Reward

Set with `FIXED_RR_RATIO` in the `RIPTIDE` block:

```js
EXIT_MODE: "fixed",
FIXED_RR_RATIO: 2.0,   // 1.0 = 1:1 | 2.0 = 1:2 | 3.0 = 1:3
```

Target = entry ± (`FIXED_RR_RATIO` × stop distance). Set `EXIT_MODE: "trailing"`
to ignore the ratio and trail the stop instead (1R behind, from 2R onward).

**Backtested on ETHUSD 15m, 3000 candles, with 0.05% fee per side.** Profit
factor is the number to read — it is independent of position size:

| R:R | Box stop | ATR stop |
|---|---|---|
| 1:1 | 0.78 ❌ | 0.84 ❌ |
| 1:1.5 | 0.73 ❌ | 0.87 ❌ |
| **1:2** | 0.73 ❌ | **1.05** ✅ |
| **1:3** | 0.86 ❌ | **1.17** ✅ |
| Trailing | 0.92 ❌ | 1.06 ✅ |

Two things fall out of this:

1. **1:1 loses under every stop mode.** It trades most often (154 vs 99), so
   the round-trip fee eats the edge. Higher win rate, negative expectancy.
2. **The stop mode matters more than the ratio.** With `SL_MODE: "box"` every
   ratio loses. The gap boxes on 15m are tight enough that price wicks through
   them. `SL_MODE: "atr"` is what makes 1:2 and 1:3 viable.

So if you want 1:2, pair it with the ATR stop:

```js
SL_MODE: "atr",
FIXED_RR_RATIO: 2.0,
```

Even then 1:2 sits at profit factor 1.05 — a thin edge that live slippage could
erase. 1:3 (PF 1.17) has more room. Forward-test on testnet either way.

Change `FEE_PCT` in config to model your actual fee tier, then re-run
`npm run backtest:riptide`.

### 📒 Trade journal

Every stage of every trade is written to `data/trade_history_riptide.json` as
structured JSON — one record per event, append-only:

| `event` | When | Key fields |
|---|---|---|
| `signal` | A signal closed on a bar | `signal.reason`, `signal.box`, `action` |
| `order_submit` | Immediately **before** the request | `order.request`, `plan` |
| `entry_filled` | Delta accepted the entry | `order.orderId`, `avgFillPrice`, `filledSize` |
| `entry_rejected` | Delta refused it | `error.code`, `error.context`, `error.httpStatus` |
| `exit_filled` | Position closed | `exit.reason`, `pnl.grossUsd`, `pnl.rMultiple` |
| `exit_rejected` | **Close order failed — position may still be open** | `warning`, `error` |
| `trail_sl` | Trailing stop moved | `trail.previousSL`, `trail.newSL`, `rMultiple` |
| `error` | Anything thrown mid-tick | `error` |

`action` on a `signal` record says what the bot did with it: `entering`,
`reversing`, `ignored_same_side`, or `ignored_no_reverse` — so a signal that
was deliberately skipped is still on the record.

Three time formats on every record, because each has a different job:

```json
"ts":      "2026-09-08T05:16:39.039Z",     // ISO-8601 UTC — sorting, machines
"tsEpoch": 1788844599039,                   // unix ms — diffing, charting
"tsLocal": "2026-09-08 10:46:39 GMT+5:30"   // your timezone — match your chart
```

`seq` increments per record so ordering survives same-millisecond writes.

Every entry carries the full **plan** — what the bot intended, so a fill can be
judged against it afterwards:

```json
"plan": {
  "entryPrice": 102, "size": 3,
  "stopLoss": 91.22, "target": 123.56,
  "riskReward": "1:2", "rrRatio": 2,
  "stopMode": "box", "exitMode": "fixed",
  "riskPerContract": 10.78,
  "riskUsd": 0.32, "rewardUsd": 0.65,
  "stopDistancePct": 10.5686
}
```

A rejected order records exactly why, with the API's own error payload:

```json
"order": { "submitted": true, "accepted": false },
"error": {
  "code": "ip_not_whitelisted_for_api_key",
  "httpStatus": 401,
  "context": { "client_ip": "152.57.35.23" }
}
```

**Two safety behaviours worth knowing:**

- `order_submit` is written *before* the HTTP request. If the process dies
  mid-flight you still have a record that an order was attempted — so you can
  reconcile against the exchange rather than guess.
- If a **close** order fails, the state file is deliberately **left intact** so
  the next tick retries. An `exit_rejected` record is written with an explicit
  warning, because the position is probably still open. The old behaviour of
  clearing state regardless would have silently orphaned it.

Reading the journal:

```bash
# every rejected order and why
jq '.[] | select(.event=="entry_rejected") | {ts:.tsLocal, code:.error.code}' \
  data/trade_history_riptide.json

# realised PnL per closed trade
jq '.[] | select(.event=="exit_filled") | {ts:.tsLocal, reason:.exit.reason, pnl:.pnl.grossUsd, r:.pnl.rMultiple}' \
  data/trade_history_riptide.json

# did every signal actually reach the exchange?
jq '[.[] | select(.event=="signal")] | length,
    [.[] | select(.event=="entry_filled")] | length' \
  data/trade_history_riptide.json
```

The EMA strategy still uses the older flat log format in
`data/trade_history.json` — it was left alone to keep its behaviour frozen.


### Files

| File | Role |
|---|---|
| [src/strategies/riptide.js](src/strategies/riptide.js) | The IFVG port. **Pure** — same candles in, same signals out. No orders, no state, no printing. |
| [src/strategies/riptide.def.js](src/strategies/riptide.def.js) | Adapter mapping config keys → strategy params |
| [src/core/pineMath.js](src/core/pineMath.js) | Pine-compatible `ta.rma` / `ta.atr` / `ta.tr` |
| [src/core/strategyRunner.js](src/core/strategyRunner.js) | Generic live runner — polling, position management, orders |
| [src/core/tradeJournal.js](src/core/tradeJournal.js) | Structured JSON journal: signals, orders, fills, rejections, exits |
| [src/backtest/riptideRunner.js](src/backtest/riptideRunner.js) | Backtest, calling the same signal code as live |

### Two things it does better than Strategy 1

1. **Signals only on closed candles.** The indicator reads `close`, so a
   forming bar would repaint. The runner drops the forming bar entirely.
2. **One action per bar.** The runner records `lastBarTime`, so a signal cannot
   be re-fired on every 30-second poll.

Both were verified: replaying the same candles gives identical signals, and
truncating future bars never changes a past signal (no look-ahead).

### Why `pineMath.js` exists

`technicalindicators` does **not** smooth ATR the way TradingView does. Pine's
`ta.atr` is `ta.rma` (Wilder) seeded with an SMA. Using the npm version would
silently drift the gap-size filter away from your chart, so Riptide uses its own
Pine-faithful implementation. **Any future Pine port should use these helpers.**

### Adding the next strategy

The pattern is now fixed, and needs no changes to `core/` or `exchange/`:

1. `src/strategies/yourThing.js` — pure `computeSignals()` / `evaluateLast()`
2. `src/strategies/yourThing.def.js` — the adapter
3. A config block in `config.js`
4. A `bot-yourthing.js` one-liner, and a line in `run-all.js`

---

## ⚠️ Running both strategies at once

```bash
npm run start:all      # every strategy with ENABLED / ENABLE_* set true
```

**Delta holds ONE net position per product per account.** If two strategies
trade the same `PRODUCT_ID`, the exchange nets them while each strategy's state
file still believes it owns a separate trade — so their stops act on a position
that isn't what they think it is.

`run-all.js` therefore **refuses to start** strategies that share a product:

```
⛔ Refusing to start — strategies share a product:
   product 1699: EMA Crossover + Riptide (IFVG)
```

Safe ways to run both:

| Approach | How |
|---|---|
| **Different markets** (recommended) | e.g. EMA on ETHUSD, Riptide on BTCUSD (`npm run products` for IDs) |
| **One at a time** | `npm start` or `npm run start:riptide` |
| **Override** | Set `ALLOW_SAME_PRODUCT = true` in `run-all.js` — you accept the netting risk |

Also note: with `SIZING_MODE: "dynamic"`, each strategy reads the **same** wallet
balance independently, so two strategies at `DYNAMIC_PCT: 500` will each take
that share — combined exposure is the sum.

Each strategy keeps fully separate books:

```
data/trade_state.json            EMA Crossover
data/trade_history.json
data/trade_state_riptide.json    Riptide
data/trade_history_riptide.json
```

---

## 🧠 Core Strategy & Features — Strategy 1 (EMA Crossover)

The foundation of this bot is a **9/21 Exponential Moving Average (EMA) Crossover**. 
- It looks for a "Golden Cross" (Short EMA crosses above Long EMA) to Buy.
- It looks for a "Death Cross" (Short EMA crosses below Long EMA) to Sell.

Because basic crossovers fail in sideways, "choppy" markets, we have added several professional-grade filters to protect your capital.

### 1. The Macro Trend Filter (200 EMA)
*   **What it is:** The bot calculates the 200-period EMA to determine the "macro" (larger scale) trend of the market.
*   **Why it was added:** A common mistake is taking a micro buy signal when the macro market is crashing. 
*   **How it works:** The bot will absolutely refuse to execute a Buy signal if the price is below the 200 EMA. It will refuse to Sell if the price is above the 200 EMA. This ensures you are always trading *with* the momentum of the broader market.

### 2. The Momentum Filter (RSI)
*   **What it is:** The Relative Strength Index (RSI) measures the speed and magnitude of recent price changes to evaluate overvalued or undervalued conditions.
*   **Why it was added:** By the time an EMA crosses, the price has usually already surged. If you buy blindly, you risk buying the absolute top right before a pullback.
*   **How it works:** The bot checks the RSI before entering a trade. If a Buy signal triggers but the RSI is > 70 (Overbought), it cancels the trade. If a Sell signal triggers but the RSI is < 30 (Oversold), it cancels the trade.

### 3. The Fakeout Filter (Volume SMA)
*   **What it is:** A 20-period Simple Moving Average of the trading volume.
*   **Why it was added:** EMAs can cross purely because the market is flat and time is passing, not because of actual buying pressure. These are "fakeouts".
*   **How it works:** A crossover is only validated if the volume of the current candle is strictly higher than the average volume of the last 20 candles. If there is no volume backing the move, the bot ignores it.

### 4. Dynamic Risk Management (ATR Stop Loss)
*   **What it is:** Average True Range (ATR) is an indicator that measures the exact, real-time volatility of an asset.
*   **Why it was added:** Fixed percentage stop losses (like 2%) are dangerous. In a wild market, 2% is too tight and you get stopped out by noise. In a quiet market, 2% is too loose and you take unnecessary losses.
*   **How it works:** The bot calculates your Stop Loss based on volatility. By default, it sets the SL at **1.5x ATR** from your entry price. If the market is moving wildly, your stop loss automatically widens to give the trade room to breathe.

### 5. Automated Profit Securing (Trailing Stop)
*   **What it is:** An active position management system that monitors your trades every 30 seconds.
*   **Why it was added:** To ensure winning trades don't turn into losing trades, and to maximize gains during massive trends.
*   **How it works:** Once your trade reaches a 1:2 Risk-Reward ratio, the bot instantly moves your Stop Loss to a 1:1 profit level. If the trend continues to a 1:3 ratio, it trails the Stop Loss up to 1:2, securing more profit automatically.

### 6. Dynamic Position Sizing
*   **What it is:** The ability to risk a specific percentage of your total wallet balance rather than a fixed number of contracts.
*   **Why it was added:** As your account grows, manually changing the fixed contract size becomes tedious.
*   **How it works:** In `config.js`, set `SIZING_MODE: "dynamic"` and `DYNAMIC_PCT: 10`. The bot will automatically check your Delta wallet balance and calculate exactly how many contracts to buy using 10% of your available funds.

### 7. Crash-Proof State Management
*   **What it is:** A local database (`trade_state.json`) that records your active trades.
*   **Why it was added:** If your computer loses power, your internet drops, or the bot crashes, it needs to remember what trades it was managing.
*   **How it works:** Upon restarting, the bot instantly reads the state file, remembers its entry price and trailing stop loss, and seamlessly resumes managing the open position without skipping a beat.
