const config = require("../../config");
const api = require("../exchange/deltaClient");
const stateMgr = require("./state");
const { sendAlert } = require("./notifier");
const { logTradeEvent } = require("./tradeLogger");

/**
 * Watches the currently open trade (if any) and closes or trails it.
 *
 * Runs on every poll tick, BEFORE new entry signals are evaluated.
 * Stops and targets are enforced here in software — no stop order is ever
 * resting on the exchange.
 */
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

module.exports = {
    manageOpenPositions
};
