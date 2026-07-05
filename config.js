require("dotenv").config();

module.exports = {
    // Environment
    ENV: process.env.ENV || "testnet", // 'mainnet' or 'testnet'
    
    // API Keys
    API_KEY: process.env.DELTA_API_KEY,
    API_SECRET: process.env.DELTA_API_SECRET,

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
    
    // Execution
    POLL_INTERVAL_MS: 30000, // How often to check for trailing stops / active trades (30 seconds)
};
