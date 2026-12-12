const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const config = require("../config");
const risk = require("../risk");
const stateMgr = require("../state");

test("evaluateTradeRisk caps size by RISK_PER_TRADE_PCT and 40% MAX_MARGIN_PCT without 1-contract fallback", () => {
    const cfg = {
        ...config,
        SIZING_MODE: "risk",
        RISK_PER_TRADE_PCT: 2,
        MAX_MARGIN_PCT: 40,
        MAX_ORDER_SIZE: 50,
        MAX_NOTIONAL_USD: 10000,
        SYMBOL: "ETHUSD"
    };

    // Balance $1000, entry $2000, contractValue 0.01 ($20 notional/contract).
    // 40% margin cap = $400 -> max 20 contracts.
    // SL distance $10 -> risk/contract = $0.10. 2% risk = $20 -> 200 contracts, capped to 20 by 40% margin cap.
    const res = risk.evaluateTradeRisk({
        side: "buy",
        entryPrice: 2000,
        slPrice: 1990,
        balance: 1000,
        state: stateMgr.getDefaultState(1000),
        contractValue: 0.01,
        tickSize: 0.05,
        cfg
    });
    assert.equal(res.allowed, true);
    assert.equal(res.size, 20);
    assert.ok(res.marginPctUsed <= 40);

    // Zero or insufficient balance must fail closed (never fall back to size = 1)
    const zeroBal = risk.evaluateTradeRisk({
        side: "buy",
        entryPrice: 2000,
        slPrice: 1990,
        balance: 0,
        state: stateMgr.getDefaultState(0),
        contractValue: 0.01,
        cfg
    });
    assert.equal(zeroBal.allowed, false);
    assert.equal(zeroBal.reason, "insufficient_or_invalid_balance");

    const tinyBal = risk.evaluateTradeRisk({
        side: "buy",
        entryPrice: 2000,
        slPrice: 1990,
        balance: 10,
        state: stateMgr.getDefaultState(10),
        contractValue: 0.01,
        cfg
    });
    assert.equal(tinyBal.allowed, false);
    assert.equal(tinyBal.reason, "calculated_size_below_minimum");
});

test("evaluateTradeRisk blocks stale market data, inverted SL, kill switch, and drawdown", () => {
    const nowSec = 1700005000;
    const stale = risk.evaluateTradeRisk({
        side: "buy",
        entryPrice: 2000,
        slPrice: 1980,
        balance: 1000,
        state: stateMgr.getDefaultState(1000),
        contractValue: 0.01,
        candleTime: nowSec - 2000,
        nowSec,
        cfg: { ...config, TIMEFRAME: "5m", MAX_CANDLE_AGE_MULTIPLIER: 2.5 }
    });
    assert.equal(stale.allowed, false);
    assert.equal(stale.reason, "stale_market_data");

    const badSl = risk.evaluateTradeRisk({
        side: "buy",
        entryPrice: 2000,
        slPrice: 2010,
        balance: 1000,
        state: stateMgr.getDefaultState(1000),
        contractValue: 0.01
    });
    assert.equal(badSl.allowed, false);
    assert.equal(badSl.reason, "invalid_buy_sl_above_entry");

    const kill = risk.evaluateTradeRisk({
        side: "buy",
        entryPrice: 2000,
        slPrice: 1980,
        balance: 1000,
        state: stateMgr.getDefaultState(1000),
        contractValue: 0.01,
        cfg: { ...config, KILL_SWITCH: true }
    });
    assert.equal(kill.allowed, false);
    assert.equal(kill.reason, "kill_switch_active");

    const ddBreach = risk.evaluateTradeRisk({
        side: "buy",
        entryPrice: 2000,
        slPrice: 1980,
        balance: 800,
        state: { ...stateMgr.getDefaultState(1000), peakEquity: 1000 },
        contractValue: 0.01,
        cfg: { ...config, MAX_DRAWDOWN_PCT: 15 }
    });
    assert.equal(ddBreach.allowed, false);
    assert.equal(ddBreach.reason, "max_drawdown_reached");
});

test("state atomic writes and lockfile prevent duplicate instances", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-state-test-"));
    const stateFile = path.join(tmpDir, "state.json");
    const lockFile = path.join(tmpDir, ".bot.lock");

    stateMgr.updateState({ isActive: true, side: "buy", size: 5 }, stateFile, 1000);
    const loaded = stateMgr.loadState(stateFile, 1000);
    assert.equal(loaded.isActive, true);
    assert.equal(loaded.size, 5);

    stateMgr.acquireLock(lockFile);
    assert.ok(fs.existsSync(lockFile));

    // Simulate another live PID holding lock
    stateMgr.atomicWriteJson(lockFile, { pid: process.ppid || 1, startedAt: new Date().toISOString() });
    if (process.ppid && process.ppid !== process.pid) {
        assert.throws(() => stateMgr.acquireLock(lockFile), /already running/);
    }
    fs.unlinkSync(lockFile);
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("XAUTUSD enforces 40% margin cap, 2% risk, and MAX_OPEN_POSITIONS", () => {
    const goldCfg = config.getSymbolConfig("XAUTUSD", config);
    // Balance $100, XAUTUSD @ $3624 ($3.624/contract), SL $3609 ($15 dist -> $0.015 risk/contract).
    // With 10x leverage & 3x MAX_EFFECTIVE_LEVERAGE: max notional = $300 -> 82 contracts ($29.72 margin).
    // 2% risk ($2.00) / $0.015 = 133 contracts -> capped to 82 by 3x effective leverage ($29.72 margin <= 40%).
    const res = risk.evaluateTradeRisk({
        side: "buy",
        entryPrice: 3624,
        slPrice: 3609,
        balance: 100,
        state: stateMgr.getDefaultState(100),
        contractValue: 0.001,
        tickSize: 0.01,
        activePositionCount: 1,
        leverage: 10,
        cfg: goldCfg
    });
    assert.equal(res.allowed, true);
    assert.equal(res.size, 82);
    assert.ok(res.marginPctUsed <= 40);
    assert.ok(res.maxLossUsd <= 2.01);

    const blocked = risk.evaluateTradeRisk({
        side: "buy",
        entryPrice: 3624,
        slPrice: 3609,
        balance: 100,
        state: stateMgr.getDefaultState(100),
        contractValue: 0.001,
        tickSize: 0.01,
        activePositionCount: 2,
        leverage: 10,
        cfg: goldCfg
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, "max_open_positions_reached");
});

test("evaluateTradeRisk blocks excessive leverage and stop-losses too close to liquidation", () => {
    const goldCfg = config.getSymbolConfig("XAUTUSD", config);

    const tooHighLev = risk.evaluateTradeRisk({
        side: "sell",
        entryPrice: 3635,
        slPrice: 3655,
        balance: 100,
        state: stateMgr.getDefaultState(100),
        contractValue: 0.001,
        leverage: 100,
        cfg: goldCfg
    });
    assert.equal(tooHighLev.allowed, false);
    assert.equal(tooHighLev.reason, "leverage_exceeds_max");

    // Even if MAX_LEVERAGE is raised, a 1.5% SL at 50x (isolated margin = 2%, maxSafe = 1%) must be blocked
    const slTooClose = risk.evaluateTradeRisk({
        side: "sell",
        entryPrice: 3600,
        slPrice: 3654, // 1.5% away
        balance: 100,
        state: stateMgr.getDefaultState(100),
        contractValue: 0.001,
        leverage: 50,
        cfg: { ...goldCfg, MAX_LEVERAGE: 100 }
    });
    assert.equal(slTooClose.allowed, false);
    assert.equal(slTooClose.reason, "sl_too_close_to_liquidation");

    // At 10x leverage (maxSafe = 5%), 0.55% SL passes cleanly
    const safeLev = risk.evaluateTradeRisk({
        side: "sell",
        entryPrice: 3635,
        slPrice: 3655,
        balance: 100,
        state: stateMgr.getDefaultState(100),
        contractValue: 0.001,
        leverage: 10,
        cfg: goldCfg
    });
    assert.equal(safeLev.allowed, true);
});
