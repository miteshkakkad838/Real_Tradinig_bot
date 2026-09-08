const api = require("../exchange/deltaClient");

/**
 * Contract multiplier per symbol on Delta (contract value = price * multiplier).
 * Same convention the EMA strategy uses; override per strategy via
 * cfg.CONTRACT_MULTIPLIER if you trade something else.
 */
function contractMultiplier(symbol, override) {
    if (override) return override;
    return symbol === "BTCUSD" ? 0.001 : 0.01;
}

/**
 * Generic position sizing for any strategy.
 *
 *   "fixed"   -> cfg.FIXED_SIZE contracts
 *   "dynamic" -> cfg.DYNAMIC_PCT of available wallet balance
 *
 * NOTE: with "dynamic", every strategy reads the SAME wallet balance
 * independently. Two strategies both sized at DYNAMIC_PCT will each take
 * that share, so combined exposure is the sum — size accordingly.
 */
async function resolveSize(cfg, entryPrice) {
    if (cfg.SIZING_MODE === "fixed") {
        return cfg.FIXED_SIZE;
    }

    const multiplier = contractMultiplier(cfg.SYMBOL, cfg.CONTRACT_MULTIPLIER);
    const balance = await api.getWalletBalance();
    const usableMargin = balance * (cfg.DYNAMIC_PCT / 100);
    const contractValue = entryPrice * multiplier;
    const size = Math.floor(usableMargin / contractValue);
    return size > 0 ? size : 1;
}

module.exports = {
    contractMultiplier,
    resolveSize
};
