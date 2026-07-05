const fs = require("fs");
const path = require("path");
const { EMA, SMA, ATR, RSI } = require("technicalindicators");
const config = require("./config");
const api = require("./api");
const stateMgr = require("./state");
const { sendAlert } = require("./notifier");

const historyFile = path.join(__dirname, "trade_history.json");

function logTradeEvent(event) {
    try {
        let history = [];
        if (fs.existsSync(historyFile)) {
            const fileData = fs.readFileSync(historyFile, "utf8");
            history = JSON.parse(fileData || "[]");
        }
        history.push({
            timestamp: new Date().toISOString(),
            ...event
        });
        fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));
    } catch (err) {
        console.error("Error writing trade history log:", err.message);
    }
}

let isRunning = false;

async function getIndicators() {
    // Fetch enough candles for the longest indicator (usually 200 EMA)
    const limit = Math.max(config.EMA_MACRO_PERIOD, config.VOLUME_SMA_PERIOD, config.ATR_PERIOD, config.RSI_PERIOD) + 10;
    const candles = await api.getCandles(config.SYMBOL, config.TIMEFRAME, limit);
    
    if (!candles || candles.length < limit) {
        console.log("Not enough candles fetched");
        return null;
    }

    const reversedCandles = [...candles].reverse();
    
    const closes = reversedCandles.map(c => parseFloat(c.close));
    const highs = reversedCandles.map(c => parseFloat(c.high));
    const lows = reversedCandles.map(c => parseFloat(c.low));
    const volumes = reversedCandles.map(c => parseFloat(c.volume));

    // Calculate Indicators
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

    const currPrice = closes[closes.length - 1];
    
    const currEmaS = emaShort[emaShort.length - 1];
    const prevEmaS = emaShort[emaShort.length - 2];
    const emaS_lookback = emaShort[emaShort.length - 6];
    
    const currEmaL = emaLong[emaLong.length - 1];
    const prevEmaL = emaLong[emaLong.length - 2];
    const emaL_lookback = emaLong[emaLong.length - 6];
    
    const currMacro = emaMacro[emaMacro.length - 1];
    
    const currVol = volumes[volumes.length - 1];
    const avgVol = volSma[volSma.length - 1];
    
    // We need the volume of the last FULLY CLOSED candle to validate momentum
    const prevVol = volumes[volumes.length - 2];
    const prevAvgVol = volSma[volSma.length - 2];
    
    const currRSI = rsiCalc[rsiCalc.length - 1];
    const currATR = atrCalc[atrCalc.length - 1];
    
    // Previous candle OHLC for pullback analysis
    const prevOpen = parseFloat(reversedCandles[reversedCandles.length - 2].open);
    const prevHigh = highs[highs.length - 2];
    const prevLow = lows[lows.length - 2];
    const prevClose = closes[closes.length - 2];

    return {
        currPrice, 
        currEmaS, prevEmaS, emaS_lookback,
        currEmaL, prevEmaL, emaL_lookback,
        currMacro,
        currVol, avgVol, 
        prevVol, prevAvgVol,
        currRSI, currATR,
        prevOpen, prevHigh, prevLow, prevClose
    };
}

async function calculateSize(entryPrice) {
    if (config.SIZING_MODE === "fixed") {
        return config.FIXED_SIZE;
    } else {
        const multiplier = config.SYMBOL === "BTCUSD" ? 0.001 : 0.01;
        const balance = await api.getWalletBalance();
        const usableMargin = balance * (config.DYNAMIC_PCT / 100);
        const contractValue = entryPrice * multiplier;
        let size = Math.floor(usableMargin / contractValue);
        return size > 0 ? size : 1;
    }
}

async function executeTrade(side, price, slPrice, signalName) {
    const size = await calculateSize(price);
    sendAlert(`Executing ${side.toUpperCase()} order. Size: ${size}, Price: ${price}, SL: ${slPrice.toFixed(2)}`);
    
    try {
        await api.placeOrder(config.PRODUCT_ID, side, size, "market_order");
        
        stateMgr.updateState({
            isActive: true,
            side: side,
            entryPrice: price,
            initialSL: slPrice,
            currentSL: slPrice,
            size: size,
            takeProfitLevel: 0
        });
        console.log("Trade state updated and saved.");

        logTradeEvent({
            type: "entry_success",
            symbol: config.SYMBOL,
            side: side,
            price: price,
            size: size,
            sl: slPrice,
            signal: signalName
        });
    } catch (err) {
        const errMsg = err.message;
        sendAlert(`Failed to place ${side} order: ${errMsg}`);

        logTradeEvent({
            type: "entry_error",
            symbol: config.SYMBOL,
            side: side,
            price: price,
            size: size,
            sl: slPrice,
            signal: signalName,
            error: errMsg
        });
    }
}

async function checkEntrySignals() {
    const ind = await getIndicators();
    if (!ind) return;

    const state = stateMgr.loadState();

    const isGoldenCross = ind.prevEmaS <= ind.prevEmaL && ind.currEmaS > ind.currEmaL;
    const isDeathCross = ind.prevEmaS >= ind.prevEmaL && ind.currEmaS < ind.currEmaL;
    
    // Pullback Rejection Logic
    const isDowntrend = ind.currEmaS < ind.currEmaL;
    const touchedEmaSell = ind.prevHigh >= ind.prevEmaS || ind.prevHigh >= ind.prevEmaL;
    const closedRed = ind.prevClose < ind.prevOpen;
    const brokeLow = ind.currPrice < ind.prevLow;
    const isSellRejection = config.USE_PULLBACK_ENTRIES && isDowntrend && touchedEmaSell && closedRed && brokeLow;

    const isUptrend = ind.currEmaS > ind.currEmaL;
    const touchedEmaBuy = ind.prevLow <= ind.prevEmaS || ind.prevLow <= ind.prevEmaL;
    const closedGreen = ind.prevClose > ind.prevOpen;
    const brokeHigh = ind.currPrice > ind.prevHigh;
    const isBuyRejection = config.USE_PULLBACK_ENTRIES && isUptrend && touchedEmaBuy && closedGreen && brokeHigh;
    
    // Slope check over 5 bars to ensure strong direction (~30 degrees equivalent)
    let isSlopeUp = false;
    let isSlopeDown = false;
    let slopeShort = 0;
    let slopeLong = 0;

    if (ind.emaS_lookback && ind.emaL_lookback && ind.currATR) {
        slopeShort = (ind.currEmaS - ind.emaS_lookback) / ind.currATR;
        slopeLong = (ind.currEmaL - ind.emaL_lookback) / ind.currATR;
        
        const slopeThreshold = 0.15; // Requires minimum 0.15 ATR movement over 5 bars
        isSlopeUp = slopeShort > slopeThreshold && slopeLong > slopeThreshold;
        isSlopeDown = slopeShort < -slopeThreshold && slopeLong < -slopeThreshold;
    }

    // Filters
    // We use prevVol (last closed candle) because currVol is currently forming and will always be artificially low
    const isHighVolume = ind.prevVol > ind.prevAvgVol;
    const isMacroValidBuy = !config.USE_MACRO_FILTER || ind.currPrice > ind.currMacro;
    const isMacroValidSell = !config.USE_MACRO_FILTER || ind.currPrice < ind.currMacro;
    const isRsiValidBuy = ind.currRSI < config.RSI_OVERBOUGHT;
    const isRsiValidSell = ind.currRSI > config.RSI_OVERSOLD;

    const time = new Date().toLocaleTimeString();
    console.log(`\n--- 🕒 [${time}] Market Scan ---`);
    console.log(`💰 Price   : $${ind.currPrice}`);
    const macroStatus = config.USE_MACRO_FILTER ? "ON" : "OFF";
    console.log(`📈 EMAs    : Short(${ind.currEmaS.toFixed(2)}) | Long(${ind.currEmaL.toFixed(2)}) | Macro 200(${ind.currMacro.toFixed(2)}) [Filter: ${macroStatus}]`);
    console.log(`📐 Slopes  : Short(${slopeShort.toFixed(2)}) | Long(${slopeLong.toFixed(2)}) [Threshold: ±0.15]`);
    
    // Log the closed volume to accurately show the momentum
    console.log(`📊 Last Vol: ${ind.prevVol.toFixed(2)} ${isHighVolume ? '✅' : '❌'} (Avg: ${ind.prevAvgVol.toFixed(2)})`);
    console.log(`⚡ RSI     : ${ind.currRSI.toFixed(2)} (Buy < ${config.RSI_OVERBOUGHT}, Sell > ${config.RSI_OVERSOLD})`);
    console.log(`📏 ATR     : ${ind.currATR.toFixed(2)} (SL Distance: ${(ind.currATR * config.ATR_MULTIPLIER).toFixed(2)})`);
    
    if (config.USE_MACRO_FILTER) {
        if (ind.currEmaS > ind.currEmaL) {
            console.log(`🔍 Status  : MICRO UPTREND (Short EMA > Long EMA).`);
        } else {
            console.log(`🔍 Status  : MICRO DOWNTREND (Short EMA < Long EMA).`);
        }
    }
    console.log(`-----------------------------------`);
    
    // Evaluate Buy
    if (isGoldenCross || isBuyRejection) {
        const signalName = isGoldenCross ? "Golden Cross" : "Pullback Rejection";
        console.log(`[SIGNAL DETECTED] ${signalName}! Verifying filters...`);
        if (!isHighVolume) console.log(`   ❌ Volume too low.`);
        if (!isMacroValidBuy) console.log(`   ❌ Price is below 200 EMA. Against macro trend.`);
        if (!isRsiValidBuy) console.log(`   ❌ RSI is Overbought (${ind.currRSI.toFixed(2)} > ${config.RSI_OVERBOUGHT}).`);
        if (!isSlopeUp) console.log(`   ❌ EMA slope is not strong enough upward (${slopeShort.toFixed(2)} / ${slopeLong.toFixed(2)}).`);
        
        if (isHighVolume && isMacroValidBuy && isRsiValidBuy && isSlopeUp) {
            console.log(`🟢 Valid BUY Signal (${signalName} + All Filters Passed)`);
            
            if (state.isActive && state.side === "sell") {
                console.log("Closing existing SELL position due to reversal...");
                await api.placeOrder(config.PRODUCT_ID, "buy", state.size, "market_order");
                stateMgr.clearState();
                logTradeEvent({
                    type: "close_reversal",
                    symbol: config.SYMBOL,
                    side: "sell",
                    price: ind.currPrice,
                    size: state.size
                });
            }
            
            if (!state.isActive || state.side === "sell") {
                const buySL = ind.currPrice - (ind.currATR * config.ATR_MULTIPLIER);
                await executeTrade("buy", ind.currPrice, buySL, signalName);
            } else {
                console.log("Already in a BUY position, ignoring.");
            }
        }
    } 
    // Evaluate Sell
    else if (isDeathCross || isSellRejection) {
        const signalName = isDeathCross ? "Death Cross" : "Pullback Rejection";
        console.log(`[SIGNAL DETECTED] ${signalName}! Verifying filters...`);
        if (!isHighVolume) console.log(`   ❌ Volume too low.`);
        if (!isMacroValidSell) console.log(`   ❌ Price is above 200 EMA. Against macro trend.`);
        if (!isRsiValidSell) console.log(`   ❌ RSI is Oversold (${ind.currRSI.toFixed(2)} < ${config.RSI_OVERSOLD}).`);
        if (!isSlopeDown) console.log(`   ❌ EMA slope is not strong enough downward (${slopeShort.toFixed(2)} / ${slopeLong.toFixed(2)}).`);
        
        if (isHighVolume && isMacroValidSell && isRsiValidSell && isSlopeDown) {
            console.log(`🔴 Valid SELL Signal (${signalName} + All Filters Passed)`);
            
            if (state.isActive && state.side === "buy") {
                console.log("Closing existing BUY position due to reversal...");
                await api.placeOrder(config.PRODUCT_ID, "sell", state.size, "market_order");
                stateMgr.clearState();
                logTradeEvent({
                    type: "close_reversal",
                    symbol: config.SYMBOL,
                    side: "buy",
                    price: ind.currPrice,
                    size: state.size
                });
            }
    
            if (!state.isActive || state.side === "buy") {
                const sellSL = ind.currPrice + (ind.currATR * config.ATR_MULTIPLIER);
                await executeTrade("sell", ind.currPrice, sellSL, signalName);
            } else {
                console.log("Already in a SELL position, ignoring.");
            }
        }
    }
}

async function manageOpenPositions() {
    const state = stateMgr.loadState();
    if (!state.isActive) return;

    const candles = await api.getCandles(config.SYMBOL, "1m", 2);
    if (!candles || candles.length === 0) return;
    
    const currPrice = parseFloat(candles[0].close);
    
    // Check Stop Loss
    if (state.side === "buy" && currPrice <= state.currentSL) {
        sendAlert(`🚨 Stop Loss Hit for BUY position at ${currPrice}`);
        await api.placeOrder(config.PRODUCT_ID, "sell", state.size, "market_order");
        stateMgr.clearState();
        logTradeEvent({
            type: "close_sl",
            symbol: config.SYMBOL,
            side: "buy",
            entryPrice: state.entryPrice,
            exitPrice: currPrice,
            size: state.size
        });
        return;
    }
    
    if (state.side === "sell" && currPrice >= state.currentSL) {
        sendAlert(`🚨 Stop Loss Hit for SELL position at ${currPrice}`);
        await api.placeOrder(config.PRODUCT_ID, "buy", state.size, "market_order");
        stateMgr.clearState();
        logTradeEvent({
            type: "close_sl",
            symbol: config.SYMBOL,
            side: "sell",
            entryPrice: state.entryPrice,
            exitPrice: currPrice,
            size: state.size
        });
        return;
    }

    // Trailing Stop / Fixed Take Profit logic
    const risk = Math.abs(state.entryPrice - state.initialSL);
    
    if (config.EXIT_MODE === "fixed") {
        if (state.side === "buy") {
            const takeProfitPrice = state.entryPrice + (config.FIXED_RR_RATIO * risk);
            if (currPrice >= takeProfitPrice) {
                sendAlert(`🎯 Take Profit Hit for BUY position at ${currPrice} (Target: ${takeProfitPrice.toFixed(2)})`);
                await api.placeOrder(config.PRODUCT_ID, "sell", state.size, "market_order");
                stateMgr.clearState();
                logTradeEvent({
                    type: "close_tp",
                    symbol: config.SYMBOL,
                    side: "buy",
                    entryPrice: state.entryPrice,
                    exitPrice: currPrice,
                    size: state.size
                });
                return;
            }
        } else if (state.side === "sell") {
            const takeProfitPrice = state.entryPrice - (config.FIXED_RR_RATIO * risk);
            if (currPrice <= takeProfitPrice) {
                sendAlert(`🎯 Take Profit Hit for SELL position at ${currPrice} (Target: ${takeProfitPrice.toFixed(2)})`);
                await api.placeOrder(config.PRODUCT_ID, "buy", state.size, "market_order");
                stateMgr.clearState();
                logTradeEvent({
                    type: "close_tp",
                    symbol: config.SYMBOL,
                    side: "sell",
                    entryPrice: state.entryPrice,
                    exitPrice: currPrice,
                    size: state.size
                });
                return;
            }
        }
    } else {
        // Trailing Stop Logic (1:2 to 1:1, then step trailing)
        if (state.side === "buy") {
            const profitR = (currPrice - state.entryPrice) / risk;
            const targetLevel = Math.floor(profitR);
            
            if (targetLevel >= 2 && targetLevel > state.takeProfitLevel) {
                const newSL = state.entryPrice + (targetLevel - 1) * risk;
                sendAlert(`Trailing SL moved up to ${newSL.toFixed(2)} (Profit reached ${targetLevel}R)`);
                stateMgr.updateState({ currentSL: newSL, takeProfitLevel: targetLevel });
            }
        } else if (state.side === "sell") {
            const profitR = (state.entryPrice - currPrice) / risk;
            const targetLevel = Math.floor(profitR);
            
            if (targetLevel >= 2 && targetLevel > state.takeProfitLevel) {
                const newSL = state.entryPrice - (targetLevel - 1) * risk;
                sendAlert(`Trailing SL moved down to ${newSL.toFixed(2)} (Profit reached ${targetLevel}R)`);
                stateMgr.updateState({ currentSL: newSL, takeProfitLevel: targetLevel });
            }
        }
    }
}

async function mainLoop() {
    if (isRunning) return;
    isRunning = true;
    
    try {
        await manageOpenPositions();
        await checkEntrySignals();
    } catch (error) {
        console.error("Error in main loop:", error);
    } finally {
        isRunning = false;
    }
}

console.log(`Starting Delta Exchange Pro Trading Bot...`);
console.log(`Environment: ${config.ENV}, Symbol: ${config.SYMBOL}, Timeframe: ${config.TIMEFRAME}`);
setInterval(mainLoop, config.POLL_INTERVAL_MS);
mainLoop();
