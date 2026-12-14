const http = require("http");
const crypto = require("crypto");

const MAX_BODY_BYTES = 8192;

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Token"
    });
    res.end(body);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on("data", chunk => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new Error("Request body too large."));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8").trim();
            if (!raw) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(raw));
            } catch (_) {
                reject(new Error("Invalid JSON body."));
            }
        });
        req.on("error", reject);
    });
}

function isAuthorized(req, expectedToken) {
    if (!expectedToken) return true;
    const authHeader = String(req.headers.authorization || "");
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const provided = String(req.headers["x-api-token"] || bearer || "");
    const a = Buffer.from(provided);
    const b = Buffer.from(String(expectedToken));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Creates a lightweight HTTP control server so an external app can inspect bot status
 * and switch between "signals_only" and "auto_trade" at runtime without restarting.
 */
function createControlServer({ bot, host = "127.0.0.1", port = 3030, token = undefined } = {}) {
    if (!bot || typeof bot.getStatus !== "function" || typeof bot.setMode !== "function") {
        throw new Error("createControlServer requires a bot with getStatus() and setMode().");
    }

    const server = http.createServer(async (req, res) => {
        if (req.method === "OPTIONS") {
            res.writeHead(204, {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Token"
            });
            res.end();
            return;
        }

        if (!isAuthorized(req, token)) {
            sendJson(res, 401, { ok: false, error: "Unauthorized" });
            return;
        }

        const urlPath = (req.url || "/").split("?")[0];

        if (req.method === "GET" && (urlPath === "/health" || urlPath === "/status")) {
            const status = bot.getStatus();
            if (urlPath === "/health") {
                sendJson(res, 200, {
                    ok: true,
                    mode: status.mode,
                    env: status.env,
                    dryRun: status.dryRun,
                    haltedReason: status.haltedReason
                });
                return;
            }
            sendJson(res, 200, { ok: true, ...status });
            return;
        }

        if (req.method === "POST" && urlPath === "/mode") {
            try {
                const body = await readJsonBody(req);
                const status = bot.setMode(body.mode);
                sendJson(res, 200, { ok: true, ...status });
            } catch (err) {
                const code = err.message.includes("too large") ? 413 : 400;
                sendJson(res, code, { ok: false, error: err.message });
            }
            return;
        }

        sendJson(res, 404, { ok: false, error: "Not found" });
    });

    return {
        start: () => new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(port, host, () => {
                server.removeListener("error", reject);
                const addr = server.address();
                resolve({ host, port: typeof addr === "object" && addr ? addr.port : port });
            });
        }),
        stop: () => new Promise(resolve => {
            if (!server.listening) {
                resolve();
                return;
            }
            server.close(() => resolve());
        }),
        server
    };
}

module.exports = { createControlServer };
