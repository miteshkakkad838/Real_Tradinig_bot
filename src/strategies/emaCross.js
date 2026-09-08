const config = require("../../config");

/**
 * 9/21 EMA Crossover strategy — LIVE variant.
 *
 * This module is intentionally PURE: it takes the indicator snapshot produced
 * by src/core/indicators.js and returns the signal + filter verdicts. It never
 * places orders, reads state, or logs. All execution lives in src/core/engine.js.
 *
 * ⚠️ This is the LIVE rule set. It evaluates the cross on the CURRENTLY FORMING
 * candle (curr vs prev EMA). The backtest variant in
 * src/strategies/emaCrossBacktest.js evaluates it on the LAST CLOSED candle.
 * These two have always differed — they are kept separate on purpose so that
 * restructuring does not silently change live behaviour. See README.
 */
const NAME = "emaCross";
const SLOPE_THRESHOLD = 0.15; // Requires minimum 0.15 ATR movement over 5 bars

function evaluate(ind) {
    const isGoldenCross = ind.prevEmaS <= ind.prevEmaL && ind.currEmaS > ind.currEmaL;
    const isDeathCross = ind.prevEmaS >= ind.prevEmaL && ind.currEmaS < ind.currEmaL;

    // Pullback Rejection Logic
    const isDowntrend = ind.currEmaS < ind.currEmaL;
    const touchedEmaSell = ind.prevHigh >= ind.prevEmaS || ind.prevHigh >= ind.prevEmaL;
    const closedRed = ind.prevClose < ind.prevOpen;
    const brokeLow = ind.currPrice < ind.prevLow;
    const isSellRejection = config.USE_PULLBACK_ENTRIES && isDowntrend && touchedEmaSell && closedRed && brokeLow;

    const isUptrend = ind.currEmaS > ind.currEmaL;
    const touchedEmaBuy = ind.prevLow <= ind.prevEmaS || ind.prevLow <= ind.prevEmaL;
    const closedGreen = ind.prevClose > ind.prevOpen;
    const brokeHigh = ind.currPrice > ind.prevHigh;
    const isBuyRejection = config.USE_PULLBACK_ENTRIES && isUptrend && touchedEmaBuy && closedGreen && brokeHigh;

    // Slope check over 5 bars to ensure strong direction (~30 degrees equivalent)
    let isSlopeUp = false;
    let isSlopeDown = false;
    let slopeShort = 0;
    let slopeLong = 0;

    if (ind.emaS_lookback && ind.emaL_lookback && ind.currATR) {
        slopeShort = (ind.currEmaS - ind.emaS_lookback) / ind.currATR;
        slopeLong = (ind.currEmaL - ind.emaL_lookback) / ind.currATR;

        const slopeThreshold = SLOPE_THRESHOLD;
        isSlopeUp = slopeShort > slopeThreshold && slopeLong > slopeThreshold;
        isSlopeDown = slopeShort < -slopeThreshold && slopeLong < -slopeThreshold;
    }

    // Filters
    // We use prevVol (last closed candle) because currVol is currently forming and will always be artificially low
    const isHighVolume = ind.prevVol > ind.prevAvgVol;
    const isMacroValidBuy = !config.USE_MACRO_FILTER || ind.currPrice > ind.currMacro;
    const isMacroValidSell = !config.USE_MACRO_FILTER || ind.currPrice < ind.currMacro;
    const isRsiValidBuy = ind.currRSI < config.RSI_OVERBOUGHT;
    const isRsiValidSell = ind.currRSI > config.RSI_OVERSOLD;

    return {
        isGoldenCross, isDeathCross,
        isBuyRejection, isSellRejection,
        isSlopeUp, isSlopeDown, slopeShort, slopeLong,
        isHighVolume,
        isMacroValidBuy, isMacroValidSell,
        isRsiValidBuy, isRsiValidSell
    };
}

module.exports = {
    NAME,
    SLOPE_THRESHOLD,
    evaluate
};
