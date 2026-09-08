/**
 * Runs every ENABLED strategy in one process.
 *
 *   node run-all.js          (or: npm run start:all)
 *
 * ⚠️ READ THIS FIRST — POSITION NETTING
 * Delta holds ONE net position per product per account. If two strategies
 * trade the SAME PRODUCT_ID, the exchange nets them together while each
 * strategy's state file still believes it owns its own separate trade. Their
 * stops and exits will then act on a position that isn't what they think.
 *
 * Only run strategies together when they are on DIFFERENT products.
 * This file refuses to start overlapping strategies unless you set
 * ALLOW_SAME_PRODUCT below to true.
 */
const ALLOW_SAME_PRODUCT = false;

const config = require("./config");
const { createRunner } = require("./src/core/strategyRunner");

const active = [];

// ── EMA Crossover ────────────────────────────────────────────────────────
// Uses its own legacy engine (src/core/engine.js), not the generic runner,
// so its behaviour stays exactly as it has always been.
if (config.ENABLE_EMA_CROSS) {
    active.push({
        name: "EMA Crossover",
        productId: config.PRODUCT_ID,
        symbol: config.SYMBOL,
        start: () => require("./src/core/engine").start()
    });
}

// ── Riptide (IFVG) ───────────────────────────────────────────────────────
if (config.RIPTIDE.ENABLED) {
    const def = require("./src/strategies/riptide.def");
    active.push({
        name: def.name,
        productId: config.RIPTIDE.PRODUCT_ID,
        symbol: config.RIPTIDE.SYMBOL,
        start: () => createRunner(def, config.RIPTIDE).start()
    });
}

if (active.length === 0) {
    console.log("No strategies enabled. Set ENABLE_EMA_CROSS or RIPTIDE.ENABLED in config.js.");
    process.exit(0);
}

// Guard against two strategies fighting over one netted exchange position.
const byProduct = {};
for (const s of active) (byProduct[s.productId] ||= []).push(s.name);
const clashes = Object.entries(byProduct).filter(([, names]) => names.length > 1);

if (clashes.length > 0 && !ALLOW_SAME_PRODUCT) {
    console.error("\n⛔ Refusing to start — strategies share a product:\n");
    for (const [pid, names] of clashes) {
        console.error(`   product ${pid}: ${names.join(" + ")}`);
    }
    console.error("\nDelta nets positions per product, so these strategies would");
    console.error("corrupt each other's tracked trade. Either:");
    console.error("  • give them different SYMBOL / PRODUCT_ID, or");
    console.error("  • run just one (npm start  /  npm run start:riptide), or");
    console.error("  • set ALLOW_SAME_PRODUCT = true in run-all.js if you accept the risk.\n");
    process.exit(1);
}

console.log(`Starting ${active.length} strateg${active.length === 1 ? "y" : "ies"}:`);
for (const s of active) console.log(`  • ${s.name}  →  ${s.symbol} (product ${s.productId})`);
console.log("");

for (const s of active) s.start();
