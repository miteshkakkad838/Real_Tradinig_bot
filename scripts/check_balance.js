const api = require("../src/exchange/deltaClient");

async function checkBalance() {
    try {
        console.log("Fetching wallet balances from Delta Exchange...");
        const res = await api.getWalletBalance();
        console.log(`\nResolved Wallet Available Balance: $${res}`);
    } catch (e) {
        console.error("Failed to fetch balance:", e.message);
    }
}

checkBalance();
