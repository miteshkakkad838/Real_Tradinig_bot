const fs = require("fs");
const path = require("path");

const stateFile = path.join(__dirname, "trade_state.json");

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

function loadState() {
    try {
        if (fs.existsSync(stateFile)) {
            const data = fs.readFileSync(stateFile, "utf8");
            return JSON.parse(data);
        }
    } catch (error) {
        console.error("Error reading state file, starting fresh.", error.message);
    }
    return getDefaultState();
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
    const newState = getDefaultState();
    saveState(newState);
    return newState;
}

module.exports = {
    loadState,
    saveState,
    updateState,
    clearState
};
