const config = require("../../config");
const api = require("../exchange/deltaClient");
const stateMgr = require("./state");
const { logTradeEvent } = require("./tradeLogger");
const { getIndicators } = require("./indicators");
const { executeTrade } = require("./executor");
const { manageOpenPositions } = require("./positionManager");
const strategy = require("../strategies/emaCross");

let isRunning = false;

/**
 * Prints the per-tick market scan. Purely cosmetic — no decisions here.
 */
function logMarketScan(ind, sig) {
    const time = new Date().toLocaleTimeString();
    console.log(`\n--- 🕒 [${time}] Market Scan ---`);
    console.log(`💰 Price   : $${ind.currPrice}`);
    const macroStatus = config.USE_MACRO_FILTER ? "ON" : "OFF";
    console.log(`📈 EMAs    : Short(${ind.currEmaS.toFixed(2)}) | Long(${ind.currEmaL.toFixed(2)}) | Macro 200(${ind.currMacro.toFixed(2)}) [Filter: ${macroStatus}]`);
    console.log(`📐 Slopes  : Short(${sig.slopeShort.toFixed(2)}) | Long(${sig.slopeLong.toFixed(2)}) [Threshold: ±${strategy.SLOPE_THRESHOLD}]`);

    // Log the closed volume to accurately show the momentum
    console.log(`📊 Last Vol: ${ind.prevVol.toFixed(2)} ${sig.isHighVolume ? '✅' : '❌'} (Avg: ${ind.prevAvgVol.toFixed(2)})`);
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
}

/**
 * Asks the strategy for a signal, reports which filters passed, and — if
 * everything passed — reverses any opposite position and enters.
 */
async function checkEntrySignals() {
    const ind = await getIndicators();
    if (!ind) return;

    const state = stateMgr.loadState();
    const sig = strategy.evaluate(ind);

    logMarketScan(ind, sig);

    // Evaluate Buy
    if (sig.isGoldenCross || sig.isBuyRejection) {
        const signalName = sig.isGoldenCross ? "Golden Cross" : "Pullback Rejection";
        console.log(`[SIGNAL DETECTED] ${signalName}! Verifying filters...`);
        if (!sig.isHighVolume) console.log(`   ❌ Volume too low.`);
        if (!sig.isMacroValidBuy) console.log(`   ❌ Price is below 200 EMA. Against macro trend.`);
        if (!sig.isRsiValidBuy) console.log(`   ❌ RSI is Overbought (${ind.currRSI.toFixed(2)} > ${config.RSI_OVERBOUGHT}).`);
        if (!sig.isSlopeUp) console.log(`   ❌ EMA slope is not strong enough upward (${sig.slopeShort.toFixed(2)} / ${sig.slopeLong.toFixed(2)}).`);

        if (sig.isHighVolume && sig.isMacroValidBuy && sig.isRsiValidBuy && sig.isSlopeUp) {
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
    else if (sig.isDeathCross || sig.isSellRejection) {
        const signalName = sig.isDeathCross ? "Death Cross" : "Pullback Rejection";
        console.log(`[SIGNAL DETECTED] ${signalName}! Verifying filters...`);
        if (!sig.isHighVolume) console.log(`   ❌ Volume too low.`);
        if (!sig.isMacroValidSell) console.log(`   ❌ Price is above 200 EMA. Against macro trend.`);
        if (!sig.isRsiValidSell) console.log(`   ❌ RSI is Oversold (${ind.currRSI.toFixed(2)} < ${config.RSI_OVERSOLD}).`);
        if (!sig.isSlopeDown) console.log(`   ❌ EMA slope is not strong enough downward (${sig.slopeShort.toFixed(2)} / ${sig.slopeLong.toFixed(2)}).`);

        if (sig.isHighVolume && sig.isMacroValidSell && sig.isRsiValidSell && sig.isSlopeDown) {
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

/**
 * One poll tick: manage what is open, then look for something new.
 * Guarded so a slow tick can never overlap with the next one.
 */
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

function start() {
    console.log(`Starting Delta Exchange Pro Trading Bot...`);
    console.log(`Environment: ${config.ENV}, Symbol: ${config.SYMBOL}, Timeframe: ${config.TIMEFRAME}`);
    setInterval(mainLoop, config.POLL_INTERVAL_MS);
    mainLoop();
}

module.exports = {
    start,
    mainLoop,
    checkEntrySignals
};
