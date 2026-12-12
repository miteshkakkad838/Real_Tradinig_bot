const { EMA, SMA, ATR, RSI } = require("technicalindicators");

function sortAndDedupeCandles(candles) {
    if (!Array.isArray(candles)) return [];
    const byTime = new Map();
    for (const c of candles) {
        const t = Number(c && c.time);
        const open = parseFloat(c && c.open);
        const high = parseFloat(c && c.high);
        const low = parseFloat(c && c.low);
        const close = parseFloat(c && c.close);
        const volume = parseFloat(c && c.volume);
        if (
            Number.isFinite(t) &&
            Number.isFinite(open) &&
            Number.isFinite(high) &&
            Number.isFinite(low) &&
            Number.isFinite(close) &&
            Number.isFinite(volume)
        ) {
            byTime.set(t, { ...c, time: t, open, high, low, close, volume });
        }
    }
    return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

/**
 * Separates closed candles from a still-forming latest bar when present.
 */
function getClosedCandles(candles, resSeconds, nowSec = Math.floor(Date.now() / 1000)) {
    const sorted = sortAndDedupeCandles(candles);
    if (sorted.length === 0) {
        return { closedCandles: [], formingCandle: null };
    }
    const latest = sorted[sorted.length - 1];
    if (resSeconds && nowSec < latest.time + resSeconds) {
        return {
            closedCandles: sorted.slice(0, -1),
            formingCandle: latest
        };
    }
    return {
        closedCandles: sorted,
        formingCandle: null
    };
}

function computeIndicatorSeries(candles, cfg) {
    const closes = candles.map(c => c.close);
    const highs = candles.map(c => c.high);
    const lows = candles.map(c => c.low);
    const volumes = candles.map(c => c.volume);

    const emaShort = EMA.calculate({ period: cfg.EMA_SHORT_PERIOD, values: closes });
    const emaLong = EMA.calculate({ period: cfg.EMA_LONG_PERIOD, values: closes });
    const emaMacro = EMA.calculate({ period: cfg.EMA_MACRO_PERIOD, values: closes });
    const volSma = SMA.calculate({ period: cfg.VOLUME_SMA_PERIOD, values: volumes });
    const rsiCalc = RSI.calculate({ period: cfg.RSI_PERIOD, values: closes });
    const atrCalc = ATR.calculate({
        period: cfg.ATR_PERIOD,
        high: highs,
        low: lows,
        close: closes
    });

    const emaShortOffset = candles.length - emaShort.length;
    const emaLongOffset = candles.length - emaLong.length;
    const emaMacroOffset = candles.length - emaMacro.length;
    const volSmaOffset = candles.length - volSma.length;
    const rsiOffset = candles.length - rsiCalc.length;
    const atrOffset = candles.length - atrCalc.length;

    const maxOffset = Math.max(
        emaShortOffset,
        emaLongOffset,
        emaMacroOffset,
        volSmaOffset,
        rsiOffset,
        atrOffset
    );

    const aligned = candles.map((candle, i) => ({
        candle,
        emaShort: i >= emaShortOffset ? emaShort[i - emaShortOffset] : null,
        emaLong: i >= emaLongOffset ? emaLong[i - emaLongOffset] : null,
        emaMacro: i >= emaMacroOffset ? emaMacro[i - emaMacroOffset] : null,
        volSma: i >= volSmaOffset ? volSma[i - volSmaOffset] : null,
        rsi: i >= rsiOffset ? rsiCalc[i - rsiOffset] : null,
        atr: i >= atrOffset ? atrCalc[i - atrOffset] : null
    }));

    return { aligned, maxOffset };
}

/**
 * Evaluates entry signals purely at a closed-candle index.
 * Shared 1:1 between live bot and backtester to eliminate signal divergence.
 */
function evaluateSignalAtIndex(aligned, index, cfg) {
    const lookbackBars = cfg.SLOPE_LOOKBACK || 5;
    if (!Array.isArray(aligned) || index < Math.max(2, lookbackBars) || index >= aligned.length) {
        return null;
    }

    const curr = aligned[index];
    const prev = aligned[index - 1];
    const lookback = aligned[index - lookbackBars];

    if (
        curr.emaShort === null || curr.emaLong === null || curr.volSma === null ||
        curr.rsi === null || curr.atr === null ||
        prev.emaShort === null || prev.emaLong === null ||
        lookback.emaShort === null || lookback.emaLong === null
    ) {
        return null;
    }

    if (!Number.isFinite(curr.atr) || curr.atr <= 0) {
        return null;
    }

    const currPrice = curr.candle.close;
    const isGoldenCross = prev.emaShort <= prev.emaLong && curr.emaShort > curr.emaLong;
    const isDeathCross = prev.emaShort >= prev.emaLong && curr.emaShort < curr.emaLong;

    const emaProximity = (cfg.PULLBACK_ATR_TOLERANCE ?? 0) * curr.atr;
    const allowCounterColor = cfg.PULLBACK_ALLOW_COUNTER_COLOR !== false;
    const useBodyBreak = (cfg.PULLBACK_BREAK_MODE || "body") === "body";

    const isUptrend = curr.emaShort > curr.emaLong;
    const touchedEmaBuy = prev.candle.low <= prev.emaShort + emaProximity || prev.candle.low <= prev.emaLong + emaProximity;
    const validPullbackColorBuy = allowCounterColor ? true : prev.candle.close > prev.candle.open;
    const currTrendBuy = currPrice > curr.candle.open;
    const brokeHigh = useBodyBreak
        ? (currTrendBuy && currPrice > Math.max(prev.candle.open, prev.candle.close))
        : currPrice > prev.candle.high;
    const isBuyRejection = Boolean(cfg.USE_PULLBACK_ENTRIES) && isUptrend && touchedEmaBuy && validPullbackColorBuy && brokeHigh;

    const isDowntrend = curr.emaShort < curr.emaLong;
    const touchedEmaSell = prev.candle.high >= prev.emaShort - emaProximity || prev.candle.high >= prev.emaLong - emaProximity;
    const validPullbackColorSell = allowCounterColor ? true : prev.candle.close < prev.candle.open;
    const currTrendSell = currPrice < curr.candle.open;
    const brokeLow = useBodyBreak
        ? (currTrendSell && currPrice < Math.min(prev.candle.open, prev.candle.close))
        : currPrice < prev.candle.low;
    const isSellRejection = Boolean(cfg.USE_PULLBACK_ENTRIES) && isDowntrend && touchedEmaSell && validPullbackColorSell && brokeLow;

    const slopeShort = (curr.emaShort - lookback.emaShort) / curr.atr;
    const slopeLong = (curr.emaLong - lookback.emaLong) / curr.atr;
    const threshold = cfg.SLOPE_THRESHOLD ?? 0.15;
    const useSlope = cfg.USE_SLOPE_FILTER !== false;
    const isSlopeUp = !useSlope || (slopeShort > threshold && slopeLong > threshold);
    const isSlopeDown = !useSlope || (slopeShort < -threshold && slopeLong < -threshold);

    const useVolume = cfg.USE_VOLUME_FILTER !== false;
    const volMinRatio = cfg.VOLUME_MIN_RATIO ?? 1.0;
    const isHighVolume = !useVolume || curr.candle.volume > (curr.volSma * volMinRatio);
    const isMacroValidBuy = !cfg.USE_MACRO_FILTER || (curr.emaMacro !== null && currPrice > curr.emaMacro);
    const isMacroValidSell = !cfg.USE_MACRO_FILTER || (curr.emaMacro !== null && currPrice < curr.emaMacro);
    const useRsi = cfg.USE_RSI_FILTER !== false;
    const isRsiValidBuy = !useRsi || curr.rsi < cfg.RSI_OVERBOUGHT;
    const isRsiValidSell = !useRsi || curr.rsi > cfg.RSI_OVERSOLD;

    const diagnostics = {
        price: currPrice,
        candleTime: curr.candle.time,
        emaShort: curr.emaShort,
        emaLong: curr.emaLong,
        emaMacro: curr.emaMacro,
        slopeShort,
        slopeLong,
        volume: curr.candle.volume,
        volSma: curr.volSma,
        rsi: curr.rsi,
        atr: curr.atr,
        isHighVolume,
        isMacroValidBuy,
        isMacroValidSell,
        isRsiValidBuy,
        isRsiValidSell,
        isSlopeUp,
        isSlopeDown
    };

    if (isGoldenCross || isBuyRejection) {
        const signalName = isGoldenCross ? "Golden Cross" : "Pullback Rejection";
        const passed = isHighVolume && isMacroValidBuy && isRsiValidBuy && isSlopeUp;
        return {
            rawSignal: "buy",
            signal: passed ? "buy" : null,
            signalName,
            price: currPrice,
            atr: curr.atr,
            slPrice: currPrice - (curr.atr * cfg.ATR_MULTIPLIER),
            candleTime: curr.candle.time,
            diagnostics
        };
    }

    if (isDeathCross || isSellRejection) {
        const signalName = isDeathCross ? "Death Cross" : "Pullback Rejection";
        const passed = isHighVolume && isMacroValidSell && isRsiValidSell && isSlopeDown;
        return {
            rawSignal: "sell",
            signal: passed ? "sell" : null,
            signalName,
            price: currPrice,
            atr: curr.atr,
            slPrice: currPrice + (curr.atr * cfg.ATR_MULTIPLIER),
            candleTime: curr.candle.time,
            diagnostics
        };
    }

    return {
        rawSignal: null,
        signal: null,
        signalName: null,
        price: currPrice,
        atr: curr.atr,
        slPrice: null,
        candleTime: curr.candle.time,
        diagnostics
    };
}

module.exports = {
    sortAndDedupeCandles,
    getClosedCandles,
    computeIndicatorSeries,
    evaluateSignalAtIndex
};
