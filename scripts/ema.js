const axios = require("axios");
const { EMA } = require("technicalindicators");
const placeOrder = require("./placeOrder");

async function getEMA() {
    try {
        const end = Math.floor(Date.now() / 1000);
        const start = end - (50 * 60 * 60);

        const response = await axios.get(
            "https://api.india.delta.exchange/v2/history/candles",
            {
                params: {
                    symbol: "ETHUSD",
                    resolution: "1h",
                    start,
                    end
                }
            }
        );

        const candles = response.data.result;

        const closes = candles
            .map(c => c.close)
            .reverse();

        const ema9 = EMA.calculate({
            period: 9,
            values: closes
        });

        const ema21 = EMA.calculate({
            period: 21,
            values: closes
        });

        const currentPrice = closes[closes.length - 1];

        const currentEMA9 = ema9[ema9.length - 1];
        const previousEMA9 = ema9[ema9.length - 2];

        const currentEMA21 = ema21[ema21.length - 1];
        const previousEMA21 = ema21[ema21.length - 2];

        console.log("\n========================");
        console.log("Current Price:", currentPrice);
        console.log("EMA 9:", currentEMA9);
        console.log("EMA 21:", currentEMA21);
        console.log("========================");

        if (
            previousEMA9 <= previousEMA21 &&
            currentEMA9 > currentEMA21
        ) {
            console.log("🟢 NEW BUY SIGNAL");
            const position = await hasOpenPosition();

            if (position && position.size !== 0) {
                console.log(
                    `⚠️ Position already open: ${position.size}`
                );
                return;
            }

            await placeOrder("buy");
        }
        else if (
            previousEMA9 >= previousEMA21 &&
            currentEMA9 < currentEMA21
        ) {
            console.log("🔴 NEW SELL SIGNAL");

            await placeOrder("sell");
        }
        else {
            console.log("⚪ NO NEW SIGNAL");
        }

    } catch (error) {
        console.error(error.response?.data || error.message);
    }
}

getEMA();


async function hasOpenPosition() {
    try {
        const endpoint = "/v2/positions?product_id=1699";

        const { signature, timestamp } =
            generateSignature("GET", endpoint);

        const response = await axios.get(
            "https://cdn-ind.testnet.deltaex.org" + endpoint,
            {
                headers: {
                    "api-key": API_KEY,
                    signature,
                    timestamp
                }
            }
        );

        return response.data.result;

    } catch (error) {
        console.log(error.response?.data || error.message);
        return null;
    }
}

setInterval(() => {
    console.log("\nChecking for EMA signal...");
    getEMA();
}, 60 * 1000);