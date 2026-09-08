const { EMA, SMA, ATR, RSI } = require("technicalindicators");
const config = require("../../config");
const api = require("../exchange/deltaClient");

/**
 * Fetches the latest candles and returns the single snapshot of indicator
 * values the live strategy needs.
 *
 * NOTE: Delta returns candles newest-first, so the array is reversed to be
 * oldest-first before any indicator is calculated.
 */
async function getIndicators() {
    // Fetch enough candles for the longest indicator (usually 200 EMA)
    const limit = Math.max(config.EMA_MACRO_PERIOD, config.VOLUME_SMA_PERIOD, config.ATR_PERIOD, config.RSI_PERIOD) + 10;
    const candles = await api.getCandles(config.SYMBOL, config.TIMEFRAME, limit);

    if (!candles || candles.length < limit) {
        console.log("Not enough candles fetched");
        return null;
    }

    const reversedCandles = [...candles].reverse();

    const closes = reversedCandles.map(c => parseFloat(c.close));
    const highs = reversedCandles.map(c => parseFloat(c.high));
    const lows = reversedCandles.map(c => parseFloat(c.low));
    const volumes = reversedCandles.map(c => parseFloat(c.volume));

    // Calculate Indicators
    const emaShort = EMA.calculate({ period: config.EMA_SHORT_PERIOD, values: closes });
    const emaLong = EMA.calculate({ period: config.EMA_LONG_PERIOD, values: closes });
    const emaMacro = EMA.calculate({ period: config.EMA_MACRO_PERIOD, values: closes });
    const volSma = SMA.calculate({ period: config.VOLUME_SMA_PERIOD, values: volumes });

    const rsiCalc = RSI.calculate({ period: config.RSI_PERIOD, values: closes });
    const atrCalc = ATR.calculate({
        period: config.ATR_PERIOD,
        high: highs,
        low: lows,
        close: closes
    });

    const currPrice = closes[closes.length - 1];

    const currEmaS = emaShort[emaShort.length - 1];
    const prevEmaS = emaShort[emaShort.length - 2];
    const emaS_lookback = emaShort[emaShort.length - 6];

    const currEmaL = emaLong[emaLong.length - 1];
    const prevEmaL = emaLong[emaLong.length - 2];
    const emaL_lookback = emaLong[emaLong.length - 6];

    const currMacro = emaMacro[emaMacro.length - 1];

    const currVol = volumes[volumes.length - 1];
    const avgVol = volSma[volSma.length - 1];

    // We need the volume of the last FULLY CLOSED candle to validate momentum
    const prevVol = volumes[volumes.length - 2];
    const prevAvgVol = volSma[volSma.length - 2];

    const currRSI = rsiCalc[rsiCalc.length - 1];
    const currATR = atrCalc[atrCalc.length - 1];

    // Previous candle OHLC for pullback analysis
    const prevOpen = parseFloat(reversedCandles[reversedCandles.length - 2].open);
    const prevHigh = highs[highs.length - 2];
    const prevLow = lows[lows.length - 2];
    const prevClose = closes[closes.length - 2];

    return {
        currPrice,
        currEmaS, prevEmaS, emaS_lookback,
        currEmaL, prevEmaL, emaL_lookback,
        currMacro,
        currVol, avgVol,
        prevVol, prevAvgVol,
        currRSI, currATR,
        prevOpen, prevHigh, prevLow, prevClose
    };
}

module.exports = {
    getIndicators
};
