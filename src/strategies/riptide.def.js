const riptide = require("./riptide");

/**
 * Runner definition for Riptide — the small adapter that maps config keys to
 * the pure strategy's params and tells the generic runner how to use it.
 *
 * This is the pattern for every new strategy: a pure module (riptide.js) plus
 * a definition (this file). The runner supplies all the plumbing.
 */
module.exports = {
    key: "riptide",
    name: riptide.NAME,
    warmup: 210, // needs ATR(200) seeded plus a few bars for gap detection

    params: (cfg) => ({
        atrPeriod: cfg.ATR_PERIOD,
        atrMultiplier: cfg.ATR_MULTIPLIER,
        signalPreference: cfg.SIGNAL_PREFERENCE,
        buffer: cfg.FVG_BUFFER
    }),

    evaluateLast: riptide.evaluateLast,
    computeSignals: riptide.computeSignals
};
