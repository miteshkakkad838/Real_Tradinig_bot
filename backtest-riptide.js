/**
 * Riptide (IFVG) backtest.
 *
 *   node backtest-riptide.js     (or: npm run backtest:riptide)
 *
 * Uses the SAME signal code as the live runner, so results describe live
 * behaviour. Read-only — places no orders.
 */
require("./src/backtest/riptideRunner").run();
