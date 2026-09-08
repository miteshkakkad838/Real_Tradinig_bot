const fs = require("fs");
const path = require("path");

const dataDir = path.join(__dirname, "..", "..", "data");

/**
 * Builds an append-only event log backed by its own file, so each strategy
 * keeps a separate trade history. The EMA strategy keeps the original
 * "trade_history.json".
 */
function createLogger(fileName = "trade_history.json") {
    const historyFile = path.join(dataDir, fileName);

    function logTradeEvent(event) {
        try {
            let history = [];
            if (fs.existsSync(historyFile)) {
                const fileData = fs.readFileSync(historyFile, "utf8");
                history = JSON.parse(fileData || "[]");
            }
            // Records that already carry their own `ts` (the structured
            // journal) are written as-is; legacy callers get `timestamp`.
            history.push(event.ts
                ? event
                : { timestamp: new Date().toISOString(), ...event });
            fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));
        } catch (err) {
            console.error("Error writing trade history log:", err.message);
        }
    }

    return { logTradeEvent, file: historyFile };
}

const defaultLogger = createLogger("trade_history.json");

module.exports = {
    logTradeEvent: defaultLogger.logTradeEvent,
    createLogger
};
