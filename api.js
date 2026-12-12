const axios = require("axios");
const crypto = require("crypto");
const config = require("./config");

function getBaseUrls(env = config.ENV) {
    if (env === "mainnet") {
        return {
            pub: "https://api.india.delta.exchange",
            auth: "https://cdn.india.deltaex.org"
        };
    }
    return {
        pub: "https://cdn-ind.testnet.deltaex.org",
        auth: "https://cdn-ind.testnet.deltaex.org"
    };
}

function generateClientOrderId(prefix = "bot") {
    const rand = crypto.randomBytes(4).toString("hex");
    return `${prefix}_${Date.now()}_${rand}`.slice(0, 32);
}

function generateSignature(method, endpoint, body = "", apiSecret = config.API_SECRET) {
    if (!apiSecret) {
        throw new Error("Missing API_SECRET for request signing.");
    }
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signatureData = method + timestamp + endpoint + body;

    const signature = crypto
        .createHmac("sha256", apiSecret)
        .update(signatureData)
        .digest("hex");

    return { signature, timestamp };
}

function redactError(error) {
    const status = error?.response?.status;
    const apiErr = error?.response?.data?.error;
    const detail = apiErr?.code || apiErr?.message || error?.response?.data?.message || error?.message || "Unknown error";
    return status ? `HTTP ${status}: ${detail}` : String(detail);
}

function isRetryableError(error) {
    const status = error?.response?.status;
    if (status === 429 || (status >= 500 && status <= 599)) return true;
    const code = error?.code;
    return code === "ECONNABORTED" || code === "ETIMEDOUT" || code === "ECONNRESET" || code === "ENOTFOUND";
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestWithRetry(fn, { allowRetry = false, maxRetries = config.GET_MAX_RETRIES } = {}) {
    const attempts = allowRetry ? maxRetries + 1 : 1;
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            return await fn();
        } catch (error) {
            lastError = error;
            if (!allowRetry || attempt >= attempts - 1 || !isRetryableError(error)) {
                throw error;
            }
            const delayMs = 250 * Math.pow(2, attempt) + Math.floor(Math.random() * 150);
            await sleep(delayMs);
        }
    }
    throw lastError;
}

async function makeAuthRequest(method, endpoint, data = null, cfg = config) {
    if (!cfg.API_KEY || !cfg.API_SECRET) {
        throw new Error(`Missing API credentials for ENV=${cfg.ENV}.`);
    }

    const { auth } = getBaseUrls(cfg.ENV);
    const body = data ? JSON.stringify(data) : "";
    const allowRetry = method === "GET";

    try {
        return await requestWithRetry(async () => {
            const { signature, timestamp } = generateSignature(method, endpoint, body, cfg.API_SECRET);
            const headers = {
                "api-key": cfg.API_KEY,
                signature,
                timestamp
            };

            const axiosConfig = {
                method,
                url: auth + endpoint,
                headers,
                timeout: cfg.HTTP_TIMEOUT_MS
            };

            if (method !== "GET" && data) {
                headers["Content-Type"] = "application/json";
                axiosConfig.data = data;
            }

            const response = await axios(axiosConfig);
            if (response.data && response.data.success === false) {
                const errCode = response.data.error?.code || response.data.error?.message || "API returned success=false";
                throw new Error(String(errCode));
            }
            return response.data;
        }, { allowRetry, maxRetries: cfg.GET_MAX_RETRIES });
    } catch (error) {
        const cleanMsg = redactError(error);
        console.error(`API Error (${method} ${endpoint}): ${cleanMsg}`);
        throw new Error(`API Error (${method} ${endpoint}): ${cleanMsg}`);
    }
}

async function getWalletSummary(cfg = config) {
    const res = await makeAuthRequest("GET", "/v2/wallet/balances", null, cfg);
    const balances = Array.isArray(res.result) ? res.result : [];
    const walletAsset = balances.find(b => b.asset_symbol === "USD" || b.asset_symbol === "USDT");
    if (!walletAsset) {
        throw new Error("No USD/USDT margin asset found in wallet balances.");
    }
    const availableBalance = parseFloat(walletAsset.available_balance);
    const totalBalance = walletAsset.balance !== undefined
        ? parseFloat(walletAsset.balance)
        : availableBalance;
    if (!Number.isFinite(availableBalance)) {
        throw new Error(`Invalid available_balance value: ${walletAsset.available_balance}`);
    }
    return {
        availableBalance,
        totalBalance: Number.isFinite(totalBalance) ? totalBalance : availableBalance
    };
}

async function getWalletBalance(cfg = config) {
    const { availableBalance } = await getWalletSummary(cfg);
    return availableBalance;
}

async function getCandles(symbol, resolution, limit = 100, cfg = config) {
    const resSeconds = (cfg.SUPPORTED_RESOLUTIONS || config.SUPPORTED_RESOLUTIONS)[resolution];
    if (!resSeconds) {
        throw new Error(`Unsupported candle resolution: ${resolution}`);
    }

    const { pub } = getBaseUrls(cfg.ENV);
    const end = Math.floor(Date.now() / 1000);
    const start = end - (limit * resSeconds);

    try {
        const response = await requestWithRetry(async () => {
            return axios.get(`${pub}/v2/history/candles`, {
                params: { symbol, resolution, start, end },
                timeout: cfg.HTTP_TIMEOUT_MS
            });
        }, { allowRetry: true, maxRetries: cfg.GET_MAX_RETRIES });

        const raw = response.data?.result;
        if (!Array.isArray(raw)) {
            throw new Error("Unexpected candles payload from exchange.");
        }

        const byTime = new Map();
        for (const c of raw) {
            const t = Number(c.time);
            if (Number.isFinite(t)) {
                byTime.set(t, c);
            }
        }
        return Array.from(byTime.values()).sort((a, b) => Number(a.time) - Number(b.time));
    } catch (error) {
        const cleanMsg = redactError(error);
        console.error(`Error fetching candles (${symbol} ${resolution}): ${cleanMsg}`);
        throw new Error(`Candle fetch failed (${symbol} ${resolution}): ${cleanMsg}`);
    }
}

async function getProduct(symbol, cfg = config) {
    const { pub } = getBaseUrls(cfg.ENV);
    try {
        const response = await requestWithRetry(async () => {
            return axios.get(`${pub}/v2/products/${encodeURIComponent(symbol)}`, {
                timeout: cfg.HTTP_TIMEOUT_MS
            });
        }, { allowRetry: true, maxRetries: cfg.GET_MAX_RETRIES });

        const p = response.data?.result;
        if (!p || !p.id) {
            throw new Error(`Product ${symbol} not found.`);
        }
        return {
            id: Number(p.id),
            symbol: p.symbol,
            contractType: p.contract_type,
            contractValue: parseFloat(p.contract_value),
            tickSize: parseFloat(p.tick_size),
            quotingAsset: p.quoting_asset?.symbol,
            settlingAsset: p.settling_asset?.symbol
        };
    } catch (error) {
        const cleanMsg = redactError(error);
        throw new Error(`Product lookup failed (${symbol}): ${cleanMsg}`);
    }
}

async function getPositions(productId, cfg = config) {
    const res = await makeAuthRequest("GET", `/v2/positions?product_id=${encodeURIComponent(productId)}`, null, cfg);
    const result = res.result;
    if (Array.isArray(result)) return result;
    if (result && typeof result === "object") return [result];
    return [];
}

async function getOpenOrders(productId, cfg = config) {
    const res = await makeAuthRequest("GET", `/v2/orders?product_id=${encodeURIComponent(productId)}&state=open`, null, cfg);
    return Array.isArray(res.result) ? res.result : [];
}

async function getProductLeverage(productId, cfg = config) {
    const res = await makeAuthRequest("GET", `/v2/products/${encodeURIComponent(productId)}/orders/leverage`, null, cfg);
    const lev = parseFloat(res.result?.leverage);
    if (!Number.isFinite(lev) || lev <= 0) {
        throw new Error(`Invalid leverage value for product ${productId}: ${res.result?.leverage}`);
    }
    return lev;
}

async function getOrder(orderId, cfg = config) {
    const res = await makeAuthRequest("GET", `/v2/orders/${encodeURIComponent(orderId)}`, null, cfg);
    return res.result || null;
}

async function placeOrder(productId, side, size, orderType = "market_order", extra = {}, cfg = config) {
    const clientOrderId = extra.client_order_id || generateClientOrderId("ord");
    const orderData = {
        product_id: productId,
        size,
        side,
        order_type: orderType,
        client_order_id: clientOrderId,
        ...extra
    };
    const res = await makeAuthRequest("POST", "/v2/orders", orderData, cfg);
    const result = res.result || {};
    return {
        id: result.id ?? null,
        state: result.state ?? null,
        averageFillPrice: result.average_fill_price ? parseFloat(result.average_fill_price) : null,
        size: result.size !== undefined ? Number(result.size) : size,
        unfilledSize: result.unfilled_size !== undefined ? Number(result.unfilled_size) : null,
        clientOrderId: result.client_order_id || clientOrderId,
        raw: result
    };
}

async function placeStopOrder(productId, side, size, stopPrice, extra = {}, cfg = config) {
    const clientOrderId = extra.client_order_id || generateClientOrderId("sl");
    return placeOrder(productId, side, size, "market_order", {
        stop_order_type: "stop_loss_order",
        stop_price: String(stopPrice),
        reduce_only: true,
        client_order_id: clientOrderId,
        ...extra
    }, cfg);
}

async function cancelOrder(orderId, productId, cfg = config) {
    return makeAuthRequest("DELETE", "/v2/orders", {
        id: orderId,
        product_id: productId
    }, cfg);
}

module.exports = {
    getBaseUrls,
    generateClientOrderId,
    generateSignature,
    redactError,
    getWalletSummary,
    getWalletBalance,
    getCandles,
    getProduct,
    getPositions,
    getOpenOrders,
    getProductLeverage,
    getOrder,
    placeOrder,
    placeStopOrder,
    cancelOrder
};
