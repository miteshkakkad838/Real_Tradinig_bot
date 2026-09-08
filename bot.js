/**
 * Live trading entry point.
 *
 *   node bot.js
 *
 * All logic lives in src/. Edit config.js to change what and how it trades.
 */
const engine = require("./src/core/engine");

engine.start();
