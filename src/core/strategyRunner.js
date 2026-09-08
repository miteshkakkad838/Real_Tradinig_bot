const api = require("../exchange/deltaClient");
const { createStore } = require("./state");
const { createLogger } = require("./tradeLogger");
const { sendAlert } = require("./notifier");
const { resolveSize, contractMultiplier } = require("./sizing");
const { atr } = require("./pineMath");

/**
 * Generic live runner for signal-based strategies.
 *
 * Give it a strategy definition and it owns the mechanics:
 *   candle fetching → bar-close de-duplication → position management →
 *   sizing → order placement → its own state file and trade log.
 *
 * Every runner instance is fully isolated: its own state file, its own log,
 * its own poll timer, its own config block. Two runners never see each
 * other's trades.
 *
 * ⚠️ NOT used by the EMA strategy. That one keeps src/core/engine.js so its
 * long-standing behaviour stays byte-identical. All NEW strategies use this.
 *
 * The strategy definition must provide:
 *   key          short id, used for the state/log filenames
 *   name         display name
 *   warmup       minimum closed candles needed before signals are valid
 *   evaluateLast (candles, params) => { side, reason, box } | null
 *   params       (cfg) => params object passed to evaluateLast
 */
function createRunner(strategy, cfg) {
    const store = createStore(`trade_state_${strategy.key}.json`, { lastBarTime: 0 });
    const logger = createLogger(`trade_history_${strategy.key}.json`);
    const tag = `[${strategy.name}]`;

    let isRunning = false;

    function log(msg) {
        console.log(`${tag} ${msg}`);
    }

    /**
     * Fetches candles oldest-first and separates the still-forming bar.
     * Signals are only ever evaluated on CLOSED bars — the indicator reads
     * `close`, so acting on a forming bar would repaint.
     */
    async function fetchBars() {
        const raw = await api.getCandles(cfg.SYMBOL, cfg.TIMEFRAME, cfg.CANDLE_FETCH);
        if (!raw || raw.length < strategy.warmup) {
            log(`Not enough candles (${raw ? raw.length : 0}/${strategy.warmup}), skipping tick.`);
            return null;
        }

        const asc = [...raw].reverse().map(c => ({
            time: c.time,
            open: parseFloat(c.open),
            high: parseFloat(c.high),
            low: parseFloat(c.low),
            close: parseFloat(c.close),
            volume: parseFloat(c.volume)
        }));

        const forming = asc[asc.length - 1];
        const closed = asc.slice(0, -1);
        return { closed, forming, price: forming.close };
    }

    /** Stop distance for a fresh entry: against the signal's box, or ATR. */
    function resolveStop(side, price, closed, box) {
        if (cfg.SL_MODE === "box" && box) {
            const pad = (box.top - box.bot) * cfg.SL_BOX_PADDING_PCT / 100;
            const sl = side === "buy" ? box.bot - pad : box.top + pad;
            // Guard against a degenerate/inverted stop.
            if ((side === "buy" && sl < price) || (side === "sell" && sl > price)) return sl;
            log(`Box stop was on the wrong side of price, falling back to ATR.`);
        }

        const series = atr(
            closed.map(c => c.high),
            closed.map(c => c.low),
            closed.map(c => c.close),
            cfg.SL_ATR_PERIOD
        );
        const a = series[series.length - 1];
        if (!a) return side === "buy" ? price * 0.99 : price * 1.01;
        return side === "buy"
            ? price - a * cfg.SL_ATR_MULTIPLIER
            : price + a * cfg.SL_ATR_MULTIPLIER;
    }

    async function closePosition(state, price, type) {
        const closeSide = state.side === "buy" ? "sell" : "buy";
        await api.placeOrder(cfg.PRODUCT_ID, closeSide, state.size, "market_order");
        const keepBarTime = store.loadState().lastBarTime;
        store.clearState();
        store.updateState({ lastBarTime: keepBarTime });
        logger.logTradeEvent({
            type,
            strategy: strategy.key,
            symbol: cfg.SYMBOL,
            side: state.side,
            entryPrice: state.entryPrice,
            exitPrice: price,
            size: state.size
        });
    }

    /** Software stop loss / take profit / trailing for this runner's trade. */
    async function managePosition(price) {
        const state = store.loadState();
        if (!state.isActive) return false;

        const hitSL = state.side === "buy" ? price <= state.currentSL : price >= state.currentSL;
        if (hitSL) {
            sendAlert(`${tag} 🚨 Stop Loss hit on ${state.side.toUpperCase()} at ${price}`);
            await closePosition(state, price, "close_sl");
            return true;
        }

        const risk = Math.abs(state.entryPrice - state.initialSL);
        if (risk <= 0) return false;

        if (cfg.EXIT_MODE === "fixed") {
            const target = state.side === "buy"
                ? state.entryPrice + cfg.FIXED_RR_RATIO * risk
                : state.entryPrice - cfg.FIXED_RR_RATIO * risk;
            const hitTP = state.side === "buy" ? price >= target : price <= target;
            if (hitTP) {
                sendAlert(`${tag} 🎯 Take Profit hit on ${state.side.toUpperCase()} at ${price} (target ${target.toFixed(2)})`);
                await closePosition(state, price, "close_tp");
                return true;
            }
        } else {
            const profitR = state.side === "buy"
                ? (price - state.entryPrice) / risk
                : (state.entryPrice - price) / risk;
            const level = Math.floor(profitR);
            if (level >= 2 && level > state.takeProfitLevel) {
                const newSL = state.side === "buy"
                    ? state.entryPrice + (level - 1) * risk
                    : state.entryPrice - (level - 1) * risk;
                sendAlert(`${tag} Trailing SL → ${newSL.toFixed(2)} (${level}R)`);
                store.updateState({ currentSL: newSL, takeProfitLevel: level });
            }
        }
        return false;
    }

    async function enter(side, price, sl, reason, barTime) {
        const size = await resolveSize(cfg, price);
        sendAlert(`${tag} ${side.toUpperCase()} ${size} @ ${price} | SL ${sl.toFixed(2)} | ${reason}`);

        try {
            await api.placeOrder(cfg.PRODUCT_ID, side, size, "market_order");
            store.updateState({
                isActive: true,
                side,
                entryPrice: price,
                initialSL: sl,
                currentSL: sl,
                size,
                takeProfitLevel: 0,
                lastBarTime: barTime
            });
            logger.logTradeEvent({
                type: "entry_success",
                strategy: strategy.key,
                symbol: cfg.SYMBOL,
                side, price, size, sl, signal: reason
            });
            log("Entry recorded.");
        } catch (err) {
            sendAlert(`${tag} Failed to place ${side}: ${err.message}`);
            logger.logTradeEvent({
                type: "entry_error",
                strategy: strategy.key,
                symbol: cfg.SYMBOL,
                side, price, size, sl, signal: reason,
                error: err.message
            });
        }
    }

    async function tick() {
        if (isRunning) return;
        isRunning = true;

        try {
            const bars = await fetchBars();
            if (!bars) return;

            // 1. Manage what is already open.
            const closedOut = await managePosition(bars.price);

            // 2. Only ever act once per closed bar.
            const lastClosed = bars.closed[bars.closed.length - 1];
            const state = store.loadState();
            if (state.lastBarTime === lastClosed.time) {
                if (cfg.VERBOSE) log(`bar ${new Date(lastClosed.time * 1000).toISOString().substring(11, 16)} already processed.`);
                return;
            }

            const signal = strategy.evaluateLast(bars.closed, strategy.params(cfg));
            store.updateState({ lastBarTime: lastClosed.time });

            const t = new Date(lastClosed.time * 1000).toISOString().replace("T", " ").substring(0, 16);
            if (!signal) {
                log(`${t} | ${cfg.SYMBOL} ${bars.price} | no signal`);
                return;
            }

            log(`${t} | 🔔 ${signal.reason} → ${signal.side.toUpperCase()}`);

            const fresh = closedOut ? store.loadState() : state;

            if (fresh.isActive) {
                if (fresh.side === signal.side) {
                    log(`Already ${fresh.side.toUpperCase()}, ignoring.`);
                    return;
                }
                if (!cfg.REVERSE_ON_OPPOSITE) {
                    log(`Opposite signal but REVERSE_ON_OPPOSITE is off, ignoring.`);
                    return;
                }
                log(`Reversing: closing ${fresh.side.toUpperCase()} first.`);
                await closePosition(fresh, bars.price, "close_reversal");
            }

            const sl = resolveStop(signal.side, bars.price, bars.closed, signal.box);
            await enter(signal.side, bars.price, sl, signal.reason, lastClosed.time);
        } catch (err) {
            console.error(`${tag} tick error:`, err.response?.data?.error?.code || err.message);
        } finally {
            isRunning = false;
        }
    }

    function start() {
        log(`starting | ${cfg.SYMBOL} (product ${cfg.PRODUCT_ID}) | ${cfg.TIMEFRAME} | exit ${cfg.EXIT_MODE} | stop ${cfg.SL_MODE}`);
        log(`state: ${store.file.split("/").pop()}   log: ${logger.file.split("/").pop()}`);
        setInterval(tick, cfg.POLL_INTERVAL_MS);
        tick();
    }

    return { start, tick, store, logger, cfg, strategy };
}

module.exports = { createRunner };
