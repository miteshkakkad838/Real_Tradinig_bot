const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../config");

test("validateConfig passes in DRY_RUN=true without API keys", () => {
    const cfg = {
        ...config,
        ENV: "testnet",
        DRY_RUN: true,
        API_KEY: undefined,
        API_SECRET: undefined
    };
    assert.equal(config.validateConfig(cfg), true);
});

test("validateConfig fails closed when DRY_RUN=false and credentials are missing", () => {
    const cfg = {
        ...config,
        ENV: "testnet",
        DRY_RUN: false,
        API_KEY: "",
        API_SECRET: "",
        HAS_LEGACY_GENERIC_KEYS: true
    };
    assert.throws(
        () => config.validateConfig(cfg),
        /Missing DELTA_TESTNET_API_KEY.*migrate/
    );
});

test("validateConfig blocks mainnet DRY_RUN=false unless ALLOW_LIVE_TRADING=true", () => {
    const cfg = {
        ...config,
        ENV: "mainnet",
        DRY_RUN: false,
        ALLOW_LIVE_TRADING: false,
        API_KEY: "dummy_key",
        API_SECRET: "dummy_secret"
    };
    assert.throws(
        () => config.validateConfig(cfg),
        /ALLOW_LIVE_TRADING=true/
    );
});

test("validateConfig enforces risk bounds per environment", () => {
    assert.throws(
        () => config.validateConfig({ ...config, DRY_RUN: true, ENV: "mainnet", SYMBOL_CONFIGS: {}, RISK_PER_TRADE_PCT: 25 }),
        /RISK_PER_TRADE_PCT/
    );
    assert.throws(
        () => config.validateConfig({ ...config, DRY_RUN: true, ENV: "testnet", SYMBOL_CONFIGS: {}, RISK_PER_TRADE_PCT: 45 }),
        /RISK_PER_TRADE_PCT/
    );
    assert.throws(
        () => config.validateConfig({ ...config, DRY_RUN: true, SYMBOL_CONFIGS: {}, MAX_MARGIN_PCT: 150 }),
        /MAX_MARGIN_PCT/
    );
    assert.equal(config.validateConfig({ ...config, DRY_RUN: true, BOT_MODE: "signals_only" }), true);
    assert.equal(config.validateConfig({ ...config, DRY_RUN: true, BOT_MODE: "auto_trade" }), true);
    assert.throws(
        () => config.validateConfig({ ...config, DRY_RUN: true, BOT_MODE: "invalid_mode" }),
        /BOT_MODE/
    );
});
