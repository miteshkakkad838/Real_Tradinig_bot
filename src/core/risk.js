const config = require("../../config");
const api = require("../exchange/deltaClient");

/**
 * Resolves how many contracts to trade.
 * - "fixed"   -> always config.FIXED_SIZE
 * - "dynamic" -> uses config.DYNAMIC_PCT of the live wallet balance
 */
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

module.exports = {
    calculateSize
};
