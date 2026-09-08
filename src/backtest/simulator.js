const config = require("../../config");
const strategy = require("../strategies/emaCrossBacktest");

const STARTING_BALANCE = 1000; // Starting virtual balance in USDT

function calculateSize(balance, entryPrice, multiplier) {
    if (config.SIZING_MODE === "fixed") {
        return config.FIXED_SIZE;
    } else {
        const usableMargin = balance * (config.DYNAMIC_PCT / 100);
        const contractValue = entryPrice * multiplier;
        let size = Math.floor(usableMargin / contractValue);
        return size > 0 ? size : 1;
    }
}

/**
 * Walks the aligned candles bar by bar: first resolving any open position
 * against this bar's high/low, then evaluating a fresh entry.
 *
 * exitMode is { type: "fixed", ratio } or { type: "trailing" }.
 */
function runSimulation(aligned, startIndex, multiplier, exitMode) {
    let state = {
        isActive: false,
        side: null, // "buy" or "sell"
        entryPrice: 0,
        initialSL: 0,
        currentSL: 0,
        size: config.FIXED_SIZE,
        takeProfitLevel: 0,
        entryTime: 0
    };

    let trades = [];
    let balance = STARTING_BALANCE;
    let maxDrawdown = 0;
    let peakBalance = balance;
    let consecutiveLosses = 0;
    let maxConsecutiveLosses = 0;

    for (let i = startIndex; i < aligned.length; i++) {
        const currentData = aligned[i];
        const prevData = aligned[i - 1];

        if (!currentData.emaShort || !currentData.emaLong || !currentData.atr || !currentData.rsi || !currentData.volSma) {
            continue;
        }
        if (!prevData.emaShort || !prevData.emaLong || !prevData.atr || !prevData.rsi || !prevData.volSma) {
            continue;
        }

        const candle = currentData.candle;

        // --- Check Exit Conditions for Active Position ---
        if (state.isActive) {
            const high = parseFloat(candle.high);
            const low = parseFloat(candle.low);

            let closedThisBar = false;
            let exitPrice = 0;
            let exitReason = "";

            if (exitMode.type === "fixed") {
                const risk = Math.abs(state.entryPrice - state.initialSL);
                if (state.side === "buy") {
                    const takeProfitPrice = state.entryPrice + (exitMode.ratio * risk);
                    if (low <= state.currentSL) {
                        exitPrice = state.currentSL;
                        exitReason = "Stop Loss";
                        closedThisBar = true;
                    } else if (high >= takeProfitPrice) {
                        exitPrice = takeProfitPrice;
                        exitReason = "Take Profit";
                        closedThisBar = true;
                    }
                } else if (state.side === "sell") {
                    const takeProfitPrice = state.entryPrice - (exitMode.ratio * risk);
                    if (high >= state.currentSL) {
                        exitPrice = state.currentSL;
                        exitReason = "Stop Loss";
                        closedThisBar = true;
                    } else if (low <= takeProfitPrice) {
                        exitPrice = takeProfitPrice;
                        exitReason = "Take Profit";
                        closedThisBar = true;
                    }
                }
            } else {
                // Trailing Stop logic
                if (state.side === "buy") {
                    if (low <= state.currentSL) {
                        exitPrice = state.currentSL;
                        exitReason = "Stop Loss";
                        closedThisBar = true;
                    } else {
                        const risk = Math.abs(state.entryPrice - state.initialSL);
                        const profitR = (high - state.entryPrice) / risk;
                        const targetLevel = Math.floor(profitR);
                        if (targetLevel >= 2 && targetLevel > state.takeProfitLevel) {
                            state.currentSL = state.entryPrice + (targetLevel - 1) * risk;
                            state.takeProfitLevel = targetLevel;
                        }
                    }
                } else if (state.side === "sell") {
                    if (high >= state.currentSL) {
                        exitPrice = state.currentSL;
                        exitReason = "Stop Loss";
                        closedThisBar = true;
                    } else {
                        const risk = Math.abs(state.entryPrice - state.initialSL);
                        const profitR = (state.entryPrice - low) / risk;
                        const targetLevel = Math.floor(profitR);
                        if (targetLevel >= 2 && targetLevel > state.takeProfitLevel) {
                            state.currentSL = state.entryPrice - (targetLevel - 1) * risk;
                            state.takeProfitLevel = targetLevel;
                        }
                    }
                }
            }

            if (closedThisBar) {
                const pnl = state.side === "buy"
                    ? state.size * (exitPrice - state.entryPrice) * multiplier
                    : state.size * (state.entryPrice - exitPrice) * multiplier;

                balance += pnl;
                if (balance > peakBalance) {
                    peakBalance = balance;
                }
                const dd = ((peakBalance - balance) / peakBalance) * 100;
                if (dd > maxDrawdown) {
                    maxDrawdown = dd;
                }

                if (pnl < 0) {
                    consecutiveLosses++;
                    if (consecutiveLosses > maxConsecutiveLosses) {
                        maxConsecutiveLosses = consecutiveLosses;
                    }
                } else {
                    consecutiveLosses = 0;
                }

                trades.push({
                    side: state.side,
                    entryPrice: state.entryPrice,
                    exitPrice: exitPrice,
                    entryTime: new Date(state.entryTime * 1000).toISOString().replace("T", " ").substring(0, 19),
                    exitTime: new Date(candle.time * 1000).toISOString().replace("T", " ").substring(0, 19),
                    exitReason: exitReason,
                    pnl: pnl,
                    profitPercent: ((pnl / balance) * 100),
                    balanceAfter: balance
                });

                state.isActive = false;
                continue;
            }
        }

        // --- Evaluate Entry Signals ---
        if (!state.isActive) {
            const sig = strategy.evaluate(aligned, i);

            if (sig.isBuy) {
                const buySL = sig.currPrice - (currentData.atr * config.ATR_MULTIPLIER);
                const tradeSize = calculateSize(balance, sig.currPrice, multiplier);
                state = {
                    isActive: true,
                    side: "buy",
                    entryPrice: sig.currPrice,
                    initialSL: buySL,
                    currentSL: buySL,
                    size: tradeSize,
                    takeProfitLevel: 0,
                    entryTime: candle.time
                };
            }
            else if (sig.isSell) {
                const sellSL = sig.currPrice + (currentData.atr * config.ATR_MULTIPLIER);
                const tradeSize = calculateSize(balance, sig.currPrice, multiplier);
                state = {
                    isActive: true,
                    side: "sell",
                    entryPrice: sig.currPrice,
                    initialSL: sellSL,
                    currentSL: sellSL,
                    size: tradeSize,
                    takeProfitLevel: 0,
                    entryTime: candle.time
                };
            }
        }
    }

    return { trades, finalBalance: balance, maxDrawdown, maxConsecutiveLosses };
}

module.exports = {
    STARTING_BALANCE,
    calculateSize,
    runSimulation
};
