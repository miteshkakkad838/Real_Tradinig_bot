# Delta Exchange Pro Trading Bot 📈

A professional-grade, algorithmic cryptocurrency trading bot built for Delta Exchange. This bot uses a trend-following crossover strategy heavily fortified with professional risk management and momentum filters.

## 🚀 Quick Start

1. **Install Dependencies:**
   ```bash
   npm install
   ```

2. **Configure Environment:**
   Create a `.env` file in the root directory and add your Delta Exchange API credentials:
   ```env
   DELTA_API_KEY="your_api_key_here"
   DELTA_API_SECRET="your_api_secret_here"
   ```

3. **Adjust Settings:**
   Open `config.js` to set your desired trading pair (`SYMBOL`), timeframe, and environment (`testnet` vs `mainnet`).

4. **Run the Bot:**
   ```bash
   node bot.js
   ```

---

## 🧠 Core Strategy & Features

The foundation of this bot is a **9/21 Exponential Moving Average (EMA) Crossover**. 
- It looks for a "Golden Cross" (Short EMA crosses above Long EMA) to Buy.
- It looks for a "Death Cross" (Short EMA crosses below Long EMA) to Sell.

Because basic crossovers fail in sideways, "choppy" markets, we have added several professional-grade filters to protect your capital.

### 1. The Macro Trend Filter (200 EMA)
*   **What it is:** The bot calculates the 200-period EMA to determine the "macro" (larger scale) trend of the market.
*   **Why it was added:** A common mistake is taking a micro buy signal when the macro market is crashing. 
*   **How it works:** The bot will absolutely refuse to execute a Buy signal if the price is below the 200 EMA. It will refuse to Sell if the price is above the 200 EMA. This ensures you are always trading *with* the momentum of the broader market.

### 2. The Momentum Filter (RSI)
*   **What it is:** The Relative Strength Index (RSI) measures the speed and magnitude of recent price changes to evaluate overvalued or undervalued conditions.
*   **Why it was added:** By the time an EMA crosses, the price has usually already surged. If you buy blindly, you risk buying the absolute top right before a pullback.
*   **How it works:** The bot checks the RSI before entering a trade. If a Buy signal triggers but the RSI is > 70 (Overbought), it cancels the trade. If a Sell signal triggers but the RSI is < 30 (Oversold), it cancels the trade.

### 3. The Fakeout Filter (Volume SMA)
*   **What it is:** A 20-period Simple Moving Average of the trading volume.
*   **Why it was added:** EMAs can cross purely because the market is flat and time is passing, not because of actual buying pressure. These are "fakeouts".
*   **How it works:** A crossover is only validated if the volume of the current candle is strictly higher than the average volume of the last 20 candles. If there is no volume backing the move, the bot ignores it.

### 4. Dynamic Risk Management (ATR Stop Loss)
*   **What it is:** Average True Range (ATR) is an indicator that measures the exact, real-time volatility of an asset.
*   **Why it was added:** Fixed percentage stop losses (like 2%) are dangerous. In a wild market, 2% is too tight and you get stopped out by noise. In a quiet market, 2% is too loose and you take unnecessary losses.
*   **How it works:** The bot calculates your Stop Loss based on volatility. By default, it sets the SL at **1.5x ATR** from your entry price. If the market is moving wildly, your stop loss automatically widens to give the trade room to breathe.

### 5. Automated Profit Securing (Trailing Stop)
*   **What it is:** An active position management system that monitors your trades every 30 seconds.
*   **Why it was added:** To ensure winning trades don't turn into losing trades, and to maximize gains during massive trends.
*   **How it works:** Once your trade reaches a 1:2 Risk-Reward ratio, the bot instantly moves your Stop Loss to a 1:1 profit level. If the trend continues to a 1:3 ratio, it trails the Stop Loss up to 1:2, securing more profit automatically.

### 6. Dynamic Position Sizing
*   **What it is:** The ability to risk a specific percentage of your total wallet balance rather than a fixed number of contracts.
*   **Why it was added:** As your account grows, manually changing the fixed contract size becomes tedious.
*   **How it works:** In `config.js`, set `SIZING_MODE: "dynamic"` and `DYNAMIC_PCT: 10`. The bot will automatically check your Delta wallet balance and calculate exactly how many contracts to buy using 10% of your available funds.

### 7. Crash-Proof State Management
*   **What it is:** A local database (`trade_state.json`) that records your active trades.
*   **Why it was added:** If your computer loses power, your internet drops, or the bot crashes, it needs to remember what trades it was managing.
*   **How it works:** Upon restarting, the bot instantly reads the state file, remembers its entry price and trailing stop loss, and seamlessly resumes managing the open position without skipping a beat.
