const axios = require("axios");
const config = require("./config");
const strategy = require("./strategy");
const risk = require("./risk");

async function fetchHistoricalCandles(symbol, resolution, totalLimit = 3000) {
    console.log(`Fetching ${totalLimit} historical candles for ${symbol} on ${resolution} timeframe...`);
    const resSeconds = config.SUPPORTED_RESOLUTIONS[resolution] || 900;

    let allCandles = [];
    let end = Math.floor(Date.now() / 1000);
    const batchLimit = 500;

    while (allCandles.length < totalLimit) {
        const start = end - (batchLimit * resSeconds);
        try {
            const url = "https://api.india.delta.exchange/v2/history/candles";
            const response = await axios.get(url, {
                params: { symbol, resolution, start, end },
                timeout: config.HTTP_TIMEOUT_MS
            });
            const result = response.data.result || [];
            if (result.length === 0) break;

            allCandles = allCandles.concat(result);
            const sortedBatch = strategy.sortAndDedupeCandles(result);
            if (sortedBatch.length === 0) break;
            end = sortedBatch[0].time - 1;
            console.log(`Fetched ${allCandles.length}/${totalLimit} candles...`);
        } catch (error) {
            console.error("Error fetching historical batch:", error.message);
            break;
        }
    }

    const uniqueCandles = strategy.sortAndDedupeCandles(allCandles);
    console.log(`Successfully loaded ${uniqueCandles.length} unique candles.`);
    return uniqueCandles.slice(-totalLimit);
}

function applySlippage(price, side, isEntry, slippageRate) {
    if (!slippageRate) return price;
    const adverse = (side === "buy" && isEntry) || (side === "sell" && !isEntry);
    return adverse ? price * (1 + slippageRate) : price * (1 - slippageRate);
}

function runSimulation(aligned, startIndex, multiplier, exitMode, options = {}) {
    const cfg = options.config || config;
    const initialBalance = options.initialBalance ?? 1000;
    const feeRate = (options.feePct ?? 0.05) / 100; // 0.05% taker fee per side
    const slippageRate = (options.slippagePct ?? 0.05) / 100; // 0.05% slippage per market fill

    let state = {
        isActive: false,
        side: null,
        entryPrice: 0,
        initialSL: 0,
        currentSL: 0,
        size: 0,
        takeProfitLevel: 0,
        entryTime: 0,
        entryFee: 0,
        dailyStartBalance: initialBalance,
        dailyRealizedPnl: 0,
        peakEquity: initialBalance,
        haltedReason: null
    };

    const trades = [];
    let balance = initialBalance;
    let peakBalance = initialBalance;
    let maxDrawdown = 0;
    let consecutiveLosses = 0;
    let maxConsecutiveLosses = 0;
    let totalFeesPaid = 0;

    for (let i = startIndex; i < aligned.length; i++) {
        if (balance <= 0) break;

        const currentData = aligned[i];
        const candle = currentData.candle;
        if (!candle) continue;

        if (state.isActive) {
            const high = candle.high;
            const low = candle.low;
            const riskDist = Math.abs(state.entryPrice - state.initialSL);

            let closedThisBar = false;
            let rawExitPrice = 0;
            let exitReason = "";

            if (exitMode.type === "fixed") {
                if (state.side === "buy") {
                    const takeProfitPrice = state.entryPrice + (exitMode.ratio * riskDist);
                    // Worst-case intra-bar order: check Stop Loss before Take Profit
                    if (low <= state.currentSL) {
                        rawExitPrice = state.currentSL;
                        exitReason = "Stop Loss";
                        closedThisBar = true;
                    } else if (high >= takeProfitPrice) {
                        rawExitPrice = takeProfitPrice;
                        exitReason = "Take Profit";
                        closedThisBar = true;
                    }
                } else {
                    const takeProfitPrice = state.entryPrice - (exitMode.ratio * riskDist);
                    if (high >= state.currentSL) {
                        rawExitPrice = state.currentSL;
                        exitReason = "Stop Loss";
                        closedThisBar = true;
                    } else if (low <= takeProfitPrice) {
                        rawExitPrice = takeProfitPrice;
                        exitReason = "Take Profit";
                        closedThisBar = true;
                    }
                }
            } else {
                // Trailing Stop: check SL hit on currentSL first before advancing stop
                const startR = exitMode.startR ?? cfg.TRAILING_START_R ?? 1;
                if (state.side === "buy") {
                    if (low <= state.currentSL) {
                        rawExitPrice = state.currentSL;
                        exitReason = "Stop Loss";
                        closedThisBar = true;
                    } else if (riskDist > 0) {
                        const profitR = (high - state.entryPrice) / riskDist;
                        const targetLevel = Math.floor(profitR);
                        if (targetLevel >= startR && targetLevel > state.takeProfitLevel) {
                            state.currentSL = state.entryPrice + (targetLevel - 1) * riskDist;
                            state.takeProfitLevel = targetLevel;
                        }
                    }
                } else {
                    if (high >= state.currentSL) {
                        rawExitPrice = state.currentSL;
                        exitReason = "Stop Loss";
                        closedThisBar = true;
                    } else if (riskDist > 0) {
                        const profitR = (state.entryPrice - low) / riskDist;
                        const targetLevel = Math.floor(profitR);
                        if (targetLevel >= startR && targetLevel > state.takeProfitLevel) {
                            state.currentSL = state.entryPrice - (targetLevel - 1) * riskDist;
                            state.takeProfitLevel = targetLevel;
                        }
                    }
                }
            }

            if (closedThisBar) {
                const exitPrice = exitReason === "Stop Loss"
                    ? applySlippage(rawExitPrice, state.side, false, slippageRate)
                    : rawExitPrice;

                const grossPnl = state.side === "buy"
                    ? state.size * (exitPrice - state.entryPrice) * multiplier
                    : state.size * (state.entryPrice - exitPrice) * multiplier;

                const exitFee = state.size * exitPrice * multiplier * feeRate;
                const totalTradeFees = state.entryFee + exitFee;
                const netPnl = grossPnl - exitFee;
                const balanceBefore = balance;

                totalFeesPaid += exitFee;
                balance = Math.max(0, balance + netPnl);

                if (balance > peakBalance) {
                    peakBalance = balance;
                    state.peakEquity = balance;
                }
                const dd = peakBalance > 0 ? ((peakBalance - balance) / peakBalance) * 100 : 100;
                if (dd > maxDrawdown) maxDrawdown = dd;

                const totalNetTradePnl = grossPnl - totalTradeFees;
                if (totalNetTradePnl < 0) {
                    consecutiveLosses++;
                    if (consecutiveLosses > maxConsecutiveLosses) maxConsecutiveLosses = consecutiveLosses;
                } else {
                    consecutiveLosses = 0;
                }

                trades.push({
                    side: state.side,
                    entryPrice: state.entryPrice,
                    exitPrice,
                    size: state.size,
                    entryTime: new Date(state.entryTime * 1000).toISOString().replace("T", " ").substring(0, 19),
                    exitTime: new Date(candle.time * 1000).toISOString().replace("T", " ").substring(0, 19),
                    exitReason,
                    grossPnl,
                    fees: totalTradeFees,
                    pnl: totalNetTradePnl,
                    profitPercent: balanceBefore > 0 ? (totalNetTradePnl / balanceBefore) * 100 : 0,
                    balanceAfter: balance
                });

                state.isActive = false;
                continue;
            }
        }

        if (!state.isActive) {
            const evalRes = strategy.evaluateSignalAtIndex(aligned, i, cfg);
            if (!evalRes || !evalRes.signal) continue;

            const fillEntry = applySlippage(evalRes.price, evalRes.signal, true, slippageRate);
            const decision = risk.evaluateTradeRisk({
                side: evalRes.signal,
                entryPrice: fillEntry,
                slPrice: evalRes.slPrice,
                balance,
                state: { ...state, peakEquity: peakBalance, dailyStartBalance: null, dailyRealizedPnl: 0, haltedReason: null },
                contractValue: multiplier,
                tickSize: options.tickSize ?? 0.01,
                candleTime: null, // Historical simulation: skip wall-clock staleness check
                leverage: options.leverage ?? 10,
                cfg
            });

            if (!decision.allowed) continue;

            const entryFee = decision.size * fillEntry * multiplier * feeRate;
            if (entryFee >= balance) continue;

            balance -= entryFee;
            totalFeesPaid += entryFee;

            state = {
                ...state,
                isActive: true,
                side: evalRes.signal,
                entryPrice: fillEntry,
                initialSL: decision.slPrice,
                currentSL: decision.slPrice,
                size: decision.size,
                takeProfitLevel: 0,
                entryTime: candle.time,
                entryFee
            };
        }
    }

    const grossWins = trades.filter(t => t.pnl > 0).reduce((acc, t) => acc + t.pnl, 0);
    const grossLosses = Math.abs(trades.filter(t => t.pnl < 0).reduce((acc, t) => acc + t.pnl, 0));
    const profitFactor = grossLosses > 0 ? grossWins / grossLosses : (grossWins > 0 ? Infinity : 0);

    return {
        trades,
        finalBalance: balance,
        maxDrawdown,
        maxConsecutiveLosses,
        totalFeesPaid,
        profitFactor
    };
}

async function main() {
    const testProducts = [
        { symbol: "ETHUSD", multiplier: 0.01 },
        { symbol: "XAUTUSD", multiplier: 0.001 },
        { symbol: "BTCUSD", multiplier: 0.001 }
    ];

    const exitModes = [
        { name: "Fixed 1:1         ", type: "fixed", ratio: 1.0 },
        { name: "Fixed 1:1.5       ", type: "fixed", ratio: 1.5 },
        { name: "Fixed 1:2         ", type: "fixed", ratio: 2.0 },
        { name: "Fixed 1:3         ", type: "fixed", ratio: 3.0 },
        { name: "Trail (1:1->CTC)  ", type: "trailing", ratio: null, startR: 1 },
        { name: "Trail (2R start)  ", type: "trailing", ratio: null, startR: 2 }
    ];

    try {
        for (const product of testProducts) {
            const symCfg = config.getSymbolConfig(product.symbol, config);
            const rawCandles = await fetchHistoricalCandles(product.symbol, symCfg.TIMEFRAME, 3000);
            const { aligned, maxOffset } = strategy.computeIndicatorSeries(rawCandles, symCfg);

            console.log(`\n=================== ${product.symbol} R:R COMPARISON (With 0.05% Fee + 0.05% Slippage) ===================`);
            console.log(`Timeframe: ${symCfg.TIMEFRAME} | MaxMargin: ${symCfg.MAX_MARGIN_PCT}% | Risk/Trade: ${symCfg.RISK_PER_TRADE_PCT}% | Candles: ${rawCandles.length}`);
            console.log("-----------------------------------------------------------------------------------------------------------");
            console.log("R:R Target          | Net Return | Ending Balance (PnL)      | Win Rate | PF   | Trades | Max DD | Fees");
            console.log("-------------------------------------------------------------------------------------------------------------");

            for (const mode of exitModes) {
                const { trades, finalBalance, maxDrawdown, totalFeesPaid, profitFactor } = runSimulation(
                    aligned,
                    Math.max(maxOffset + 1, symCfg.SLOPE_LOOKBACK),
                    product.multiplier,
                    mode,
                    { config: symCfg }
                );
                const returnPct = ((finalBalance - 1000) / 1000) * 100;
                const dollarPnL = finalBalance - 1000;
                const winRate = trades.length > 0
                    ? (trades.filter(t => t.pnl > 0).length / trades.length) * 100
                    : 0;

                const pnlSign = dollarPnL >= 0 ? "+" : "-";
                const pnlStr = `$${finalBalance.toFixed(2)} (${pnlSign}$${Math.abs(dollarPnL).toFixed(2)})`;
                const pfStr = Number.isFinite(profitFactor) ? profitFactor.toFixed(2) : "INF";

                console.log(
                    `${mode.name}  | ` +
                    `${returnPct >= 0 ? "+" : ""}${returnPct.toFixed(2)}%`.padEnd(10) + " | " +
                    pnlStr.padEnd(25) + " | " +
                    `${winRate.toFixed(2)}%`.padEnd(8) + " | " +
                    pfStr.padEnd(4) + " | " +
                    `${trades.length}`.padEnd(6) + " | " +
                    `${maxDrawdown.toFixed(2)}%`.padEnd(6) + " | " +
                    `$${totalFeesPaid.toFixed(2)}`
                );
            }
            console.log("===========================================================================================================\n");
        }
    } catch (e) {
        console.error("Backtest execution failed:", e.message);
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    fetchHistoricalCandles,
    applySlippage,
    runSimulation
};
