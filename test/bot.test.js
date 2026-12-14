const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const config = require("../config");
const stateMgr = require("../state");
const strategy = require("../strategy");
const backtest = require("../backtest");
const { createBot } = require("../bot");
const { createControlServer } = require("../controlServer");

function buildBullishCrossCandles(nowSec) {
    const candles = [];
    const total = 255;
    const start = nowSec - total * 300;
    let price = 2000;
    for (let i = 0; i < 235; i++) {
        price -= 0.4;
        candles.push({
            time: start + i * 300,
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
            time: start + (235 + j) * 300,
            open,
            high: price + 1,
            low: open - 0.5,
            close: price,
            volume: 4000
        });
    }
    return candles;
}

test("DRY_RUN bot enters on closed signal without calling exchange order endpoint and exits on TP", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-dryrun-"));
    const stateFile = path.join(tmpDir, "dry_state.json");
    const historyFile = path.join(tmpDir, "dry_history.json");

    let orderCalls = 0;
    let nowSec = 1700100000;
    const candles5m = buildBullishCrossCandles(nowSec);
    // Find exact index where Golden Cross fires and slice candles so it's the latest closed bar
    const cfg = {
        ...config,
        ENV: "testnet",
        DRY_RUN: true,
        TIMEFRAME: "5m",
        EXIT_MODE: "fixed",
        RSI_OVERBOUGHT: 99,
        SLOPE_THRESHOLD: 0.1,
        CANDLE_LIMIT: 260,
        DRY_RUN_INITIAL_BALANCE: 1000
    };
    const { aligned } = strategy.computeIndicatorSeries(candles5m, cfg);
    let signalIdx = -1;
    for (let i = 210; i < aligned.length; i++) {
        const res = strategy.evaluateSignalAtIndex(aligned, i, cfg);
        if (res && res.signal === "buy") {
            signalIdx = i;
            break;
        }
    }
    assert.ok(signalIdx > 0, "Synthetic dataset should trigger a buy signal");

    const sliced5m = candles5m.slice(0, signalIdx + 1);
    nowSec = sliced5m[sliced5m.length - 1].time + 305; // ensure latest bar is closed

    let candles1m = [];
    const mockApi = {
        getCandles: async (symbol, res) => (res === "1m" ? candles1m : sliced5m),
        placeOrder: async () => { orderCalls++; return {}; },
        getPositions: async () => [],
        getWalletBalance: async () => 1000
    };

    const bot = createBot({
        config: cfg,
        api: mockApi,
        stateFile,
        historyFile,
        baseDir: tmpDir,
        nowFn: () => nowSec * 1000,
        notifier: { sendAlert: () => {} }
    });

    await bot.runTick();
    assert.equal(orderCalls, 0, "DRY_RUN must never call api.placeOrder");
    let st = stateMgr.loadState(stateFile, 1000);
    let ethSt = stateMgr.getSymbolState(st, "ETHUSD");
    assert.equal(ethSt.isActive, true);
    assert.equal(ethSt.side, "buy");

    // Second tick on same candle should not re-enter
    await bot.runTick();
    assert.equal(orderCalls, 0);

    // Simulate 1m candle hitting fixed TP
    const riskDist = Math.abs(ethSt.entryPrice - ethSt.initialSL);
    const tp = ethSt.entryPrice + cfg.FIXED_RR_RATIO * riskDist;
    candles1m = [{ time: nowSec, open: ethSt.entryPrice, high: tp + 5, low: ethSt.entryPrice - 1, close: tp + 1, volume: 100 }];

    await bot.runTick();
    st = stateMgr.loadState(stateFile, 1000);
    ethSt = stateMgr.getSymbolState(st, "ETHUSD");
    assert.equal(ethSt.isActive, false);
    assert.ok(st.dryRunBalance > 1000, "Simulated balance should increase after TP hit");

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("reconcileExchangePosition clears stale local state when exchange is flat and halts on orphan exchange position", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-reconcile-"));
    const stateFile = path.join(tmpDir, "state.json");
    const historyFile = path.join(tmpDir, "history.json");

    stateMgr.saveState({
        ...stateMgr.getDefaultState(1000),
        version: 2,
        isActive: true,
        side: "buy",
        entryPrice: 1800,
        initialSL: 1780,
        currentSL: 1780,
        size: 3,
        slOrderId: "sl_123"
    }, stateFile);

    let cancelledOrderId = null;
    let placedOrders = 0;
    let exchangePositions = [];

    const mockApi = {
        getPositions: async () => exchangePositions,
        cancelOrder: async id => { cancelledOrderId = id; },
        placeOrder: async () => { placedOrders++; return { id: "ord_1" }; },
        getCandles: async () => []
    };

    const bot = createBot({
        config: { ...config, SYMBOLS: ["ETHUSD"], DRY_RUN: false, ALLOW_MANUAL_POSITIONS: false, ENV: "testnet", API_KEY: "k", API_SECRET: "s" },
        api: mockApi,
        stateFile,
        historyFile,
        baseDir: tmpDir,
        notifier: { sendAlert: () => {} }
    });

    const afterFlat = await bot.reconcileExchangePosition("ETHUSD");
    assert.equal(afterFlat.symState.isActive, false);
    assert.equal(cancelledOrderId, "sl_123");
    assert.equal(placedOrders, 0, "Must not send closing market order if exchange is already flat");

    // Reconciling an external close whose SL order actually filled must capture exitPrice & dailyRealizedPnl
    stateMgr.updateSymbolState("ETHUSD", {
        isActive: true,
        side: "buy",
        entryPrice: 1800,
        initialSL: 1780,
        currentSL: 1780,
        size: 2,
        slOrderId: "sl_filled_1"
    }, stateFile, 1000);
    mockApi.getOrder = async id => ({ id, state: "closed", average_fill_price: "1779.50" });
    const afterSlFill = await bot.reconcileExchangePosition("ETHUSD");
    assert.equal(afterSlFill.symState.isActive, false);
    assert.ok(afterSlFill.state.dailyRealizedPnl < 0, "Realized SL loss must update dailyRealizedPnl");
    const hist = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    const lastEv = hist[hist.length - 1];
    assert.equal(lastEv.type, "reconciled_external_close");
    assert.equal(lastEv.exitPrice, 1779.5);
    assert.ok(lastEv.pnl < 0);

    // Now test unexpected orphan position on exchange
    exchangePositions = [{ product_id: 1699, size: -4 }];
    const afterOrphan = await bot.reconcileExchangePosition("ETHUSD");
    assert.equal(afterOrphan.state.haltedReason, "unexpected_exchange_position");

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("non-dry-run executeTrade verifies fill, places exchange SL, and aborts entry if reversal close fails", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-live-mock-"));
    const stateFile = path.join(tmpDir, "state.json");
    const historyFile = path.join(tmpDir, "history.json");

    const placedOrders = [];
    const mockApi = {
        getWalletBalance: async () => 1000,
        getProductLeverage: async () => 10,
        getPositions: async () => [],
        getOrder: async id => ({ id, state: "closed", average_fill_price: "2005.50", unfilled_size: 0 }),
        placeOrder: async (productId, side, size, type, extra) => {
            if (extra && extra.reduce_only) {
                throw new Error("Simulated close failure");
            }
            const rec = { id: "ord_entry_1", productId, side, size, type, extra };
            placedOrders.push(rec);
            return { id: "ord_entry_1", state: "open", averageFillPrice: null, clientOrderId: extra.client_order_id };
        },
        placeStopOrder: async (productId, side, size, stopPrice, extra) => {
            const rec = { id: "sl_order_1", productId, side, size, stopPrice, extra };
            placedOrders.push(rec);
            return { id: "sl_order_1", state: "open" };
        }
    };

    const bot = createBot({
        config: {
            ...config,
            SYMBOLS: ["ETHUSD"],
            ENV: "testnet",
            DRY_RUN: false,
            API_KEY: "test_k",
            API_SECRET: "test_s",
            ENABLE_EXCHANGE_SL: true
        },
        api: mockApi,
        stateFile,
        historyFile,
        baseDir: tmpDir,
        notifier: { sendAlert: () => {} }
    });

    const ok = await bot.executeTrade("buy", 2000, 1980, "Golden Cross", Math.floor(Date.now() / 1000), "ETHUSD");
    assert.equal(ok, true);
    assert.equal(placedOrders.length, 2);
    assert.ok(placedOrders[0].extra.client_order_id.startsWith("en_ETHU"));
    assert.equal(placedOrders[1].side, "sell");
    assert.equal(placedOrders[1].stopPrice, 1980);

    const st = stateMgr.loadState(stateFile, 1000);
    const ethSt = stateMgr.getSymbolState(st, "ETHUSD");
    assert.equal(ethSt.entryPrice, 2005.5);
    assert.equal(ethSt.slOrderId, "sl_order_1");

    // Simulate reversal close failure: must abort closing/opening cleanly
    await assert.rejects(
        () => bot.closeActivePosition(ethSt, 2010, "close_reversal", "ETHUSD"),
        /Simulated close failure/
    );
    const stAfter = stateMgr.loadState(stateFile, 1000);
    assert.equal(stateMgr.getSymbolState(stAfter, "ETHUSD").isActive, true);

    // Simulate 100x leverage on exchange: bot must block entry before placing any order
    let blockedCalls = 0;
    const highLevBot = createBot({
        config: { ...config, SYMBOLS: ["XAUTUSD"], ENV: "testnet", DRY_RUN: false, API_KEY: "k", API_SECRET: "s" },
        api: {
            getWalletBalance: async () => 100,
            getProductLeverage: async () => 100,
            placeOrder: async () => { blockedCalls++; return {}; }
        },
        stateFile: path.join(tmpDir, "state2.json"),
        historyFile: path.join(tmpDir, "hist2.json"),
        baseDir: tmpDir,
        notifier: { sendAlert: () => {} }
    });
    const blockedOk = await highLevBot.executeTrade("sell", 3635, 3655, "Death Cross", Math.floor(Date.now() / 1000), "XAUTUSD");
    assert.equal(blockedOk, false);
    assert.equal(blockedCalls, 0);

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("multi-symbol DRY_RUN allocates margin up to 40% (3x eff lev) per symbol without exceeding wallet balance", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-multi-"));
    const stateFile = path.join(tmpDir, "multi_state.json");
    const historyFile = path.join(tmpDir, "multi_history.json");

    const nowSec = 1700100000;
    const baseCandles = buildBullishCrossCandles(nowSec);
    const cfg = {
        ...config,
        SYMBOLS: ["ETHUSD", "XAUTUSD"],
        ENV: "testnet",
        DRY_RUN: true,
        TIMEFRAME: "5m",
        RSI_OVERBOUGHT: 99,
        SLOPE_THRESHOLD: 0.1,
        CANDLE_LIMIT: 260,
        DRY_RUN_INITIAL_BALANCE: 100
    };
    const { aligned } = strategy.computeIndicatorSeries(baseCandles, cfg);
    let signalIdx = -1;
    for (let i = 210; i < aligned.length; i++) {
        if (strategy.evaluateSignalAtIndex(aligned, i, cfg)?.signal === "buy") {
            signalIdx = i;
            break;
        }
    }
    const ethCandles = baseCandles.slice(0, signalIdx + 1);
    const goldCandles = ethCandles.map(c => ({
        ...c,
        open: c.open * 1.8,
        high: c.high * 1.8,
        low: c.low * 1.8,
        close: c.close * 1.8
    }));
    const barNowSec = ethCandles[ethCandles.length - 1].time + 305;

    const mockApi = {
        getProduct: async sym => sym === "XAUTUSD"
            ? { id: 181689, symbol: "XAUTUSD", contractValue: 0.001, tickSize: 0.01 }
            : { id: 1699, symbol: "ETHUSD", contractValue: 0.01, tickSize: 0.05 },
        getCandles: async (sym, res) => {
            if (res === "1m") return [];
            return sym === "XAUTUSD" ? goldCandles : ethCandles;
        }
    };

    const bot = createBot({
        config: cfg,
        api: mockApi,
        stateFile,
        historyFile,
        baseDir: tmpDir,
        nowFn: () => barNowSec * 1000,
        notifier: { sendAlert: () => {} }
    });
    await bot.init();
    await bot.runTick();

    const st = stateMgr.loadState(stateFile, 100);
    const ethSt = stateMgr.getSymbolState(st, "ETHUSD");
    const goldSt = stateMgr.getSymbolState(st, "XAUTUSD");

    assert.equal(ethSt.isActive, true);
    assert.equal(goldSt.isActive, true);
    // Margin reserved per symbol is <= 40% (and <= 30% under 3x MAX_EFFECTIVE_LEVERAGE at 10x), combined <= 100
    assert.ok(ethSt.marginReserved <= 40, `ETH margin ${ethSt.marginReserved} should be <= 40`);
    assert.ok(goldSt.marginReserved <= 40, `XAUT margin ${goldSt.marginReserved} should be <= 40`);
    assert.ok(ethSt.marginReserved + goldSt.marginReserved <= 100, "Combined margin must not exceed total wallet balance");
    assert.ok(ethSt.size >= 10, `Expected leveraged ETH size >= 10 on $100 wallet, got ${ethSt.size}`);

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("runTick isolates per-symbol errors so a failure on ETHUSD does not skip XAUTUSD", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-iso-"));
    const stateFile = path.join(tmpDir, "iso_state.json");
    const historyFile = path.join(tmpDir, "iso_history.json");

    let xautChecked = false;
    const bot = createBot({
        config: { ...config, SYMBOLS: ["ETHUSD", "XAUTUSD"], ENV: "testnet", DRY_RUN: true, TIMEFRAME: "15m" },
        api: {
            getCandles: async sym => {
                if (sym === "ETHUSD") throw new Error("HTTP 503: Service Unavailable");
                xautChecked = true;
                return [];
            }
        },
        stateFile,
        historyFile,
        baseDir: tmpDir,
        notifier: { sendAlert: () => {} }
    });

    await bot.runTick();
    assert.equal(xautChecked, true, "XAUTUSD must still be processed when ETHUSD fails");

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("bot init survives transient 503 outage, skips trading while unverified, and recovers on next tick", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-recover-"));
    const stateFile = path.join(tmpDir, "rec_state.json");
    const historyFile = path.join(tmpDir, "rec_history.json");

    let productCalls = 0;
    let candleCalls = 0;
    const bot = createBot({
        config: { ...config, SYMBOLS: ["ETHUSD"], ENV: "testnet", DRY_RUN: false, API_KEY: "k", API_SECRET: "s", TIMEFRAME: "15m" },
        api: {
            getProduct: async () => {
                productCalls++;
                if (productCalls === 1) throw new Error("HTTP 503: Service Unavailable");
                return { id: 1699, symbol: "ETHUSD", contractValue: 0.01, tickSize: 0.05 };
            },
            getPositions: async () => [],
            getCandles: async () => {
                candleCalls++;
                return [];
            }
        },
        stateFile,
        historyFile,
        baseDir: tmpDir,
        notifier: { sendAlert: () => {} }
    });

    // Startup does not crash on transient 503
    await bot.init();
    assert.equal(productCalls, 1);

    // Next tick retries getProduct, verifies, and proceeds to scan candles
    await bot.runTick();
    assert.equal(productCalls, 2);
    assert.equal(candleCalls, 1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("trailing mode moves SL to CTC (entryPrice) at 1:1, then +1R at 1:2, and updates exchange stop order", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-ctc-"));
    const stateFile = path.join(tmpDir, "ctc_state.json");
    const historyFile = path.join(tmpDir, "ctc_history.json");

    stateMgr.updateSymbolState("ETHUSD", {
        isActive: true,
        side: "buy",
        entryPrice: 1500,
        initialSL: 1480, // riskDist = 20
        currentSL: 1480,
        size: 2,
        takeProfitLevel: 0,
        slOrderId: "sl_orig"
    }, stateFile, 1000);

    let candles1m = [];
    const cancelledIds = [];
    const placedStops = [];

    const bot = createBot({
        config: {
            ...config,
            SYMBOLS: ["ETHUSD"],
            ENV: "testnet",
            DRY_RUN: false,
            API_KEY: "k",
            API_SECRET: "s",
            EXIT_MODE: "trailing",
            TRAILING_START_R: 1,
            ENABLE_EXCHANGE_SL: true
        },
        api: {
            getPositions: async () => [{ product_id: 1699, size: 2 }],
            getCandles: async () => candles1m,
            cancelOrder: async id => { cancelledIds.push(id); },
            placeStopOrder: async (pid, side, size, stopPrice) => {
                const id = `sl_${placedStops.length + 1}`;
                placedStops.push({ id, side, size, stopPrice });
                return { id };
            }
        },
        stateFile,
        historyFile,
        baseDir: tmpDir,
        notifier: { sendAlert: () => {} }
    });
    bot.setProductSpec({ id: 1699, contractValue: 0.01, tickSize: 0.05 }, "ETHUSD");

    // 1. Price hits 1:1 (1500 + 20 = 1520) -> SL must move to CTC (1500)
    candles1m = [{ time: 1700000000, open: 1510, high: 1521, low: 1505, close: 1519, volume: 100 }];
    await bot.manageOpenPositions("ETHUSD");

    let st = stateMgr.loadState(stateFile, 1000);
    let ethSt = stateMgr.getSymbolState(st, "ETHUSD");
    assert.equal(ethSt.currentSL, 1500, "SL must move to exact entryPrice (CTC) at 1:1");
    assert.equal(ethSt.takeProfitLevel, 1);
    assert.deepEqual(cancelledIds, ["sl_orig"]);
    assert.equal(placedStops[0].stopPrice, 1500);

    // 2. Price hits 1:2 (1500 + 40 = 1540) -> SL must move to +1R (1520)
    candles1m = [{ time: 1700000060, open: 1525, high: 1542, low: 1522, close: 1540, volume: 100 }];
    await bot.manageOpenPositions("ETHUSD");

    st = stateMgr.loadState(stateFile, 1000);
    ethSt = stateMgr.getSymbolState(st, "ETHUSD");
    assert.equal(ethSt.currentSL, 1520, "SL must move to +1R at 1:2");
    assert.equal(ethSt.takeProfitLevel, 2);
    assert.deepEqual(cancelledIds, ["sl_orig", "sl_1"]);
    assert.equal(placedStops[1].stopPrice, 1520);

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("backtest runSimulation applies fees, slippage, and worst-case SL before TP on ambiguous bars", () => {
    const nowSec = 1700100000;
    const allCandles = buildBullishCrossCandles(nowSec);
    const cfg = { ...config, RSI_OVERBOUGHT: 99, SLOPE_THRESHOLD: 0.1 };
    const { aligned: preAligned } = strategy.computeIndicatorSeries(allCandles, cfg);
    let signalIdx = -1;
    for (let i = 210; i < preAligned.length; i++) {
        const r = strategy.evaluateSignalAtIndex(preAligned, i, cfg);
        if (r && r.signal === "buy") {
            signalIdx = i;
            break;
        }
    }
    assert.ok(signalIdx > 0, "Expected signal index");

    // Slice right at entry candle, then append one ambiguous extreme bar hitting both SL and TP
    const candles = allCandles.slice(0, signalIdx + 1);
    const last = candles[candles.length - 1];
    candles.push({
        time: last.time + 300,
        open: last.close,
        high: last.close + 500,
        low: last.close - 500,
        close: last.close,
        volume: 1000
    });

    const { aligned } = strategy.computeIndicatorSeries(candles, cfg);
    const res = backtest.runSimulation(aligned, signalIdx, 0.01, { type: "fixed", ratio: 3.0 }, {
        feePct: 0.05,
        slippagePct: 0.05,
        initialBalance: 1000,
        config: cfg
    });

    assert.equal(res.trades.length, 1, "Expected 1 trade entered at signalIdx and closed on extreme bar");
    assert.ok(res.totalFeesPaid > 0, "Expected non-zero fees");
    assert.equal(res.trades[0].exitReason, "Stop Loss", "Ambiguous bar hitting both SL and TP must resolve as Stop Loss first");
});

test("ALLOW_MANUAL_POSITIONS pauses only the manual symbol, keeps other symbols trading, and auto-resumes on close", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-manual-"));
    const stateFile = path.join(tmpDir, "state.json");
    const historyFile = path.join(tmpDir, "history.json");

    let nowSec = 1700100000;
    const candles5m = buildBullishCrossCandles(nowSec);
    const cfg = {
        ...config,
        SYMBOLS: ["ETHUSD", "XAUTUSD"],
        ENV: "testnet",
        DRY_RUN: false,
        ALLOW_MANUAL_POSITIONS: true,
        TIMEFRAME: "5m",
        RSI_OVERBOUGHT: 99,
        SLOPE_THRESHOLD: 0.1,
        CANDLE_LIMIT: 260,
        API_KEY: "k",
        API_SECRET: "s"
    };

    const { aligned } = strategy.computeIndicatorSeries(candles5m, cfg);
    let signalIdx = -1;
    for (let i = 210; i < aligned.length; i++) {
        const r = strategy.evaluateSignalAtIndex(aligned, i, cfg);
        if (r && r.signal === "buy") {
            signalIdx = i;
            break;
        }
    }
    assert.ok(signalIdx > 0);
    const sliced5m = candles5m.slice(0, signalIdx + 1);
    nowSec = sliced5m[sliced5m.length - 1].time + 305;

    let xautExchangePos = [{ product_id: 181689, size: -90 }];
    let ethExchangePos = [];
    const entryOrders = [];

    const mockApi = {
        getProduct: async sym => ({
            id: sym === "XAUTUSD" ? 181689 : 1699,
            symbol: sym,
            contractValue: sym === "XAUTUSD" ? 0.001 : 0.01,
            tickSize: sym === "XAUTUSD" ? 0.01 : 0.05
        }),
        getPositions: async productId => (productId === 181689 ? xautExchangePos : ethExchangePos),
        getWalletSummary: async () => ({ availableBalance: 100, totalBalance: 100 }),
        getWalletBalance: async () => 100,
        getProductLeverage: async () => 10,
        getCandles: async (sym, res) => (res === "1m" ? [] : sliced5m),
        placeOrder: async (productId, side, size) => {
            entryOrders.push({ productId, side, size });
            const fillPrice = sliced5m[sliced5m.length - 1].close;
            if (productId === 1699) ethExchangePos = [{ product_id: 1699, size: side === "buy" ? size : -size }];
            return { id: `ord_${productId}_${entryOrders.length}`, state: "closed", averageFillPrice: fillPrice, unfilledSize: 0 };
        },
        placeStopOrder: async (productId, side, size) => ({ id: `sl_${productId}_${side}_${size}` }),
        getOrder: async id => ({ id, state: "closed", average_fill_price: String(sliced5m[sliced5m.length - 1].close), unfilled_size: 0 }),
        cancelOrder: async () => ({})
    };

    const bot = createBot({
        config: cfg,
        api: mockApi,
        stateFile,
        historyFile,
        baseDir: tmpDir,
        nowFn: () => nowSec * 1000,
        notifier: { sendAlert: () => {} }
    });
    stateMgr.updateState({ haltedReason: "unexpected_exchange_position" }, stateFile, 1000);
    await bot.init();

    // Tick 1: XAUTUSD has manual short (-90); XAUTUSD should pause without halting, ETHUSD should enter
    await bot.runTick();
    let st = stateMgr.loadState(stateFile, 1000);
    assert.equal(st.haltedReason, null, "Manual position must NOT halt bot when ALLOW_MANUAL_POSITIONS=true");
    assert.equal(st.positions.XAUTUSD.isActive, false);
    assert.equal(st.positions.XAUTUSD.manualOverride, true);
    assert.equal(st.positions.XAUTUSD.manualSide, "sell");
    assert.equal(st.positions.XAUTUSD.manualSize, 90);
    assert.equal(st.positions.ETHUSD.isActive, true, "ETHUSD must still trade while XAUTUSD is manual");
    assert.equal(entryOrders.length, 1);
    assert.equal(entryOrders[0].productId, 1699);
    assert.equal(stateMgr.countActivePositions(st), 2, "countActivePositions must count both active bot + manual position");

    // Tick 2: User closes manual XAUTUSD position on exchange -> auto-resumes XAUTUSD
    xautExchangePos = [];
    await bot.runTick();
    st = stateMgr.loadState(stateFile, 1000);
    assert.equal(st.positions.XAUTUSD.manualOverride, false);
    assert.equal(st.positions.XAUTUSD.manualSide, null);
    assert.equal(st.positions.XAUTUSD.manualSize, 0);

    // Manual modification of active ETHUSD position hands ETHUSD over without halting
    const prevEthSize = st.positions.ETHUSD.size;
    ethExchangePos = [{ product_id: 1699, size: prevEthSize + 5 }];
    const afterEthMod = await bot.reconcileExchangePosition("ETHUSD");
    assert.equal(afterEthMod.state.haltedReason, null);
    assert.equal(afterEthMod.symState.isActive, false);
    assert.equal(afterEthMod.symState.manualOverride, true);
    assert.equal(afterEthMod.symState.manualSize, prevEthSize + 5);

    const hist = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    assert.ok(hist.some(e => e.type === "manual_position_detected" && e.symbol === "XAUTUSD"));
    assert.ok(hist.some(e => e.type === "manual_position_cleared" && e.symbol === "XAUTUSD"));
    assert.ok(hist.some(e => e.type === "manual_override_on_mismatch" && e.symbol === "ETHUSD"));

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("BOT_MODE signals_only emits SIGNAL alerts without placing orders and switches cleanly to auto_trade", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-modes-"));
    const stateFile = path.join(tmpDir, "state.json");
    const historyFile = path.join(tmpDir, "history.json");

    let nowSec = 1700100000;
    const candles5m = buildBullishCrossCandles(nowSec);
    const cfg = {
        ...config,
        SYMBOLS: ["ETHUSD"],
        ENV: "testnet",
        DRY_RUN: false,
        BOT_MODE: "signals_only",
        TIMEFRAME: "5m",
        RSI_OVERBOUGHT: 99,
        SLOPE_THRESHOLD: 0.1,
        CANDLE_LIMIT: 260,
        API_KEY: "k",
        API_SECRET: "s"
    };

    const { aligned } = strategy.computeIndicatorSeries(candles5m, cfg);
    let signalIdx = -1;
    for (let i = 210; i < aligned.length; i++) {
        const r = strategy.evaluateSignalAtIndex(aligned, i, cfg);
        if (r && r.signal === "buy") {
            signalIdx = i;
            break;
        }
    }
    assert.ok(signalIdx > 0);
    const sliced5m = candles5m.slice(0, signalIdx + 1);
    nowSec = sliced5m[sliced5m.length - 1].time + 305;

    const alerts = [];
    const entryOrders = [];
    const mockApi = {
        getProduct: async () => ({ id: 1699, symbol: "ETHUSD", contractValue: 0.01, tickSize: 0.05 }),
        getPositions: async () => [],
        getWalletSummary: async () => ({ availableBalance: 100, totalBalance: 100 }),
        getProductLeverage: async () => 10,
        getCandles: async (sym, res) => (res === "1m" ? [] : sliced5m),
        placeOrder: async (productId, side, size) => {
            entryOrders.push({ productId, side, size });
            return { id: `ord_${entryOrders.length}`, state: "closed", averageFillPrice: sliced5m[sliced5m.length - 1].close, unfilledSize: 0 };
        },
        placeStopOrder: async () => ({ id: "sl_1" }),
        getOrder: async id => ({ id, state: "closed", average_fill_price: String(sliced5m[sliced5m.length - 1].close), unfilled_size: 0 })
    };

    const bot = createBot({
        config: cfg,
        api: mockApi,
        stateFile,
        historyFile,
        baseDir: tmpDir,
        nowFn: () => nowSec * 1000,
        notifier: { sendAlert: msg => alerts.push(msg) }
    });
    await bot.init();

    // 1. In signals_only: emits rich SIGNAL alert, places 0 orders
    await bot.runTick();
    assert.equal(entryOrders.length, 0, "signals_only must not place exchange orders");
    assert.equal(bot.getStatus().mode, "signals_only");
    assert.ok(alerts.some(a => a.includes("SIGNAL [ETHUSD 5m] BUY") && a.includes("SL:") && a.includes("1:1 CTC:") && a.includes("1:2:")));

    // 2. Switch to auto_trade and simulate next closed signal bar -> sends SIGNAL + executes order
    const updatedStatus = bot.setMode("auto_trade");
    assert.equal(updatedStatus.mode, "auto_trade");
    // Reset lastProcessedCandleTime only to re-trigger on same synthetic signal bar
    stateMgr.updateSymbolState("ETHUSD", { lastProcessedCandleTime: 0 }, stateFile, 1000);
    await bot.runTick();
    assert.equal(entryOrders.length, 1, "auto_trade must execute order after mode switch");
    assert.ok(alerts.some(a => a.includes("[ETHUSD] Opened BUY")));

    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("controlServer exposes GET /health, GET /status, POST /mode with auth and validation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-ctrl-"));
    const stateFile = path.join(tmpDir, "state.json");
    const historyFile = path.join(tmpDir, "history.json");

    const bot = createBot({
        config: { ...config, DRY_RUN: true, BOT_MODE: "auto_trade", SYMBOLS: ["ETHUSD", "XAUTUSD"] },
        stateFile,
        historyFile,
        baseDir: tmpDir,
        notifier: { sendAlert: () => {} }
    });

    const ctrl = createControlServer({ bot, host: "127.0.0.1", port: 0, token: "secret123" });
    const { port } = await ctrl.start();
    const base = `http://127.0.0.1:${port}`;

    try {
        const unauth = await fetch(`${base}/status`);
        assert.equal(unauth.status, 401);

        const health = await fetch(`${base}/health`, { headers: { "x-api-token": "secret123" } });
        assert.equal(health.status, 200);
        const healthBody = await health.json();
        assert.equal(healthBody.mode, "auto_trade");

        const badMode = await fetch(`${base}/mode`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: "Bearer secret123" },
            body: JSON.stringify({ mode: "unknown" })
        });
        assert.equal(badMode.status, 400);

        const switchRes = await fetch(`${base}/mode`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: "Bearer secret123" },
            body: JSON.stringify({ mode: "signals_only" })
        });
        assert.equal(switchRes.status, 200);
        const switchBody = await switchRes.json();
        assert.equal(switchBody.ok, true);
        assert.equal(switchBody.mode, "signals_only");
        assert.equal(bot.getStatus().mode, "signals_only");
    } finally {
        await ctrl.stop();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
