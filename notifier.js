const axios = require("axios");
const defaultConfig = require("./config");

function redactSecret(text, secret) {
    const str = String(text || "");
    return secret ? str.split(secret).join("[REDACTED]") : str;
}

function createNotifier({
    httpClient = axios,
    config: baseConfig = defaultConfig,
    logFn = console.log,
    errFn = console.error
} = {}) {
    const pending = new Set();

    function sendAlert(message, cfgOverride = null) {
        const text = String(message || "");
        logFn(`[ALERT] ${new Date().toISOString()}: ${text}`);

        const cfg = cfgOverride ? { ...baseConfig, ...cfgOverride } : baseConfig;
        if (cfg.ENABLE_TELEGRAM === false) return null;

        const token = (cfg.TELEGRAM_BOT_TOKEN || "").trim();
        const chatId = cfg.TELEGRAM_CHAT_ID !== undefined && cfg.TELEGRAM_CHAT_ID !== null
            ? String(cfg.TELEGRAM_CHAT_ID).trim()
            : "";
        if (!token || !chatId) return null;

        const url = `https://api.telegram.org/bot${token}/sendMessage`;
        const timeout = Number.isFinite(cfg.TELEGRAM_TIMEOUT_MS) && cfg.TELEGRAM_TIMEOUT_MS > 0
            ? cfg.TELEGRAM_TIMEOUT_MS
            : 5000;

        const req = Promise.resolve()
            .then(() => httpClient.post(url, { chat_id: chatId, text }, { timeout }))
            .catch(err => {
                const detail = err?.response?.data?.description || err?.message || "Unknown error";
                errFn(`[TELEGRAM ALERT ERROR] ${redactSecret(detail, token)}`);
            })
            .finally(() => {
                pending.delete(req);
            });

        pending.add(req);
        return req;
    }

    async function flushAlerts() {
        await Promise.allSettled(Array.from(pending));
    }

    return {
        sendAlert,
        flushAlerts
    };
}

const defaultNotifier = createNotifier();

module.exports = {
    createNotifier,
    sendAlert: defaultNotifier.sendAlert,
    flushAlerts: defaultNotifier.flushAlerts
};
