const axios = require("axios");
const crypto = require("crypto");
const config = require("../../config");

const BASE_URL_PUB = config.ENV === "mainnet" 
    ? "https://api.india.delta.exchange" 
    : "https://api.india.delta.exchange"; // Public API is usually same for history

const BASE_URL_AUTH = config.ENV === "mainnet"
    ? "https://cdn.india.deltaex.org"
    : "https://cdn-ind.testnet.deltaex.org";

function generateSignature(method, endpoint, body = "") {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signatureData = method + timestamp + endpoint + body;

    const signature = crypto
        .createHmac("sha256", config.API_SECRET)
        .update(signatureData)
        .digest("hex");

    return { signature, timestamp };
}

async function makeAuthRequest(method, endpoint, data = null) {
    const body = data ? JSON.stringify(data) : "";
    const { signature, timestamp } = generateSignature(method, endpoint, body);

    const headers = {
        "api-key": config.API_KEY,
        signature,
        timestamp
    };

    if (method !== "GET" && data) {
        headers["Content-Type"] = "application/json";
    }

    try {
        const axiosConfig = {
            method,
            url: BASE_URL_AUTH + endpoint,
            headers
        };
        if (method !== "GET" && data) {
            axiosConfig.data = data;
        }
        const response = await axios(axiosConfig);
        return response.data;
    } catch (error) {
        console.error(`API Error (${method} ${endpoint}):`, error.response?.data || error.message);
        throw error;
    }
}

async function getWalletBalance() {
    try {
        const res = await makeAuthRequest("GET", "/v2/wallet/balances");
        // Typically returns an array of balances. Find USDT or default margin asset.
        const balances = res.result || [];
        const walletAsset = balances.find(b => b.asset_symbol === "USD" || b.asset_symbol === "USDT");
        return walletAsset ? parseFloat(walletAsset.available_balance) : 0;
    } catch (error) {
        console.error("Failed to fetch wallet balance");
        return 0;
    }
}

async function getCandles(symbol, resolution, limit = 100) {
    // Map standard timeframes to Delta's expected resolutions if needed
    // Assuming standard resolutions like '15m', '1h' work as-is
    try {
        const end = Math.floor(Date.now() / 1000);
        // Approximate start time based on limit
        const resolutionMap = {
            "1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800,
            "1h": 3600, "2h": 7200, "4h": 14400, "6h": 21600, "12h": 43200, "1d": 86400
        };
        const resSeconds = resolutionMap[resolution] || 3600;
        const start = end - (limit * resSeconds);

        const response = await axios.get(`${BASE_URL_PUB}/v2/history/candles`, {
            params: { symbol, resolution, start, end }
        });
        return response.data.result || [];
    } catch (error) {
        console.error("Error fetching candles:", error.response?.data || error.message);
        return [];
    }
}

async function getPositions(productId) {
    try {
        const res = await makeAuthRequest("GET", `/v2/positions?product_id=${productId}`);
        return res.result || [];
    } catch (error) {
        console.error("Error fetching positions");
        return [];
    }
}

async function placeOrder(productId, side, size, orderType = "market_order") {
    try {
        const orderData = {
            product_id: productId,
            size: size,
            side: side,
            order_type: orderType
        };
        const res = await makeAuthRequest("POST", "/v2/orders", orderData);
        return res;
    } catch (error) {
        console.error("Error placing order");
        throw error;
    }
}

module.exports = {
    getWalletBalance,
    getCandles,
    getPositions,
    placeOrder
};
