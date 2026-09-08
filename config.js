require("dotenv").config();

module.exports = {
    // Environment
    ENV: process.env.ENV || "testnet", // 'mainnet' or 'testnet'
    
    // API Keys
    API_KEY: process.env.DELTA_API_KEY,
    API_SECRET: process.env.DELTA_API_SECRET,

    // ── Which strategies run-all.js should start ──
    ENABLE_EMA_CROSS: true, // the EMA/SMA strategy configured below

    // Trading Parameters
    SYMBOL: "ETHUSD",
    PRODUCT_ID: 1699, // 1699 is usually ETHUSD testnet perp
    
    // Strategy Parameters
    TIMEFRAME: "5m", // '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d'
    EMA_SHORT_PERIOD: 9,
    EMA_LONG_PERIOD: 21,
    USE_MACRO_FILTER: false, // Set to true to ONLY trade with the 200 EMA trend
    EMA_MACRO_PERIOD: 200, 
    VOLUME_SMA_PERIOD: 20,
    USE_PULLBACK_ENTRIES: true, // Enable taking trades on EMA pullbacks/rejections
    
    // Risk & Momentum Parameters
    ATR_PERIOD: 14,
    ATR_MULTIPLIER: 2.5, // Stop loss distance
    RSI_PERIOD: 14,
    RSI_OVERBOUGHT: 70, // Don't buy above this
    RSI_OVERSOLD: 30, // Don't sell below this
    
    // Exit Strategy Parameters
    EXIT_MODE: "fixed", // 'trailing' or 'fixed'
    FIXED_RR_RATIO: 3.0, // Used if EXIT_MODE is 'fixed' (e.g. 3.0 = 1:3 RR)

    // Sizing Parameters
    SIZING_MODE: "dynamic", // 'fixed' or 'dynamic'
    FIXED_SIZE: 2, // Number of contracts to buy/sell
    DYNAMIC_PCT: 500, // Percentage of wallet balance to use (if dynamic) // if you use 500, it will use 5% of your wallet balance for each trade in 10x leverage
    

    // ═══════════════════════════════════════════════════════════════════════
    //  STRATEGY: RIPTIDE — Inversion Fair Value Gap (IFVG)
    //  Entirely separate from the EMA settings above. Nothing here affects
    //  the EMA strategy, and the EMA settings above do not affect Riptide.
    // ═══════════════════════════════════════════════════════════════════════
    RIPTIDE: {
        ENABLED: false, // flip to true, or run it directly with: npm run start:riptide

        // Market
        SYMBOL: "ETHUSD",
        PRODUCT_ID: 1699,
        TIMEFRAME: "15m",
        CONTRACT_MULTIPLIER: null, // null = auto (BTCUSD 0.001, else 0.01)

        // Indicator inputs — these mirror the TradingView inputs exactly
        ATR_PERIOD: 200,           // ta.atr(200) used by the gap-size filter
        ATR_MULTIPLIER: 0.25,      // "ATR Multiplier" — higher = fewer, bigger gaps
        SIGNAL_PREFERENCE: "Close", // "Close" or "Wick" — matches the dropdown
        FVG_BUFFER: 100,           // how many gaps to keep in memory (Pine `buffer`)

        // Risk
        SL_MODE: "box",            // "box" = stop beyond the inverted gap | "atr"
        SL_BOX_PADDING_PCT: 10,    // extra room beyond the gap, % of gap height
        SL_ATR_PERIOD: 14,         // used when SL_MODE is "atr", or as fallback
        SL_ATR_MULTIPLIER: 2.5,

        // Exits — Risk : Reward
        //   FIXED_RR_RATIO is the reward multiple of the risk taken.
        //     1.0 = 1:1  (target = stop distance)      more wins, tiny edge
        //     2.0 = 1:2  (target = 2x stop distance)   fewer wins, bigger ones
        //     3.0 = 1:3
        //   ⚠️ Backtested on ETHUSD 15m WITH 0.05% fees, only 1:3 with the
        //   ATR stop stayed profitable. 1:1 was the worst — it trades most
        //   often, so fees hurt it hardest. See README before changing.
        EXIT_MODE: "fixed",        // "fixed" or "trailing"
        FIXED_RR_RATIO: 2.0,       // 1.0 = 1:1 | 2.0 = 1:2 | 3.0 = 1:3

        // Sizing
        SIZING_MODE: "fixed",      // "fixed" or "dynamic"
        FIXED_SIZE: 1,
        DYNAMIC_PCT: 500,

        // Backtest realism — Delta taker fee per side, in percent.
        // Only used by the backtest; live fills pay the real exchange fee.
        FEE_PCT: 0.05,

        // Behaviour
        REVERSE_ON_OPPOSITE: true, // close and flip when the other side signals
        CANDLE_FETCH: 500,         // candles pulled per tick (must exceed ATR_PERIOD)
        POLL_INTERVAL_MS: 30000,
        VERBOSE: false
    },

    // Execution
    POLL_INTERVAL_MS: 30000, // How often to check for trailing stops / active trades (30 seconds)
};
