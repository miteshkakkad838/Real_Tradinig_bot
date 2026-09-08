/**
 * Riptide (IFVG) live entry point — runs ONLY this strategy.
 *
 *   node bot-riptide.js      (or: npm run start:riptide)
 *
 * Settings live in the RIPTIDE block of config.js.
 */
const config = require("./config");
const { createRunner } = require("./src/core/strategyRunner");
const def = require("./src/strategies/riptide.def");

createRunner(def, config.RIPTIDE).start();
