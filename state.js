const fs = require("fs");
const path = require("path");

const DEFAULT_STATE_FILE = path.join(__dirname, "trade_state.json");
const DEFAULT_DRY_RUN_STATE_FILE = path.join(__dirname, "dry_run_state.json");
const DEFAULT_LOCK_FILE = path.join(__dirname, ".bot.lock");

function todayUtc() {
    return new Date().toISOString().slice(0, 10);
}

function getDefaultSymbolState() {
    return {
        isActive: false,
        side: null, // "buy" or "sell"
        entryPrice: 0,
        initialSL: 0,
        currentSL: 0,
        size: 0,
        takeProfitLevel: 0,
        entryOrderId: null,
        slOrderId: null,
        clientOrderId: null,
        lastProcessedCandleTime: 0,
        notionalReserved: 0,
        manualOverride: false,
        manualSide: null,
        manualSize: 0
    };
}

function getDefaultState(initialBalance = 1000) {
    return {
        version: 3,
        ...getDefaultSymbolState(),
        positions: {},
        tradingDate: todayUtc(),
        dailyStartBalance: null,
        dailyRealizedPnl: 0,
        peakEquity: null,
        haltedReason: null,
        botMode: null,
        dryRunBalance: initialBalance
    };
}

function normalizeState(raw, initialBalance = 1000, defaultSymbol = "ETHUSD") {
    const base = getDefaultState(initialBalance);
    const merged = { ...base, ...(raw && typeof raw === "object" ? raw : {}) };
    merged.positions = merged.positions && typeof merged.positions === "object"
        ? { ...merged.positions }
        : {};

    // Migrate legacy v2 single-symbol active state into positions[defaultSymbol]
    if (merged.version < 3 && (merged.isActive || merged.lastProcessedCandleTime) && !merged.positions[defaultSymbol]) {
        merged.positions[defaultSymbol] = {
            ...getDefaultSymbolState(),
            isActive: Boolean(merged.isActive),
            side: merged.side || null,
            entryPrice: merged.entryPrice || 0,
            initialSL: merged.initialSL || 0,
            currentSL: merged.currentSL || 0,
            size: merged.size || 0,
            takeProfitLevel: merged.takeProfitLevel || 0,
            entryOrderId: merged.entryOrderId || null,
            slOrderId: merged.slOrderId || null,
            clientOrderId: merged.clientOrderId || null,
            lastProcessedCandleTime: merged.lastProcessedCandleTime || 0
        };
    }

    for (const sym of Object.keys(merged.positions)) {
        merged.positions[sym] = {
            ...getDefaultSymbolState(),
            ...(merged.positions[sym] || {})
        };
    }

    merged.version = 3;
    merged.botMode = merged.botMode === "signals_only" || merged.botMode === "auto_trade" ? merged.botMode : null;

    const currentDate = todayUtc();
    if (merged.tradingDate !== currentDate) {
        merged.tradingDate = currentDate;
        merged.dailyRealizedPnl = 0;
        merged.dailyStartBalance = null;
        if (merged.haltedReason && merged.haltedReason.startsWith("daily_loss")) {
            merged.haltedReason = null;
        }
    }
    return merged;
}

function loadState(stateFile = DEFAULT_STATE_FILE, initialBalance = 1000, defaultSymbol = "ETHUSD") {
    try {
        if (fs.existsSync(stateFile)) {
            const data = fs.readFileSync(stateFile, "utf8");
            return normalizeState(JSON.parse(data), initialBalance, defaultSymbol);
        }
    } catch (error) {
        console.error("Error reading state file, starting fresh:", error.message);
    }
    return getDefaultState(initialBalance);
}

function atomicWriteJson(filePath, payload) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
}

function saveState(state, stateFile = DEFAULT_STATE_FILE) {
    try {
        atomicWriteJson(stateFile, state);
    } catch (error) {
        console.error("Error saving state file:", error.message);
        throw error;
    }
}

function updateState(updates, stateFile = DEFAULT_STATE_FILE, initialBalance = 1000) {
    const state = loadState(stateFile, initialBalance);
    const newState = normalizeState({ ...state, ...updates }, initialBalance);
    saveState(newState, stateFile);
    return newState;
}

function getSymbolState(state, symbol) {
    if (state && state.positions && state.positions[symbol]) {
        return { ...getDefaultSymbolState(), ...state.positions[symbol] };
    }
    return getDefaultSymbolState();
}

function countActivePositions(state, excludeSymbol = null) {
    if (!state || !state.positions) return 0;
    return Object.entries(state.positions).filter(
        ([sym, pos]) => sym !== excludeSymbol && pos && (pos.isActive || pos.manualOverride)
    ).length;
}

function updateSymbolState(symbol, updates, stateFile = DEFAULT_STATE_FILE, initialBalance = 1000) {
    const state = loadState(stateFile, initialBalance, symbol);
    const currentSym = getSymbolState(state, symbol);
    const nextSym = { ...currentSym, ...updates };
    const nextPositions = { ...state.positions, [symbol]: nextSym };
    const newState = normalizeState({ ...state, positions: nextPositions }, initialBalance, symbol);
    saveState(newState, stateFile);
    return newState;
}

function clearSymbolPosition(symbol, stateFile = DEFAULT_STATE_FILE, initialBalance = 1000) {
    const state = loadState(stateFile, initialBalance, symbol);
    const currentSym = getSymbolState(state, symbol);
    return updateSymbolState(symbol, {
        ...getDefaultSymbolState(),
        lastProcessedCandleTime: currentSym.lastProcessedCandleTime || 0
    }, stateFile, initialBalance);
}

function clearState(stateFile = DEFAULT_STATE_FILE, initialBalance = 1000) {
    const newState = getDefaultState(initialBalance);
    saveState(newState, stateFile);
    return newState;
}

function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code === "EPERM";
    }
}

function acquireLock(lockFile = DEFAULT_LOCK_FILE) {
    if (fs.existsSync(lockFile)) {
        try {
            const raw = fs.readFileSync(lockFile, "utf8").trim();
            const existing = JSON.parse(raw);
            if (existing && existing.pid && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
                throw new Error(`Another bot instance is already running (PID ${existing.pid}).`);
            }
        } catch (err) {
            if (err.message.includes("already running")) {
                throw err;
            }
        }
    }
    atomicWriteJson(lockFile, { pid: process.pid, startedAt: new Date().toISOString() });
    return lockFile;
}

function releaseLock(lockFile = DEFAULT_LOCK_FILE) {
    try {
        if (!fs.existsSync(lockFile)) return;
        const raw = fs.readFileSync(lockFile, "utf8").trim();
        const existing = JSON.parse(raw);
        if (!existing.pid || existing.pid === process.pid) {
            fs.unlinkSync(lockFile);
        }
    } catch (_) {
        // Best-effort lock cleanup
    }
}

module.exports = {
    DEFAULT_STATE_FILE,
    DEFAULT_DRY_RUN_STATE_FILE,
    DEFAULT_LOCK_FILE,
    todayUtc,
    getDefaultSymbolState,
    getDefaultState,
    normalizeState,
    loadState,
    saveState,
    updateState,
    getSymbolState,
    countActivePositions,
    updateSymbolState,
    clearSymbolPosition,
    clearState,
    atomicWriteJson,
    acquireLock,
    releaseLock
};
