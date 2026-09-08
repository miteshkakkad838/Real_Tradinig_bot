/**
 * Pine Script compatible math helpers.
 *
 * The `technicalindicators` package does NOT smooth the same way TradingView
 * does, so any strategy ported from Pine must use these instead — otherwise
 * the JS signals silently drift away from what you see on the chart.
 *
 * Shared by all Pine-ported strategies. Nothing here is strategy specific.
 */

/**
 * ta.tr(true) — True Range.
 * On the first bar Pine falls back to (high - low) because close[1] is na.
 */
function trueRange(highs, lows, closes) {
    const out = [];
    for (let i = 0; i < highs.length; i++) {
        if (i === 0) {
            out.push(highs[i] - lows[i]);
        } else {
            out.push(Math.max(
                highs[i] - lows[i],
                Math.abs(highs[i] - closes[i - 1]),
                Math.abs(lows[i] - closes[i - 1])
            ));
        }
    }
    return out;
}

/**
 * ta.rma(src, length) — Wilder's smoothing, as TradingView implements it:
 * seeded with the SMA of the first `length` values, then
 * rma = alpha * src + (1 - alpha) * rma[1]   with alpha = 1 / length.
 * Returns null for every bar before the seed is available.
 */
function rma(values, length) {
    const out = new Array(values.length).fill(null);
    if (values.length < length) return out;

    const alpha = 1 / length;
    let sum = 0;
    for (let i = 0; i < length; i++) sum += values[i];

    let prev = sum / length;
    out[length - 1] = prev;

    for (let i = length; i < values.length; i++) {
        prev = alpha * values[i] + (1 - alpha) * prev;
        out[i] = prev;
    }
    return out;
}

/**
 * ta.atr(length) — rma of true range. null until seeded, matching Pine's na.
 */
function atr(highs, lows, closes, length) {
    return rma(trueRange(highs, lows, closes), length);
}

/**
 * ta.cum(high - low) / (bar_index + 1) — the running mean bar range.
 * Used as Pine's nz() fallback while ta.atr() is still na.
 */
function cumulativeMeanRange(highs, lows) {
    const out = [];
    let cum = 0;
    for (let i = 0; i < highs.length; i++) {
        cum += highs[i] - lows[i];
        out.push(cum / (i + 1));
    }
    return out;
}

module.exports = {
    trueRange,
    rma,
    atr,
    cumulativeMeanRange
};
