const axios = require("axios");
const { EMA, SMA, ATR, RSI } = require("technicalindicators");
const config = require("./config");

async function fetchHistoricalCandles(symbol, resolution, totalLimit = 3000) {
    console.log(`Fetching ${totalLimit} historical candles for ${symbol} on ${resolution} timeframe...`);
    const resolutionMap = {
        "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
        "1h": 3600, "2h": 7200, "4h": 14400, "6h": 21600, "12h": 43200, "1d": 86400
    };
    const resSeconds = resolutionMap[resolution] || 900;
    
    let allCandles = [];
    let end = Math.floor(Date.now() / 1000);
    const batchLimit = 500;
    
    while (allCandles.length < totalLimit) {
        const start = end - (batchLimit * resSeconds);
        try {
            const url = `https://api.india.delta.exchange/v2/history/candles`;
            const response = await axios.get(url, {
                params: { symbol, resolution, start, end }
            });
            const result = response.data.result || [];
            if (result.length === 0) {
                break;
            }
            allCandles = allCandles.concat(result);
            
            // The result is in reverse chronological order, so the last item is the oldest in this batch
            const oldestCandle = result[result.length - 1];
            end = oldestCandle.time - 1;
            
            console.log(`Fetched ${allCandles.length}/${totalLimit} candles...`);
        } catch (error) {
            console.error("Error fetching historical batch:", error.message);
            break;
        }
    }
    
    // Sort in ascending chronological order (oldest first)
    allCandles.sort((a, b) => a.time - b.time);
    
    // Remove duplicates
    const uniqueCandles = [];
    const seenTimes = new Set();
    for (const c of allCandles) {
        if (!seenTimes.has(c.time)) {
            seenTimes.add(c.time);
            uniqueCandles.push(c);
        }
    }
    
    console.log(`Successfully loaded ${uniqueCandles.length} unique candles.`);
    return uniqueCandles.slice(-totalLimit);
}

function calculateIndicators(candles) {
    const closes = candles.map(c => parseFloat(c.close));
    const highs = candles.map(c => parseFloat(c.high));
    const lows = candles.map(c => parseFloat(c.low));
    const volumes = candles.map(c => parseFloat(c.volume));

    const emaShort = EMA.calculate({ period: config.EMA_SHORT_PERIOD, values: closes });
    const emaLong = EMA.calculate({ period: config.EMA_LONG_PERIOD, values: closes });
    const emaMacro = EMA.calculate({ period: config.EMA_MACRO_PERIOD, values: closes });
    const volSma = SMA.calculate({ period: config.VOLUME_SMA_PERIOD, values: volumes });
    const rsiCalc = RSI.calculate({ period: config.RSI_PERIOD, values: closes });
    const atrCalc = ATR.calculate({
        period: config.ATR_PERIOD,
        high: highs,
        low: lows,
        close: closes
    });

    const aligned = [];
    const maxOffset = Math.max(
        config.EMA_SHORT_PERIOD,
        config.EMA_LONG_PERIOD,
        config.EMA_MACRO_PERIOD,
        config.VOLUME_SMA_PERIOD,
        config.RSI_PERIOD,
        config.ATR_PERIOD
    );

    for (let i = 0; i < candles.length; i++) {
        const emaShortVal = i >= config.EMA_SHORT_PERIOD - 1 ? emaShort[i - (config.EMA_SHORT_PERIOD - 1)] : null;
        const emaLongVal = i >= config.EMA_LONG_PERIOD - 1 ? emaLong[i - (config.EMA_LONG_PERIOD - 1)] : null;
        const emaMacroVal = i >= config.EMA_MACRO_PERIOD - 1 ? emaMacro[i - (config.EMA_MACRO_PERIOD - 1)] : null;
        const volSmaVal = i >= config.VOLUME_SMA_PERIOD - 1 ? volSma[i - (config.VOLUME_SMA_PERIOD - 1)] : null;
        const rsiVal = i >= config.RSI_PERIOD - 1 ? rsiCalc[i - (config.RSI_PERIOD - 1)] : null;
        const atrVal = i >= config.ATR_PERIOD - 1 ? atrCalc[i - (config.ATR_PERIOD - 1)] : null;

        aligned.push({
            candle: candles[i],
            emaShort: emaShortVal,
            emaLong: emaLongVal,
            emaMacro: emaMacroVal,
            volSma: volSmaVal,
            rsi: rsiVal,
            atr: atrVal
        });
    }

    return { aligned, maxOffset };
}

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
    let balance = 1000; // Starting virtual balance in USDT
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
        const prevCandle = prevData.candle;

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
            const currPrice = parseFloat(candle.close);

            const isGoldenCross = prevData.emaShort > prevData.emaLong && aligned[i - 2].emaShort <= aligned[i - 2].emaLong;
            const isDeathCross = prevData.emaShort < prevData.emaLong && aligned[i - 2].emaShort >= aligned[i - 2].emaLong;

            const isDowntrend = prevData.emaShort < prevData.emaLong;
            const touchedEmaSell = parseFloat(prevCandle.high) >= prevData.emaShort || parseFloat(prevCandle.high) >= prevData.emaLong;
            const closedRed = parseFloat(prevCandle.close) < parseFloat(prevCandle.open);
            const brokeLow = currPrice < parseFloat(prevCandle.low);
            const isSellRejection = config.USE_PULLBACK_ENTRIES && isDowntrend && touchedEmaSell && closedRed && brokeLow;

            const isUptrend = prevData.emaShort > prevData.emaLong;
            const touchedEmaBuy = parseFloat(prevCandle.low) <= prevData.emaShort || parseFloat(prevCandle.low) <= prevData.emaLong;
            const closedGreen = parseFloat(prevCandle.close) > parseFloat(prevCandle.open);
            const brokeHigh = currPrice > parseFloat(prevCandle.high);
            const isBuyRejection = config.USE_PULLBACK_ENTRIES && isUptrend && touchedEmaBuy && closedGreen && brokeHigh;

            // Slope check over 5 bars to ensure strong direction (~30 degrees equivalent)
            const lookback = 5;
            const emaS_lookback = aligned[i - lookback].emaShort;
            const emaL_lookback = aligned[i - lookback].emaLong;
            
            let isSlopeUp = false;
            let isSlopeDown = false;

            if (emaS_lookback && emaL_lookback && currentData.atr) {
                // Normalized slope by dividing price change by ATR to handle volatility
                const slopeShort = (currentData.emaShort - emaS_lookback) / currentData.atr;
                const slopeLong = (currentData.emaLong - emaL_lookback) / currentData.atr;
                
                const slopeThreshold = 0.15; // Requires minimum 0.15 ATR movement over 5 bars
                isSlopeUp = slopeShort > slopeThreshold && slopeLong > slopeThreshold;
                isSlopeDown = slopeShort < -slopeThreshold && slopeLong < -slopeThreshold;
            }

            // Filters
            const isHighVolume = parseFloat(prevCandle.volume) > prevData.volSma;
            const isMacroValidBuy = !config.USE_MACRO_FILTER || currPrice > currentData.emaMacro;
            const isMacroValidSell = !config.USE_MACRO_FILTER || currPrice < currentData.emaMacro;
            const isRsiValidBuy = currentData.rsi < config.RSI_OVERBOUGHT;
            const isRsiValidSell = currentData.rsi > config.RSI_OVERSOLD;

            if ((isGoldenCross || isBuyRejection) && isSlopeUp && isHighVolume && isMacroValidBuy && isRsiValidBuy) {
                const buySL = currPrice - (currentData.atr * config.ATR_MULTIPLIER);
                const tradeSize = calculateSize(balance, currPrice, multiplier);
                state = {
                    isActive: true,
                    side: "buy",
                    entryPrice: currPrice,
                    initialSL: buySL,
                    currentSL: buySL,
                    size: tradeSize,
                    takeProfitLevel: 0,
                    entryTime: candle.time
                };
            }
            else if ((isDeathCross || isSellRejection) && isSlopeDown && isHighVolume && isMacroValidSell && isRsiValidSell) {
                const sellSL = currPrice + (currentData.atr * config.ATR_MULTIPLIER);
                const tradeSize = calculateSize(balance, currPrice, multiplier);
                state = {
                    isActive: true,
                    side: "sell",
                    entryPrice: currPrice,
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

async function main() {
    const testProducts = [
        { symbol: "ETHUSD", multiplier: 0.01 },
        { symbol: "BTCUSD", multiplier: 0.001 }
    ];
    
    const exitModes = [
        { name: "Fixed 1:1  ", type: "fixed", ratio: 1.0 },
        { name: "Fixed 1:1.5", type: "fixed", ratio: 1.5 },
        { name: "Fixed 1:2  ", type: "fixed", ratio: 2.0 },
        { name: "Fixed 1:3  ", type: "fixed", ratio: 3.0 },
        { name: "Trailing SL", type: "trailing", ratio: null }
    ];

    try {
        for (const product of testProducts) {
            const rawCandles = await fetchHistoricalCandles(product.symbol, config.TIMEFRAME, 3000);
            const { aligned, maxOffset } = calculateIndicators(rawCandles);
            
            console.log(`\n=================== ${product.symbol} R:R COMPARISON ===================`);
            console.log(`Timeframe: ${config.TIMEFRAME} | Candles Tested: ${rawCandles.length}`);
            console.log("--------------------------------------------------------------------------------------");
            console.log("R:R Target        | Net Return | Ending Balance (PnL)      | Win Rate | Trades | Max DD");
            console.log("--------------------------------------------------------------------------------------");
            
            for (const mode of exitModes) {
                const { trades, finalBalance, maxDrawdown } = runSimulation(aligned, maxOffset + 1, product.multiplier, mode);
                const returnPct = ((finalBalance - 1000) / 1000) * 100;
                const dollarPnL = finalBalance - 1000;
                
                let winRate = 0;
                if (trades.length > 0) {
                    const wins = trades.filter(t => t.pnl > 0).length;
                    winRate = (wins / trades.length) * 100;
                }
                
                const pnlSign = dollarPnL >= 0 ? "+" : "-";
                const pnlStr = `$${finalBalance.toFixed(2)} (${pnlSign}$${Math.abs(dollarPnL).toFixed(2)})`;
                
                console.log(
                    `${mode.name}       | ` +
                    `${returnPct >= 0 ? "+" : ""}${returnPct.toFixed(2)}%`.padEnd(10) + " | " +
                    pnlStr.padEnd(25) + " | " +
                    `${winRate.toFixed(2)}%`.padEnd(8) + " | " +
                    `${trades.length}`.padEnd(6) + " | " +
                    `${maxDrawdown.toFixed(2)}%`
                );
            }
            console.log("======================================================================================\n");
        }

    } catch (e) {
        console.error("Backtest execution failed:", e.message);
    }
}

main();
