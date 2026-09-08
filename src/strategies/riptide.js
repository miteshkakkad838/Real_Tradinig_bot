/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  RIPTIDE  —  Inversion Fair Value Gap (IFVG)
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * Ported from "Inversion Fair Value Gaps (IFVG) [LuxAlgo]" (Pine v5),
 * CC BY-NC-SA 4.0, © LuxAlgo.
 *
 * WHAT IT TRADES
 *   A Fair Value Gap is a 3-bar imbalance. When price later closes straight
 *   through that gap, the gap has FAILED — it "inverts" and flips polarity:
 *   a bullish gap becomes resistance, a bearish gap becomes support. Riptide
 *   trades that flip — price gets pulled back the other way, like a riptide.
 *
 *   A bearish FVG that inverts  → BULLISH signal → BUY
 *   A bullish FVG that inverts  → BEARISH signal → SELL
 *
 * COMPLETELY SEPARATE from src/strategies/emaCross.js. It shares no
 * indicators, no filters, no config keys and no state file. Nothing here
 * reads or affects the EMA strategy.
 *
 * PURE MODULE — replaying the same candles always gives the same signals.
 * It places no orders, holds no state between calls, and prints nothing.
 * Live trading and backtesting both call computeSignals(), so a backtest
 * genuinely describes live behaviour.
 *
 * ── FAITHFULNESS NOTES (subtle Pine semantics that are easy to get wrong) ──
 *
 * 1. In Pine's inv_manage(), `_dir` and `st` are read into LOCAL copies
 *    before `value.dir` / `value.state` are mutated. So on the bar an FVG
 *    inverts, the direction flip happens but every later check in that same
 *    iteration still sees the OLD values — meaning a signal can never fire
 *    on the flip bar itself. That is reproduced exactly below.
 *
 * 2. The ATR filter is `nz(ta.atr(200) * atr_multi, cum(high-low)/(n+1))`.
 *    The multiplier applies ONLY to the ta.atr branch — the fallback used
 *    during warm-up is the raw running mean range, un-multiplied.
 *
 * 3. The signal check runs BEFORE the invalidation/removal check on the same
 *    bar, so a bar can both fire a signal and then retire the box.
 */

const { atr, cumulativeMeanRange } = require("../core/pineMath");

const NAME = "Riptide (IFVG)";

const DEFAULTS = {
    atrPeriod: 200,          // ta.atr(200)
    atrMultiplier: 0.25,     // "ATR Multiplier" input
    signalPreference: "Close", // "Close" | "Wick"  ("Signal Preference" input)
    buffer: 100              // Pine's `buffer` — how many FVGs to keep in memory
};

/**
 * Pine: fvg_manage() — promotes an FVG to the inversion list once price has
 * closed through it (body basis, not wick).
 */
function fvgManage(ary, invAry, cTop, cBot, i, buffer) {
    if (ary.length >= buffer) ary.shift();

    for (let k = ary.length - 1; k >= 0; k--) {
        const value = ary[k];
        const dir = value.dir;

        if (dir === 1 && cBot < value.bot) {
            value.xVal = i;
            invAry.push(ary.splice(k, 1)[0]);
        }
        if (dir === -1 && cTop > value.top) {
            value.xVal = i;
            invAry.push(ary.splice(k, 1)[0]);
        }
    }
}

/**
 * Pine: inv_manage() — flips a freshly inverted FVG, then on later bars
 * fires the retest signal and retires the box once invalidated.
 *
 * Returns { fire, boxes } — boxes are the inverted gaps that fired this bar,
 * newest first (Pine iterates the array newest → oldest).
 */
function invManage(ary, bar, wt, i, buffer) {
    let fire = false;
    const boxes = [];

    if (ary.length >= buffer) ary.shift();

    for (let k = ary.length - 1; k >= 0; k--) {
        const value = ary[k];
        const bxTop = value.top;
        const bxBot = value.bot;

        // Local copies, read BEFORE mutation — see faithfulness note 1.
        const dir = value.dir;
        const st = value.state;

        if (st === 0 && dir === 1) {
            value.state = 1;
            value.dir = -1;
        }
        if (dir === -1 && st === 0) {
            value.state = 1;
            value.dir = 1;
        }
        if (st >= 1) {
            value.right = i;
        }

        // wt ? high : close[1]   /   wt ? low : close[1]
        const refBear = wt ? bar.high : bar.closePrev;
        const refBull = wt ? bar.low : bar.closePrev;

        // Bearish retest: closed back below the inverted gap
        if (dir === -1 && st === 1 &&
            bar.close < bxBot && refBear >= bxBot && refBear < bxTop) {
            fire = true;
            boxes.push({ top: bxTop, bot: bxBot, mid: value.mid, left: value.left });
        }

        // Bullish retest: closed back above the inverted gap
        if (dir === 1 && st === 1 &&
            bar.close > bxTop && refBull <= bxTop && refBull > bxBot) {
            fire = true;
            boxes.push({ top: bxTop, bot: bxBot, mid: value.mid, left: value.left });
        }

        // Invalidated — body has run clean through the far side
        if (st >= 1 && ((dir === -1 && bar.cTop > bxTop) || (dir === 1 && bar.cBot < bxBot))) {
            ary.splice(k, 1);
        }
    }

    return { fire, boxes };
}

/**
 * Replays `candles` (oldest first, each {open,high,low,close}) and returns one
 * entry per bar:
 *
 *   { bull, bear, bullBoxes, bearBoxes }
 *
 * bull === true  → BUY signal closed on that bar
 * bear === true  → SELL signal closed on that bar
 *
 * The *Boxes arrays carry the inverted gap that fired (newest first), so a
 * caller can place its stop against the gap instead of a raw ATR distance.
 */
function computeSignals(candles, params = {}) {
    const p = { ...DEFAULTS, ...params };
    const wt = p.signalPreference === "Wick";

    const opens = candles.map(c => parseFloat(c.open));
    const highs = candles.map(c => parseFloat(c.high));
    const lows = candles.map(c => parseFloat(c.low));
    const closes = candles.map(c => parseFloat(c.close));

    const atrSeries = atr(highs, lows, closes, p.atrPeriod);
    const fallback = cumulativeMeanRange(highs, lows);

    // Live FVGs awaiting inversion, and the inverted ones being traded.
    const bullFvg = [];
    const bearFvg = [];
    const bullInv = [];
    const bearInv = [];

    const out = [];

    for (let i = 0; i < candles.length; i++) {
        const cTop = Math.max(opens[i], closes[i]);
        const cBot = Math.min(opens[i], closes[i]);

        // nz(ta.atr(200) * atr_multi, cum(high-low)/(n+1)) — see note 2.
        const atrFilter = atrSeries[i] !== null
            ? atrSeries[i] * p.atrMultiplier
            : fallback[i];

        // ── FVG detection ────────────────────────────────────────────────
        if (i >= 2) {
            const fvgUp = lows[i] > highs[i - 2] && closes[i - 1] > highs[i - 2];
            const fvgDown = highs[i] < lows[i - 2] && closes[i - 1] < lows[i - 2];

            if (fvgUp && Math.abs(lows[i] - highs[i - 2]) > atrFilter) {
                bullFvg.push({
                    left: i - 1, top: lows[i], right: i, bot: highs[i - 2],
                    mid: (lows[i] + highs[i - 2]) / 2, dir: 1, state: 0, xVal: null
                });
            }
            if (fvgDown && Math.abs(lows[i - 2] - highs[i]) > atrFilter) {
                bearFvg.push({
                    left: i - 1, top: lows[i - 2], right: i, bot: highs[i],
                    mid: (highs[i] + lows[i - 2]) / 2, dir: -1, state: 0, xVal: null
                });
            }
        }

        // ── FVG_Data -> Inversion_Data (same call order as Pine) ─────────
        fvgManage(bullFvg, bullInv, cTop, cBot, i, p.buffer);
        fvgManage(bearFvg, bearInv, cTop, cBot, i, p.buffer);

        const bar = {
            high: highs[i],
            low: lows[i],
            close: closes[i],
            closePrev: i > 0 ? closes[i - 1] : undefined, // undefined ⇒ comparisons false, like Pine na
            cTop,
            cBot
        };

        // Pine: bear_signal = inv_manage(bull_inv_ary)
        //       bull_signal = inv_manage(bear_inv_ary)
        const bearRes = invManage(bullInv, bar, wt, i, p.buffer);
        const bullRes = invManage(bearInv, bar, wt, i, p.buffer);

        out.push({
            bull: bullRes.fire,
            bear: bearRes.fire,
            bullBoxes: bullRes.boxes,
            bearBoxes: bearRes.boxes
        });
    }

    return out;
}

/**
 * Convenience wrapper for the live path: what fired on the LAST bar of the
 * array you pass in. Pass only CLOSED candles — the indicator uses `close`,
 * so a still-forming bar would repaint.
 *
 * Returns null when nothing fired, otherwise
 *   { side: "buy"|"sell", reason, box }
 * where box is the inverted gap that fired (newest, when several did).
 */
function evaluateLast(candles, params = {}) {
    if (!candles || candles.length < 3) return null;

    const signals = computeSignals(candles, params);
    const last = signals[signals.length - 1];

    // Both firing on one bar is possible but contradictory — stand aside.
    if (last.bull && last.bear) return null;

    if (last.bull) {
        return { side: "buy", reason: "Bullish IFVG retest", box: last.bullBoxes[0] || null };
    }
    if (last.bear) {
        return { side: "sell", reason: "Bearish IFVG retest", box: last.bearBoxes[0] || null };
    }
    return null;
}

module.exports = {
    NAME,
    DEFAULTS,
    computeSignals,
    evaluateLast
};
