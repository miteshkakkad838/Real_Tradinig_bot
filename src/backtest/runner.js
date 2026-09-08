const config = require("../../config");
const { fetchHistoricalCandles } = require("./history");
const { calculateIndicators } = require("./indicators");
const { runSimulation, STARTING_BALANCE } = require("./simulator");

const TEST_PRODUCTS = [
    { symbol: "ETHUSD", multiplier: 0.01 },
    { symbol: "BTCUSD", multiplier: 0.001 }
];

const EXIT_MODES = [
    { name: "Fixed 1:1  ", type: "fixed", ratio: 1.0 },
    { name: "Fixed 1:1.5", type: "fixed", ratio: 1.5 },
    { name: "Fixed 1:2  ", type: "fixed", ratio: 2.0 },
    { name: "Fixed 1:3  ", type: "fixed", ratio: 3.0 },
    { name: "Trailing SL", type: "trailing", ratio: null }
];

const CANDLE_COUNT = 3000;

/**
 * Runs every exit mode against every product and prints the comparison table.
 */
async function run() {
    const testProducts = TEST_PRODUCTS;
    const exitModes = EXIT_MODES;

    try {
        for (const product of testProducts) {
            const rawCandles = await fetchHistoricalCandles(product.symbol, config.TIMEFRAME, CANDLE_COUNT);
            const { aligned, maxOffset } = calculateIndicators(rawCandles);

            console.log(`\n=================== ${product.symbol} R:R COMPARISON ===================`);
            console.log(`Timeframe: ${config.TIMEFRAME} | Candles Tested: ${rawCandles.length}`);
            console.log("--------------------------------------------------------------------------------------");
            console.log("R:R Target        | Net Return | Ending Balance (PnL)      | Win Rate | Trades | Max DD");
            console.log("--------------------------------------------------------------------------------------");

            for (const mode of exitModes) {
                const { trades, finalBalance, maxDrawdown } = runSimulation(aligned, maxOffset + 1, product.multiplier, mode);
                const returnPct = ((finalBalance - STARTING_BALANCE) / STARTING_BALANCE) * 100;
                const dollarPnL = finalBalance - STARTING_BALANCE;

                let winRate = 0;
                if (trades.length > 0) {
                    const wins = trades.filter(t => t.pnl > 0).length;
                    winRate = (wins / trades.length) * 100;
                }

                const pnlSign = dollarPnL >= 0 ? "+" : "-";
                const pnlStr = `$${finalBalance.toFixed(2)} (${pnlSign}$${Math.abs(dollarPnL).toFixed(2)})`;

                console.log(
                    `${mode.name}       | ` +
                    `${returnPct >= 0 ? "+" : ""}${returnPct.toFixed(2)}%`.padEnd(10) + " | " +
                    pnlStr.padEnd(25) + " | " +
                    `${winRate.toFixed(2)}%`.padEnd(8) + " | " +
                    `${trades.length}`.padEnd(6) + " | " +
                    `${maxDrawdown.toFixed(2)}%`
                );
            }
            console.log("======================================================================================\n");
        }

    } catch (e) {
        console.error("Backtest execution failed:", e.message);
    }
}

module.exports = {
    run,
    TEST_PRODUCTS,
    EXIT_MODES,
    CANDLE_COUNT
};
