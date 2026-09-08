const config = require("../../config");
const { fetchHistoricalCandles } = require("./history");
const riptide = require("../strategies/riptide");
const { atr } = require("../core/pineMath");
const { contractMultiplier } = require("../core/sizing");

const STARTING_BALANCE = 1000;

/**
 * Bar-by-bar simulation for Riptide.
 *
 * Unlike the EMA backtester, this calls the SAME computeSignals() the live
 * runner uses, on closed bars only — so these results describe live behaviour
 * rather than a parallel re-implementation.
 *
 * Entry is filled at the close of the signal bar (the live runner enters as
 * soon as it sees that bar closed). Exits are checked against each later
 * bar's high/low. When both stop and target sit inside one bar, the STOP is
 * assumed to hit first — the pessimistic assumption.
 */
function simulate(bars, cfg, exitMode) {
    const signals = riptide.computeSignals(bars, {
        atrPeriod: cfg.ATR_PERIOD,
        atrMultiplier: cfg.ATR_MULTIPLIER,
        signalPreference: cfg.SIGNAL_PREFERENCE,
        buffer: cfg.FVG_BUFFER
    });

    const multiplier = contractMultiplier(cfg.SYMBOL, cfg.CONTRACT_MULTIPLIER);
    const atrSeries = atr(bars.map(b => b.high), bars.map(b => b.low), bars.map(b => b.close), cfg.SL_ATR_PERIOD);

    let balance = STARTING_BALANCE;
    let peak = balance;
    let maxDrawdown = 0;
    let pos = null;
    const trades = [];

    const stopFor = (side, price, box, i) => {
        if (cfg.SL_MODE === "box" && box) {
            const pad = (box.top - box.bot) * cfg.SL_BOX_PADDING_PCT / 100;
            const sl = side === "buy" ? box.bot - pad : box.top + pad;
            if ((side === "buy" && sl < price) || (side === "sell" && sl > price)) return sl;
        }
        const a = atrSeries[i];
        if (!a) return side === "buy" ? price * 0.99 : price * 1.01;
        return side === "buy" ? price - a * cfg.SL_ATR_MULTIPLIER : price + a * cfg.SL_ATR_MULTIPLIER;
    };

    const closeTrade = (exitPrice, reason, bar) => {
        const gross = pos.side === "buy"
            ? pos.size * (exitPrice - pos.entryPrice) * multiplier
            : pos.size * (pos.entryPrice - exitPrice) * multiplier;

        // Round-trip taker fee on notional, both legs. cfg.FEE_PCT is per side.
        const feePct = cfg.FEE_PCT || 0;
        const fees = ((pos.entryPrice + exitPrice) * pos.size * multiplier) * (feePct / 100);
        const pnl = gross - fees;

        balance += pnl;
        if (balance > peak) peak = balance;
        const dd = ((peak - balance) / peak) * 100;
        if (dd > maxDrawdown) maxDrawdown = dd;
        trades.push({
            side: pos.side,
            entryPrice: pos.entryPrice,
            exitPrice,
            entryTime: new Date(pos.entryTime * 1000).toISOString().replace("T", " ").substring(0, 19),
            exitTime: new Date(bar.time * 1000).toISOString().replace("T", " ").substring(0, 19),
            exitReason: reason,
            grossPnl: gross,
            fees,
            pnl,
            balanceAfter: balance
        });
        pos = null;
    };

    for (let i = 0; i < bars.length; i++) {
        const bar = bars[i];

        // ── Resolve an open position against this bar ────────────────────
        if (pos) {
            const risk = Math.abs(pos.entryPrice - pos.initialSL);

            if (exitMode.type === "fixed") {
                const target = pos.side === "buy"
                    ? pos.entryPrice + exitMode.ratio * risk
                    : pos.entryPrice - exitMode.ratio * risk;

                if (pos.side === "buy") {
                    if (bar.low <= pos.currentSL) closeTrade(pos.currentSL, "Stop Loss", bar);
                    else if (bar.high >= target) closeTrade(target, "Take Profit", bar);
                } else {
                    if (bar.high >= pos.currentSL) closeTrade(pos.currentSL, "Stop Loss", bar);
                    else if (bar.low <= target) closeTrade(target, "Take Profit", bar);
                }
            } else {
                if (pos.side === "buy") {
                    if (bar.low <= pos.currentSL) closeTrade(pos.currentSL, "Stop Loss", bar);
                    else {
                        const level = Math.floor((bar.high - pos.entryPrice) / risk);
                        if (level >= 2 && level > pos.tpLevel) {
                            pos.currentSL = pos.entryPrice + (level - 1) * risk;
                            pos.tpLevel = level;
                        }
                    }
                } else {
                    if (bar.high >= pos.currentSL) closeTrade(pos.currentSL, "Stop Loss", bar);
                    else {
                        const level = Math.floor((pos.entryPrice - bar.low) / risk);
                        if (level >= 2 && level > pos.tpLevel) {
                            pos.currentSL = pos.entryPrice - (level - 1) * risk;
                            pos.tpLevel = level;
                        }
                    }
                }
            }
        }

        // ── Act on this bar's signal ────────────────────────────────────
        const s = signals[i];
        if (s.bull === s.bear) continue; // neither, or contradictory

        const side = s.bull ? "buy" : "sell";
        const box = (s.bull ? s.bullBoxes[0] : s.bearBoxes[0]) || null;

        if (pos) {
            if (pos.side === side) continue;
            if (!cfg.REVERSE_ON_OPPOSITE) continue;
            closeTrade(bar.close, "Reversal", bar);
        }

        const sl = stopFor(side, bar.close, box, i);
        const size = cfg.SIZING_MODE === "fixed"
            ? cfg.FIXED_SIZE
            : Math.max(1, Math.floor((balance * (cfg.DYNAMIC_PCT / 100)) / (bar.close * multiplier)));

        pos = {
            side, entryPrice: bar.close, initialSL: sl, currentSL: sl,
            size, tpLevel: 0, entryTime: bar.time
        };
    }

    return { trades, finalBalance: balance, maxDrawdown };
}

const EXIT_MODES = [
    { name: "Fixed 1:1  ", type: "fixed", ratio: 1.0 },
    { name: "Fixed 1:1.5", type: "fixed", ratio: 1.5 },
    { name: "Fixed 1:2  ", type: "fixed", ratio: 2.0 },
    { name: "Fixed 1:3  ", type: "fixed", ratio: 3.0 },
    { name: "Trailing SL", type: "trailing", ratio: null }
];

async function run() {
    const cfg = config.RIPTIDE;
    const candleCount = 3000;

    console.log(`\nRiptide (IFVG) backtest`);
    console.log(`Inputs: ATR(${cfg.ATR_PERIOD}) × ${cfg.ATR_MULTIPLIER} | Signal: ${cfg.SIGNAL_PREFERENCE} | Stop: ${cfg.SL_MODE}`);

    for (const sl of ["box", "atr"]) {
        const runCfg = { ...cfg, SL_MODE: sl };

        const raw = await fetchHistoricalCandles(cfg.SYMBOL, cfg.TIMEFRAME, candleCount);
        const bars = raw.map(c => ({
            time: c.time,
            open: parseFloat(c.open), high: parseFloat(c.high),
            low: parseFloat(c.low), close: parseFloat(c.close)
        }));

        console.log(`\n========== ${cfg.SYMBOL} ${cfg.TIMEFRAME} | stop mode: ${sl.toUpperCase()} ==========`);
        console.log(`Candles: ${bars.length} | fee/side: ${(cfg.FEE_PCT || 0)}% | sizing: ${cfg.SIZING_MODE}${cfg.SIZING_MODE === "dynamic" ? " " + cfg.DYNAMIC_PCT + "%" : " " + cfg.FIXED_SIZE}`);
        console.log("---------------------------------------------------------------------------------------");
        console.log("R:R Target    | Net Return | Win Rate | Trades | Expectancy | ProfitFactor | Max DD");
        console.log("---------------------------------------------------------------------------------------");

        for (const mode of EXIT_MODES) {
            const { trades, finalBalance, maxDrawdown } = simulate(bars, runCfg, mode);
            const returnPct = ((finalBalance - STARTING_BALANCE) / STARTING_BALANCE) * 100;
            const pnl = finalBalance - STARTING_BALANCE;
            const winners = trades.filter(t => t.pnl > 0);
            const winRate = trades.length ? (winners.length / trades.length) * 100 : 0;
            const grossWin = winners.reduce((a, t) => a + t.pnl, 0);
            const grossLoss = Math.abs(trades.filter(t => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0));
            const pf = grossLoss > 0 ? grossWin / grossLoss : Infinity;
            const expectancy = trades.length ? trades.reduce((a, t) => a + t.pnl, 0) / trades.length : 0;

            console.log(
                `${mode.name}   | ` +
                `${returnPct >= 0 ? "+" : ""}${returnPct.toFixed(2)}%`.padEnd(10) + " | " +
                `${winRate.toFixed(1)}%`.padEnd(8) + " | " +
                `${trades.length}`.padEnd(6) + " | " +
                `$${expectancy.toFixed(3)}`.padEnd(11) + " | " +
                `${pf === Infinity ? "inf" : pf.toFixed(2)}`.padEnd(12) + " | " +
                `${maxDrawdown.toFixed(2)}%`
            );
        }
        console.log("======================================================================================");
    }
}

module.exports = { run, simulate, EXIT_MODES, STARTING_BALANCE };
