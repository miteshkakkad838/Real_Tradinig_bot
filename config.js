const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });

const SUPPORTED_RESOLUTIONS = {
    "1m": 60,
    "3m": 180,
    "5m": 300,
    "15m": 900,
    "30m": 1800,
    "1h": 3600,
    "2h": 7200,
    "4h": 14400,
    "6h": 21600,
    "12h": 43200,
    "1d": 86400
};

const ENV = (process.env.ENV || "testnet").trim().toLowerCase();
const DRY_RUN = String(process.env.DRY_RUN || "").trim().toLowerCase() !== "false";
const ALLOW_LIVE_TRADING = String(process.env.ALLOW_LIVE_TRADING || "").trim().toLowerCase() === "true";

const API_KEY = (ENV === "mainnet"
    ? process.env.DELTA_MAINNET_API_KEY
    : process.env.DELTA_TESTNET_API_KEY || "").trim() || undefined;

const API_SECRET = (ENV === "mainnet"
    ? process.env.DELTA_MAINNET_API_SECRET
    : process.env.DELTA_TESTNET_API_SECRET || "").trim() || undefined;

const DEFAULT_SYMBOLS = ["ETHUSD", "BTCUSD", "XAUTUSD"];
const PARSED_SYMBOLS = process.env.SYMBOLS
    ? process.env.SYMBOLS.split(",").map(s => s.trim().toUpperCase()).filter(Boolean)
    : (process.env.SYMBOL ? [process.env.SYMBOL.trim().toUpperCase()] : DEFAULT_SYMBOLS);

const config = {
    // Environment & Safety Interlocks
    ENV,
    DRY_RUN,
    BOT_MODE: String(process.env.BOT_MODE || "auto_trade").trim().toLowerCase(),
    ALLOW_LIVE_TRADING,
    ALLOW_MANUAL_POSITIONS: String(process.env.ALLOW_MANUAL_POSITIONS || "true").trim().toLowerCase() !== "false",
    KILL_SWITCH: String(process.env.KILL_SWITCH || "").trim().toLowerCase() === "true",
    KILL_SWITCH_FILE: "KILL_SWITCH",

    // Separated Environment API Keys
    API_KEY,
    API_SECRET,
    HAS_LEGACY_GENERIC_KEYS: Boolean(process.env.DELTA_API_KEY || process.env.DELTA_API_SECRET),

    // Trading Parameters (multi-symbol watchlist; PRODUCT_ID resolved per symbol from exchange)
    SYMBOLS: PARSED_SYMBOLS,
    SYMBOL: PARSED_SYMBOLS[0] || "ETHUSD",
    PRODUCT_ID: Number(process.env.PRODUCT_ID || 1699),
    MAX_OPEN_POSITIONS: 2,

    // Per-Symbol Risk & Sizing Overrides
    SYMBOL_CONFIGS: {
        ETHUSD: {
            MAX_MARGIN_PCT: 40,
            RISK_PER_TRADE_PCT: 2
        },
        BTCUSD: {
            MAX_MARGIN_PCT: 40,
            RISK_PER_TRADE_PCT: 2
        },
        XAUTUSD: {
            MAX_MARGIN_PCT: 40,
            RISK_PER_TRADE_PCT: 2,
            MAX_ORDER_SIZE: 100
        }
    },

    // Strategy Parameters
    TIMEFRAME: (process.env.TIMEFRAME || "15m").trim(),
    SUPPORTED_RESOLUTIONS,
    CANDLE_LIMIT: 650, // >= 3x EMA_MACRO_PERIOD for proper 200 EMA warmup
    MAX_CANDLE_AGE_MULTIPLIER: 2.5,
    EMA_SHORT_PERIOD: 9,
    EMA_LONG_PERIOD: 21,
    USE_MACRO_FILTER: false, // Set to true to ONLY trade with the 200 EMA trend
    EMA_MACRO_PERIOD: 200,
    USE_VOLUME_FILTER: true, // Set to false to disable volume check
    VOLUME_MIN_RATIO: 0.8, // Required volume multiple of VOLUME_SMA_PERIOD
    VOLUME_SMA_PERIOD: 20,
    USE_PULLBACK_ENTRIES: true,
    PULLBACK_ATR_TOLERANCE: 0.25, // Allow pullback highs/lows within 0.25 * ATR of EMA9/EMA21
    PULLBACK_ALLOW_COUNTER_COLOR: true, // Allow small green pullback bars in downtrends (and red in uptrends)
    PULLBACK_BREAK_MODE: "body", // 'body' (break pullback open/close with trend candle) or 'wick' (break prev high/low)
    USE_SLOPE_FILTER: true, // Set to false to disable EMA slope check
    SLOPE_LOOKBACK: 5,
    SLOPE_THRESHOLD: 0.15,

    // Risk & Momentum Parameters
    ATR_PERIOD: 14,
    ATR_MULTIPLIER: 2.5,
    USE_RSI_FILTER: true, // Set to false to disable RSI overbought/oversold check
    RSI_PERIOD: 14,
    RSI_OVERBOUGHT: 70,
    RSI_OVERSOLD: 30,

    // Exit Strategy Parameters
    EXIT_MODE: "trailing", // 'fixed' or 'trailing'
    FIXED_RR_RATIO: 3.0,
    TRAILING_START_R: 1, // 1 = move SL to CTC (breakeven) at 1:1, then +1R at 1:2, +2R at 1:3...
    ENABLE_EXCHANGE_SL: true, // Place reduce-only stop order on Delta when not in DRY_RUN

    // Default Risk & Sizing Parameters
    SIZING_MODE: "risk", // 'risk' (bounded by SL distance & MAX_MARGIN_PCT) or 'fixed'
    MARGIN_SIZING_MODE: "margin", // 'margin' (caps actual margin used up to MAX_EFFECTIVE_LEVERAGE) or 'notional' (1x)
    MAX_EFFECTIVE_LEVERAGE: 3, // Hard cap on effective notional multiplier per trade (3 = max 3x balance notional)
    DEFAULT_DRY_RUN_LEVERAGE: 10,
    FIXED_SIZE: 2,
    RISK_PER_TRADE_PCT: 2, // Max equity % risked per SL hit
    MAX_MARGIN_PCT: 40, // Default max wallet % allocated as margin per symbol
    MAX_ORDER_SIZE: 50,
    MAX_NOTIONAL_USD: 10000,
    MAX_LEVERAGE: 25, // Fail closed if exchange product leverage exceeds 25x
    MAX_SL_TO_MARGIN_RATIO: 0.5, // Stop distance % must be <= 50% of (100 / leverage)%
    DAILY_LOSS_LIMIT_PCT: 5,
    MAX_DRAWDOWN_PCT: 15,
    DRY_RUN_INITIAL_BALANCE: 1000,

    // Execution & Networking
    POLL_INTERVAL_MS: 30000,
    HTTP_TIMEOUT_MS: 10000,
    GET_MAX_RETRIES: 2,

    // Notifications (Telegram)
    ENABLE_TELEGRAM: String(process.env.ENABLE_TELEGRAM || "true").trim().toLowerCase() !== "false",
    TELEGRAM_BOT_TOKEN: (process.env.TELEGRAM_BOT_TOKEN || "").trim() || undefined,
    TELEGRAM_CHAT_ID: (process.env.TELEGRAM_CHAT_ID || "").trim() || undefined,
    TELEGRAM_TIMEOUT_MS: Number(process.env.TELEGRAM_TIMEOUT_MS || 5000),

    // App Control HTTP API
    ENABLE_CONTROL_API: String(process.env.ENABLE_CONTROL_API || "true").trim().toLowerCase() !== "false",
    CONTROL_API_HOST: (process.env.CONTROL_API_HOST || "127.0.0.1").trim(),
    CONTROL_API_PORT: Number(process.env.CONTROL_API_PORT || 3030),
    CONTROL_API_TOKEN: (process.env.CONTROL_API_TOKEN || "").trim() || undefined
};

function getSymbolConfig(symbol, cfg = config) {
    const overrides = (cfg.SYMBOL_CONFIGS && cfg.SYMBOL_CONFIGS[symbol]) || {};
    return {
        ...cfg,
        ...overrides,
        SYMBOL: symbol
    };
}

function validateConfig(cfg = config) {
    const errors = [];

    if (cfg.ENV !== "testnet" && cfg.ENV !== "mainnet") {
        errors.push(`Invalid ENV "${cfg.ENV}". Must be "testnet" or "mainnet".`);
    }

    if (cfg.BOT_MODE !== undefined && cfg.BOT_MODE !== "auto_trade" && cfg.BOT_MODE !== "signals_only") {
        errors.push(`Invalid BOT_MODE "${cfg.BOT_MODE}". Must be "auto_trade" or "signals_only".`);
    }

    if (!cfg.SUPPORTED_RESOLUTIONS[cfg.TIMEFRAME]) {
        errors.push(`Unsupported TIMEFRAME "${cfg.TIMEFRAME}".`);
    }

    const symbols = Array.isArray(cfg.SYMBOLS) && cfg.SYMBOLS.length > 0 ? cfg.SYMBOLS : (cfg.SYMBOL ? [cfg.SYMBOL] : []);
    if (symbols.length === 0 || symbols.some(s => !s || typeof s !== "string")) {
        errors.push("SYMBOLS must contain at least one valid symbol string.");
    }

    if (!Number.isInteger(cfg.PRODUCT_ID) || cfg.PRODUCT_ID <= 0) {
        errors.push(`Invalid PRODUCT_ID "${cfg.PRODUCT_ID}".`);
    }

    if (!Number.isInteger(cfg.MAX_OPEN_POSITIONS) || cfg.MAX_OPEN_POSITIONS < 1) {
        errors.push("MAX_OPEN_POSITIONS must be an integer >= 1.");
    }

    if (cfg.EXIT_MODE !== "fixed" && cfg.EXIT_MODE !== "trailing") {
        errors.push(`Invalid EXIT_MODE "${cfg.EXIT_MODE}". Must be "fixed" or "trailing".`);
    }

    if (cfg.SIZING_MODE !== "risk" && cfg.SIZING_MODE !== "fixed") {
        errors.push(`Invalid SIZING_MODE "${cfg.SIZING_MODE}". Must be "risk" or "fixed".`);
    }

    const maxRiskCap = cfg.ENV === "mainnet" ? 10 : 40;
    for (const sym of symbols) {
        const sc = getSymbolConfig(sym, cfg);
        if (!Number.isFinite(sc.RISK_PER_TRADE_PCT) || sc.RISK_PER_TRADE_PCT <= 0 || sc.RISK_PER_TRADE_PCT > maxRiskCap) {
            errors.push(`[${sym}] RISK_PER_TRADE_PCT must be > 0 and <= ${maxRiskCap} for ${cfg.ENV}.`);
        }
        if (!Number.isFinite(sc.MAX_MARGIN_PCT) || sc.MAX_MARGIN_PCT <= 0 || sc.MAX_MARGIN_PCT > 100) {
            errors.push(`[${sym}] MAX_MARGIN_PCT must be > 0 and <= 100.`);
        }
    }

    if (!Number.isFinite(cfg.DAILY_LOSS_LIMIT_PCT) || cfg.DAILY_LOSS_LIMIT_PCT <= 0 || cfg.DAILY_LOSS_LIMIT_PCT > 50) {
        errors.push("DAILY_LOSS_LIMIT_PCT must be > 0 and <= 50.");
    }

    if (!Number.isFinite(cfg.MAX_DRAWDOWN_PCT) || cfg.MAX_DRAWDOWN_PCT <= 0 || cfg.MAX_DRAWDOWN_PCT > 80) {
        errors.push("MAX_DRAWDOWN_PCT must be > 0 and <= 80.");
    }

    if (!cfg.DRY_RUN) {
        if (!cfg.API_KEY || !cfg.API_SECRET) {
            const prefix = cfg.ENV === "mainnet" ? "DELTA_MAINNET" : "DELTA_TESTNET";
            const legacyHint = cfg.HAS_LEGACY_GENERIC_KEYS
                ? " Found legacy DELTA_API_KEY/DELTA_API_SECRET; please migrate them to environment-specific variables."
                : "";
            errors.push(`Missing ${prefix}_API_KEY or ${prefix}_API_SECRET for DRY_RUN=false.${legacyHint}`);
        }

        if (cfg.ENV === "mainnet" && !cfg.ALLOW_LIVE_TRADING) {
            errors.push("Mainnet live execution blocked: set ALLOW_LIVE_TRADING=true explicitly to enable mainnet orders.");
        }
    }

    if (errors.length > 0) {
        throw new Error(`Configuration validation failed:\n- ${errors.join("\n- ")}`);
    }

    return true;
}

module.exports = {
    ...config,
    getSymbolConfig,
    validateConfig
};
