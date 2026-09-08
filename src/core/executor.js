const config = require("../../config");
const api = require("../exchange/deltaClient");
const stateMgr = require("./state");
const { sendAlert } = require("./notifier");
const { logTradeEvent } = require("./tradeLogger");
const { calculateSize } = require("./risk");

/**
 * Places a market entry order, then persists the trade state so the bot can
 * resume managing it after a restart.
 */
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

module.exports = {
    executeTrade
};
