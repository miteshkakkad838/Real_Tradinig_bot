/**
 * Backtest entry point.
 *
 *   node backtest.js
 *
 * Replays the strategy over historical candles for every product / exit mode
 * and prints a comparison table. Logic lives in src/backtest/.
 */
const runner = require("./src/backtest/runner");

runner.run();
