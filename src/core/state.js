const fs = require("fs");
const path = require("path");

const dataDir = path.join(__dirname, "..", "..", "data");

function getDefaultState() {
    return {
        isActive: false,
        side: null, // "buy" or "sell"
        entryPrice: 0,
        initialSL: 0,
        currentSL: 0,
        size: 0,
        takeProfitLevel: 0 // Used to track if 1:2 hit
    };
}

/**
 * Builds an isolated state store backed by its own file.
 *
 * Every strategy gets its own store so two strategies can never overwrite
 * each other's open-trade record. The EMA strategy keeps the original
 * "trade_state.json" (see the default export at the bottom) so its behaviour
 * is unchanged.
 */
function createStore(fileName = "trade_state.json", extraDefaults = {}) {
    const stateFile = path.join(dataDir, fileName);

    function defaults() {
        return { ...getDefaultState(), ...extraDefaults };
    }

    function loadState() {
        try {
            if (fs.existsSync(stateFile)) {
                const data = fs.readFileSync(stateFile, "utf8");
                return JSON.parse(data);
            }
        } catch (error) {
            console.error("Error reading state file, starting fresh.", error.message);
        }
        return defaults();
    }

    function saveState(state) {
        try {
            fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
        } catch (error) {
            console.error("Error saving state file:", error.message);
        }
    }

    function updateState(updates) {
        const state = loadState();
        const newState = { ...state, ...updates };
        saveState(newState);
        return newState;
    }

    function clearState() {
        const newState = defaults();
        saveState(newState);
        return newState;
    }

    return { loadState, saveState, updateState, clearState, file: stateFile };
}

// Default store — the original trade_state.json used by the EMA strategy.
const defaultStore = createStore("trade_state.json");

module.exports = {
    loadState: defaultStore.loadState,
    saveState: defaultStore.saveState,
    updateState: defaultStore.updateState,
    clearState: defaultStore.clearState,
    createStore
};
