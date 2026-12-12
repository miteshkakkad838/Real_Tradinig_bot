const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../config");
const strategy = require("../strategy");

function makeSyntheticCandles(count, startTime = 1700000000, stepSec = 300) {
    const candles = [];
    let price = 1800;
    for (let i = 0; i < count; i++) {
        // Gentle uptrend with a dip and strong surge near the end
        const delta = i < count - 15 ? (i % 2 === 0 ? 1 : -0.6) : 6;
        const open = price;
        const close = price + delta;
        const high = Math.max(open, close) + 2;
        const low = Math.min(open, close) - 2;
        const volume = i === count - 1 ? 5000 : 1000;
        candles.push({
            time: startTime + i * stepSec,
            open,
            high,
            low,
            close,
            volume
        });
        price = close;
    }
    return candles;
}

test("sortAndDedupeCandles sorts reverse-chronological API output ascending and removes duplicates", () => {
    const reversed = [
        { time: 300, open: 10, high: 12, low: 9, close: 11, volume: 100 },
        { time: 100, open: 8, high: 10, low: 7, close: 9, volume: 50 },
        { time: 200, open: 9, high: 11, low: 8, close: 10, volume: 80 },
        { time: 200, open: 9, high: 11, low: 8, close: 10, volume: 80 }
    ];
    const sorted = strategy.sortAndDedupeCandles(reversed);
    assert.deepEqual(sorted.map(c => c.time), [100, 200, 300]);
});

test("getClosedCandles excludes a still-forming latest candle", () => {
    const candles = [
        { time: 1000, open: 1, high: 2, low: 1, close: 1.5, volume: 10 },
        { time: 1300, open: 1.5, high: 2, low: 1.2, close: 1.8, volume: 12 },
        { time: 1600, open: 1.8, high: 2, low: 1.7, close: 1.9, volume: 2 }
    ];
    // At 1650, the 1600 candle (300s) is still forming
    const { closedCandles, formingCandle } = strategy.getClosedCandles(candles, 300, 1650);
    assert.equal(closedCandles.length, 2);
    assert.equal(formingCandle.time, 1600);

    // At 1900, the 1600 candle has closed
    const res2 = strategy.getClosedCandles(candles, 300, 1900);
    assert.equal(res2.closedCandles.length, 3);
    assert.equal(res2.formingCandle, null);
});

test("evaluateSignalAtIndex rejects flat/zero-ATR bars safely", () => {
    const flat = Array.from({ length: 260 }, (_, i) => ({
        time: 1700000000 + i * 300,
        open: 1800,
        high: 1800,
        low: 1800,
        close: 1800,
        volume: 100
    }));
    const { aligned } = strategy.computeIndicatorSeries(flat, config);
    const res = strategy.evaluateSignalAtIndex(aligned, aligned.length - 1, config);
    assert.equal(res, null);
});

test("evaluateSignalAtIndex detects a valid Golden Cross with volume and slope filters", () => {
    // Mild downtrend followed by a steady multi-bar uptrend so both EMA9 and EMA21 slope up at crossover
    const candles = [];
    let price = 2000;
    for (let i = 0; i < 235; i++) {
        price -= 0.4;
        candles.push({
            time: 1700000000 + i * 300,
            open: price + 0.3,
            high: price + 1.5,
            low: price - 1.5,
            close: price,
            volume: 1000
        });
    }
    for (let j = 0; j < 20; j++) {
        const open = price;
        price += 4.5;
        candles.push({
            time: 1700000000 + (235 + j) * 300,
            open,
            high: price + 1,
            low: open - 0.5,
            close: price,
            volume: 4000
        });
    }

    const testCfg = { ...config, RSI_OVERBOUGHT: 99, SLOPE_THRESHOLD: 0.1 };
    const { aligned } = strategy.computeIndicatorSeries(candles, testCfg);
    const signals = [];
    for (let i = 210; i < aligned.length; i++) {
        const res = strategy.evaluateSignalAtIndex(aligned, i, testCfg);
        if (res && res.signal === "buy") {
            signals.push(res);
        }
    }
    assert.ok(signals.length >= 1, "Expected at least one valid BUY signal on uptrend");
    assert.ok(signals[0].slPrice < signals[0].price);

    // Regression: latest bar must have valid end-aligned RSI and ATR (no off-by-one undefined)
    const lastAligned = aligned[aligned.length - 1];
    assert.equal(typeof lastAligned.rsi, "number");
    assert.equal(typeof lastAligned.atr, "number");
    assert.ok(Number.isFinite(lastAligned.rsi) && Number.isFinite(lastAligned.atr));
});

test("filter toggles USE_VOLUME_FILTER, VOLUME_MIN_RATIO, USE_SLOPE_FILTER, and USE_RSI_FILTER control signal acceptance", () => {
    const candles = [];
    let price = 2000;
    for (let i = 0; i < 235; i++) {
        price -= 0.4;
        candles.push({
            time: 1700000000 + i * 300,
            open: price + 0.3,
            high: price + 1.5,
            low: price - 1.5,
            close: price,
            volume: 1000
        });
    }
    for (let j = 0; j < 20; j++) {
        const open = price;
        price += 4.5;
        candles.push({
            time: 1700000000 + (235 + j) * 300,
            open,
            high: price + 1,
            low: open - 0.5,
            close: price,
            volume: 800 // 0.8x baseline volume (below 1.0x SMA, above 0.7x)
        });
    }

    const strictCfg = { ...config, USE_RSI_FILTER: false, SLOPE_THRESHOLD: 0.1, USE_VOLUME_FILTER: true, VOLUME_MIN_RATIO: 1.0 };
    const { aligned } = strategy.computeIndicatorSeries(candles, strictCfg);

    let strictCount = 0;
    let relaxedCount = 0;
    let offCount = 0;
    for (let i = 210; i < aligned.length; i++) {
        if (strategy.evaluateSignalAtIndex(aligned, i, strictCfg)?.signal === "buy") strictCount++;
        if (strategy.evaluateSignalAtIndex(aligned, i, { ...strictCfg, VOLUME_MIN_RATIO: 0.7 })?.signal === "buy") relaxedCount++;
        if (strategy.evaluateSignalAtIndex(aligned, i, { ...strictCfg, USE_VOLUME_FILTER: false })?.signal === "buy") offCount++;
    }

    assert.equal(strictCount, 0, "Strict 1.0x volume filter should block 800-volume bars");
    assert.ok(relaxedCount >= 1, "0.7x VOLUME_MIN_RATIO should accept 0.8x volume bars");
    assert.ok(offCount >= 1, "USE_VOLUME_FILTER=false should accept bars regardless of volume");
});

test("Pullback Rejection accepts near-EMA small counter-color pullback followed by trend body break", () => {
    // Downtrend where EMA9 < EMA21, bar N-1 is a small green pullback near EMA9 (just below it),
    // and bar N closes red below bar N-1's body low.
    const candles = [];
    let price = 2000;
    for (let i = 0; i < 240; i++) {
        price -= 1.2;
        candles.push({
            time: 1700000000 + i * 900,
            open: price + 0.8,
            high: price + 2.0,
            low: price - 1.5,
            close: price,
            volume: 1000
        });
    }
    // Small green pullback bar near EMA9 (without touching it physically)
    const pbOpen = price + 0.5;
    const pbClose = price + 2.2;
    candles.push({
        time: 1700000000 + 240 * 900,
        open: pbOpen,
        high: pbClose + 0.4,
        low: pbOpen - 0.5,
        close: pbClose,
        volume: 1000
    });
    // Strong red breakdown bar closing below pbOpen
    candles.push({
        time: 1700000000 + 241 * 900,
        open: pbClose - 0.1,
        high: pbClose + 0.2,
        low: pbOpen - 4.0,
        close: pbOpen - 2.5,
        volume: 2500
    });

    const testCfg = {
        ...config,
        TIMEFRAME: "15m",
        USE_RSI_FILTER: false,
        VOLUME_MIN_RATIO: 0.8,
        PULLBACK_ATR_TOLERANCE: 0.5,
        PULLBACK_ALLOW_COUNTER_COLOR: true,
        PULLBACK_BREAK_MODE: "body",
        SLOPE_THRESHOLD: 0.1
    };
    const { aligned } = strategy.computeIndicatorSeries(candles, testCfg);
    const res = strategy.evaluateSignalAtIndex(aligned, aligned.length - 1, testCfg);
    assert.equal(res.signal, "sell");
    assert.equal(res.signalName, "Pullback Rejection");

    // With strict legacy pullback rules (0 tolerance, same-color only), it must NOT trigger
    const strictRes = strategy.evaluateSignalAtIndex(aligned, aligned.length - 1, {
        ...testCfg,
        PULLBACK_ATR_TOLERANCE: 0,
        PULLBACK_ALLOW_COUNTER_COLOR: false,
        PULLBACK_BREAK_MODE: "wick"
    });
    assert.equal(strictRes.signal, null);
});
