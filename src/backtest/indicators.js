const { EMA, SMA, ATR, RSI } = require("technicalindicators");
const config = require("../../config");

/**
 * Computes every indicator across the whole candle array and re-aligns each
 * result back onto the candle index (technicalindicators returns shorter
 * arrays, so each series is offset by its own warm-up period and null-padded).
 *
 * Returns { aligned, maxOffset } where aligned[i] pairs candle i with its
 * indicator values, and maxOffset is the first index where all are ready.
 */
function calculateIndicators(candles) {
    const closes = candles.map(c => parseFloat(c.close));
    const highs = candles.map(c => parseFloat(c.high));
    const lows = candles.map(c => parseFloat(c.low));
    const volumes = candles.map(c => parseFloat(c.volume));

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

    const aligned = [];
    const maxOffset = Math.max(
        config.EMA_SHORT_PERIOD,
        config.EMA_LONG_PERIOD,
        config.EMA_MACRO_PERIOD,
        config.VOLUME_SMA_PERIOD,
        config.RSI_PERIOD,
        config.ATR_PERIOD
    );

    for (let i = 0; i < candles.length; i++) {
        const emaShortVal = i >= config.EMA_SHORT_PERIOD - 1 ? emaShort[i - (config.EMA_SHORT_PERIOD - 1)] : null;
        const emaLongVal = i >= config.EMA_LONG_PERIOD - 1 ? emaLong[i - (config.EMA_LONG_PERIOD - 1)] : null;
        const emaMacroVal = i >= config.EMA_MACRO_PERIOD - 1 ? emaMacro[i - (config.EMA_MACRO_PERIOD - 1)] : null;
        const volSmaVal = i >= config.VOLUME_SMA_PERIOD - 1 ? volSma[i - (config.VOLUME_SMA_PERIOD - 1)] : null;
        const rsiVal = i >= config.RSI_PERIOD - 1 ? rsiCalc[i - (config.RSI_PERIOD - 1)] : null;
        const atrVal = i >= config.ATR_PERIOD - 1 ? atrCalc[i - (config.ATR_PERIOD - 1)] : null;

        aligned.push({
            candle: candles[i],
            emaShort: emaShortVal,
            emaLong: emaLongVal,
            emaMacro: emaMacroVal,
            volSma: volSmaVal,
            rsi: rsiVal,
            atr: atrVal
        });
    }

    return { aligned, maxOffset };
}

module.exports = {
    calculateIndicators
};
