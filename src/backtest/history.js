const axios = require("axios");

/**
 * Pulls a long candle history by paging backwards in batches of 500,
 * then de-duplicates and sorts oldest-first.
 */
async function fetchHistoricalCandles(symbol, resolution, totalLimit = 3000) {
    console.log(`Fetching ${totalLimit} historical candles for ${symbol} on ${resolution} timeframe...`);
    const resolutionMap = {
        "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
        "1h": 3600, "2h": 7200, "4h": 14400, "6h": 21600, "12h": 43200, "1d": 86400
    };
    const resSeconds = resolutionMap[resolution] || 900;

    let allCandles = [];
    let end = Math.floor(Date.now() / 1000);
    const batchLimit = 500;

    while (allCandles.length < totalLimit) {
        const start = end - (batchLimit * resSeconds);
        try {
            const url = `https://api.india.delta.exchange/v2/history/candles`;
            const response = await axios.get(url, {
                params: { symbol, resolution, start, end }
            });
            const result = response.data.result || [];
            if (result.length === 0) {
                break;
            }
            allCandles = allCandles.concat(result);

            // The result is in reverse chronological order, so the last item is the oldest in this batch
            const oldestCandle = result[result.length - 1];
            end = oldestCandle.time - 1;

            console.log(`Fetched ${allCandles.length}/${totalLimit} candles...`);
        } catch (error) {
            console.error("Error fetching historical batch:", error.message);
            break;
        }
    }

    // Sort in ascending chronological order (oldest first)
    allCandles.sort((a, b) => a.time - b.time);

    // Remove duplicates
    const uniqueCandles = [];
    const seenTimes = new Set();
    for (const c of allCandles) {
        if (!seenTimes.has(c.time)) {
            seenTimes.add(c.time);
            uniqueCandles.push(c);
        }
    }

    console.log(`Successfully loaded ${uniqueCandles.length} unique candles.`);
    return uniqueCandles.slice(-totalLimit);
}

module.exports = {
    fetchHistoricalCandles
};
