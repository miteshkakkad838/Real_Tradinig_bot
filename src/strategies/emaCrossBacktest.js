const config = require("../../config");

/**
 * 9/21 EMA Crossover strategy — BACKTEST variant.
 *
 * Pure: given the aligned indicator series and a bar index, it returns the
 * signal + filter verdicts for that bar. No fills, no balance, no logging.
 *
 * ⚠️ WHY THIS IS SEPARATE FROM src/strategies/emaCross.js
 * The two rule sets have always differed in the original code and that
 * difference is preserved here deliberately:
 *
 *   LIVE     (emaCross.js): cross detected on the CURRENTLY FORMING candle
 *                           (prevEma vs currEma)
 *   BACKTEST (this file)  : cross detected on the LAST CLOSED candle
 *                           (aligned[i-2] vs aligned[i-1])
 *
 * Merging them would change live trading behaviour, so they are left as-is.
 * Unifying them is a separate, deliberate decision — see README.
 */
const NAME = "emaCrossBacktest";
const LOOKBACK = 5;
const SLOPE_THRESHOLD = 0.15; // Requires minimum 0.15 ATR movement over 5 bars

function evaluate(aligned, i) {
    const currentData = aligned[i];
    const prevData = aligned[i - 1];
    const candle = currentData.candle;
    const prevCandle = prevData.candle;

    const currPrice = parseFloat(candle.close);

    const isGoldenCross = prevData.emaShort > prevData.emaLong && aligned[i - 2].emaShort <= aligned[i - 2].emaLong;
    const isDeathCross = prevData.emaShort < prevData.emaLong && aligned[i - 2].emaShort >= aligned[i - 2].emaLong;

    const isDowntrend = prevData.emaShort < prevData.emaLong;
    const touchedEmaSell = parseFloat(prevCandle.high) >= prevData.emaShort || parseFloat(prevCandle.high) >= prevData.emaLong;
    const closedRed = parseFloat(prevCandle.close) < parseFloat(prevCandle.open);
    const brokeLow = currPrice < parseFloat(prevCandle.low);
    const isSellRejection = config.USE_PULLBACK_ENTRIES && isDowntrend && touchedEmaSell && closedRed && brokeLow;

    const isUptrend = prevData.emaShort > prevData.emaLong;
    const touchedEmaBuy = parseFloat(prevCandle.low) <= prevData.emaShort || parseFloat(prevCandle.low) <= prevData.emaLong;
    const closedGreen = parseFloat(prevCandle.close) > parseFloat(prevCandle.open);
    const brokeHigh = currPrice > parseFloat(prevCandle.high);
    const isBuyRejection = config.USE_PULLBACK_ENTRIES && isUptrend && touchedEmaBuy && closedGreen && brokeHigh;

    // Slope check over 5 bars to ensure strong direction (~30 degrees equivalent)
    const lookback = LOOKBACK;
    const emaS_lookback = aligned[i - lookback].emaShort;
    const emaL_lookback = aligned[i - lookback].emaLong;

    let isSlopeUp = false;
    let isSlopeDown = false;

    if (emaS_lookback && emaL_lookback && currentData.atr) {
        // Normalized slope by dividing price change by ATR to handle volatility
        const slopeShort = (currentData.emaShort - emaS_lookback) / currentData.atr;
        const slopeLong = (currentData.emaLong - emaL_lookback) / currentData.atr;

        const slopeThreshold = SLOPE_THRESHOLD;
        isSlopeUp = slopeShort > slopeThreshold && slopeLong > slopeThreshold;
        isSlopeDown = slopeShort < -slopeThreshold && slopeLong < -slopeThreshold;
    }

    // Filters
    const isHighVolume = parseFloat(prevCandle.volume) > prevData.volSma;
    const isMacroValidBuy = !config.USE_MACRO_FILTER || currPrice > currentData.emaMacro;
    const isMacroValidSell = !config.USE_MACRO_FILTER || currPrice < currentData.emaMacro;
    const isRsiValidBuy = currentData.rsi < config.RSI_OVERBOUGHT;
    const isRsiValidSell = currentData.rsi > config.RSI_OVERSOLD;

    const isBuy = (isGoldenCross || isBuyRejection) && isSlopeUp && isHighVolume && isMacroValidBuy && isRsiValidBuy;
    const isSell = (isDeathCross || isSellRejection) && isSlopeDown && isHighVolume && isMacroValidSell && isRsiValidSell;

    return { currPrice, isBuy, isSell };
}

module.exports = {
    NAME,
    LOOKBACK,
    SLOPE_THRESHOLD,
    evaluate
};
