const api = require("../exchange/deltaClient");
const { createStore } = require("./state");
const { createJournal, buildPlan, round } = require("./tradeJournal");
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
    const journal = createJournal(strategy.key, cfg);
    const multiplier = contractMultiplier(cfg.SYMBOL, cfg.CONTRACT_MULTIPLIER);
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

    /**
     * Closes the tracked position. Returns true only if Delta accepted the
     * order — on failure the state is deliberately LEFT INTACT so the next
     * tick retries instead of forgetting a position that is still open.
     */
    async function closePosition(state, price, reason) {
        const closeSide = state.side === "buy" ? "sell" : "buy";
        const gross = state.side === "buy"
            ? (price - state.entryPrice) * state.size * multiplier
            : (state.entryPrice - price) * state.size * multiplier;
        const risk = Math.abs(state.entryPrice - state.initialSL);

        const request = {
            product_id: cfg.PRODUCT_ID, side: closeSide,
            size: state.size, order_type: "market_order"
        };
        journal.orderSubmit({ side: closeSide, intent: "exit", request });

        let response;
        try {
            response = await api.placeOrder(cfg.PRODUCT_ID, closeSide, state.size, "market_order");
        } catch (err) {
            journal.exitRejected({
                side: state.side, reason,
                entryPrice: state.entryPrice, exitPrice: price, size: state.size,
                error: err
            });
            sendAlert(`${tag} ⚠️ FAILED to close ${state.side.toUpperCase()} — position may still be OPEN. ${err.response?.data?.error?.code || err.message}`);
            return false;
        }

        journal.exitFilled({
            side: state.side, reason,
            entryPrice: state.entryPrice, exitPrice: price, size: state.size,
            stopLoss: round(state.currentSL), target: round(state.target),
            pnl: {
                grossUsd: round(gross),
                rMultiple: risk > 0 ? round(Math.abs(price - state.entryPrice) / risk * (gross >= 0 ? 1 : -1), 3) : undefined,
                pricePoints: round(Math.abs(price - state.entryPrice))
            },
            response
        });

        const keepBarTime = store.loadState().lastBarTime;
        store.clearState();
        store.updateState({ lastBarTime: keepBarTime });
        return true;
    }

    /** Software stop loss / take profit / trailing for this runner's trade. */
    async function managePosition(price) {
        const state = store.loadState();
        if (!state.isActive) return false;

        const hitSL = state.side === "buy" ? price <= state.currentSL : price >= state.currentSL;
        if (hitSL) {
            sendAlert(`${tag} 🚨 Stop Loss hit on ${state.side.toUpperCase()} at ${price}`);
            await closePosition(state, price, "stop_loss");
            return true;
        }

        const risk = Math.abs(state.entryPrice - state.initialSL);
        if (risk <= 0) return false;

        if (cfg.EXIT_MODE === "fixed") {
            // Prefer the target recorded at entry, so editing config mid-trade
            // cannot move the goalposts on a position already open.
            const target = state.target !== undefined && state.target !== 0
                ? state.target
                : (state.side === "buy"
                    ? state.entryPrice + cfg.FIXED_RR_RATIO * risk
                    : state.entryPrice - cfg.FIXED_RR_RATIO * risk);
            const hitTP = state.side === "buy" ? price >= target : price <= target;
            if (hitTP) {
                sendAlert(`${tag} 🎯 Take Profit hit on ${state.side.toUpperCase()} at ${price} (target ${target.toFixed(2)})`);
                await closePosition(state, price, "take_profit");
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
                journal.trailStop({
                    side: state.side, entryPrice: state.entryPrice,
                    previousSL: round(state.currentSL), newSL: round(newSL),
                    level, price
                });
                store.updateState({ currentSL: newSL, takeProfitLevel: level });
            }
        }
        return false;
    }

    async function enter(side, price, sl, reason, barTime, box) {
        const size = await resolveSize(cfg, price);

        const plan = buildPlan({
            side, entryPrice: price, size, stopLoss: sl,
            rrRatio: cfg.FIXED_RR_RATIO, slMode: cfg.SL_MODE,
            multiplier, exitMode: cfg.EXIT_MODE
        });

        sendAlert(`${tag} ${side.toUpperCase()} ${size} @ ${price} | SL ${plan.stopLoss}` +
            (plan.target !== undefined ? ` | TP ${plan.target} (${plan.riskReward})` : ` | trailing`) +
            ` | risk $${plan.riskUsd} | ${reason}`);

        const request = {
            product_id: cfg.PRODUCT_ID, side,
            size, order_type: "market_order"
        };
        journal.orderSubmit({ barTime, side, intent: "entry", request, plan });

        let response;
        try {
            response = await api.placeOrder(cfg.PRODUCT_ID, side, size, "market_order");
        } catch (err) {
            journal.entryRejected({
                barTime, side, plan, error: err,
                signal: { reason, box }
            });
            sendAlert(`${tag} ❌ Order REJECTED: ${err.response?.data?.error?.code || err.message}`);
            return;
        }

        journal.entryFilled({ barTime, side, plan, response, signal: { reason, box } });

        store.updateState({
            isActive: true,
            side,
            entryPrice: price,
            initialSL: sl,
            currentSL: sl,
            target: plan.target !== undefined ? plan.target : 0,
            riskReward: plan.riskReward,
            size,
            takeProfitLevel: 0,
            lastBarTime: barTime
        });
        log(`Entry recorded. SL ${plan.stopLoss}` +
            (plan.target !== undefined ? ` | TP ${plan.target} (${plan.riskReward})` : ""));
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
            const sigMeta = {
                barTime: lastClosed.time, side: signal.side,
                reason: signal.reason, box: signal.box, price: bars.price
            };

            if (fresh.isActive) {
                if (fresh.side === signal.side) {
                    log(`Already ${fresh.side.toUpperCase()}, ignoring.`);
                    journal.signal({ ...sigMeta, action: "ignored_same_side" });
                    return;
                }
                if (!cfg.REVERSE_ON_OPPOSITE) {
                    log(`Opposite signal but REVERSE_ON_OPPOSITE is off, ignoring.`);
                    journal.signal({ ...sigMeta, action: "ignored_no_reverse" });
                    return;
                }
                log(`Reversing: closing ${fresh.side.toUpperCase()} first.`);
                journal.signal({ ...sigMeta, action: "reversing" });
                if (!await closePosition(fresh, bars.price, "reversal")) {
                    log(`Reversal close failed — not entering. Will retry next tick.`);
                    return;
                }
            } else {
                journal.signal({ ...sigMeta, action: "entering" });
            }

            const sl = resolveStop(signal.side, bars.price, bars.closed, signal.box);
            await enter(signal.side, bars.price, sl, signal.reason, lastClosed.time, signal.box);
        } catch (err) {
            console.error(`${tag} tick error:`, err.response?.data?.error?.code || err.message);
            journal.tickError(err);
        } finally {
            isRunning = false;
        }
    }

    function start() {
        log(`starting | ${cfg.SYMBOL} (product ${cfg.PRODUCT_ID}) | ${cfg.TIMEFRAME} | exit ${cfg.EXIT_MODE} | stop ${cfg.SL_MODE}`);
        log(`R:R ${cfg.EXIT_MODE === "fixed" ? "1:" + cfg.FIXED_RR_RATIO : "trailing"} | state: ${store.file.split("/").pop()} | journal: ${journal.file.split("/").pop()}`);
        setInterval(tick, cfg.POLL_INTERVAL_MS);
        tick();
    }

    return { start, tick, store, journal, cfg, strategy };
}

module.exports = { createRunner };
