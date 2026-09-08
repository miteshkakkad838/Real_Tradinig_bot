const axios = require("axios");

async function getCandles() {
    try {
        const end = Math.floor(Date.now() / 1000);
        const start = end - (50 * 60 * 60); // last 50 hours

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

        console.log(response.data);
    } catch (error) {
        console.log(JSON.stringify(error.response?.data, null, 2));
    }
}

getCandles();