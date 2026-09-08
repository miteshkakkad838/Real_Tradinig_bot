const { createLogger } = require("./tradeLogger");

/**
 * Structured trade journal.
 *
 * Writes one JSON record per event to data/trade_history_<key>.json so the
 * whole life of a trade is auditable after the fact:
 *
 *   signal          a signal closed on a bar
 *   order_submit    an order is about to be sent to Delta
 *   entry_filled    Delta accepted the entry
 *   entry_rejected  Delta refused it (with the exact error)
 *   exit_filled     position closed (stop / target / reversal)
 *   exit_rejected   the close order failed — POSITION MAY STILL BE OPEN
 *   trail_sl        trailing stop moved
 *   error           anything thrown mid-tick
 *
 * Every record carries three time formats, because each is useful for a
 * different job:
 *   ts       ISO-8601 UTC   — sorting, machine reading
 *   tsEpoch  unix ms        — diffing, charting
 *   tsLocal  your timezone  — matching against your TradingView chart
 *
 * Records are append-only. Undefined fields are dropped so the file stays
 * readable, but the field NAMES are stable — safe to parse with jq or pandas.
 */
function createJournal(key, cfg) {
    const logger = createLogger(`trade_history_${key}.json`);
    let seq = 0;

    function stamp() {
        const d = new Date();
        return {
            ts: d.toISOString(),
            tsEpoch: d.getTime(),
            tsLocal: d.toLocaleString("sv-SE", { timeZoneName: "short" })
        };
    }

    function barInfo(barTime) {
        if (!barTime) return undefined;
        return {
            time: barTime,
            iso: new Date(barTime * 1000).toISOString()
        };
    }

    /** Strips undefined/null so records stay readable without losing shape. */
    function prune(obj) {
        if (obj === null || obj === undefined) return undefined;
        if (Array.isArray(obj)) return obj;
        if (typeof obj !== "object") return obj;
        const out = {};
        for (const [k, v] of Object.entries(obj)) {
            if (v === undefined || v === null) continue;
            const cleaned = typeof v === "object" && !Array.isArray(v) ? prune(v) : v;
            if (cleaned !== undefined && !(typeof cleaned === "object" && !Array.isArray(cleaned) && Object.keys(cleaned).length === 0)) {
                out[k] = cleaned;
            }
        }
        return out;
    }

    function write(event, payload) {
        seq += 1;
        logger.logTradeEvent(prune({
            seq,
            ...stamp(),
            event,
            strategy: key,
            market: {
                symbol: cfg.SYMBOL,
                productId: cfg.PRODUCT_ID,
                timeframe: cfg.TIMEFRAME
            },
            ...payload
        }));
    }

    /** Normalises a Delta/axios failure into something worth reading later. */
    function describeError(err) {
        const apiErr = err.response?.data?.error;
        return {
            code: apiErr?.code || err.code || "unknown",
            message: err.message,
            httpStatus: err.response?.status,
            context: apiErr?.context,
            apiResponse: err.response?.data
        };
    }

    /** Pulls the useful bits out of a Delta order response. */
    function describeOrder(res) {
        const r = res?.result || {};
        return {
            accepted: res?.success === true,
            orderId: r.id,
            state: r.state,
            avgFillPrice: r.average_fill_price !== undefined ? Number(r.average_fill_price) : undefined,
            filledSize: r.size !== undefined && r.unfilled_size !== undefined
                ? Number(r.size) - Number(r.unfilled_size)
                : undefined,
            unfilledSize: r.unfilled_size !== undefined ? Number(r.unfilled_size) : undefined,
            orderType: r.order_type,
            raw: res
        };
    }

    return {
        file: logger.file,

        /** A signal closed on a bar — logged whether or not it is acted on. */
        signal({ barTime, side, reason, box, price, action }) {
            write("signal", {
                bar: barInfo(barTime),
                side,
                price,
                action, // "entering" | "ignored_same_side" | "ignored_no_reverse" | "reversing"
                signal: { reason, box }
            });
        },

        /** About to send an order. Written BEFORE the request, so a crash
         *  mid-flight still leaves a record that we tried. */
        orderSubmit({ barTime, side, intent, request, plan }) {
            write("order_submit", {
                bar: barInfo(barTime),
                side,
                intent, // "entry" | "exit"
                plan,
                order: { submitted: true, request }
            });
        },

        entryFilled({ barTime, side, plan, response, signal }) {
            write("entry_filled", {
                bar: barInfo(barTime),
                side,
                plan,
                signal,
                order: describeOrder(response)
            });
        },

        entryRejected({ barTime, side, plan, error, signal }) {
            write("entry_rejected", {
                bar: barInfo(barTime),
                side,
                plan,
                signal,
                order: { submitted: true, accepted: false },
                error: describeError(error)
            });
        },

        exitFilled({ side, reason, entryPrice, exitPrice, size, stopLoss, target, pnl, response }) {
            write("exit_filled", {
                side,
                exit: { reason, entryPrice, exitPrice, size, stopLoss, target },
                pnl,
                order: describeOrder(response)
            });
        },

        exitRejected({ side, reason, entryPrice, exitPrice, size, error }) {
            write("exit_rejected", {
                side,
                exit: { reason, entryPrice, exitPrice, size },
                order: { submitted: true, accepted: false },
                warning: "Close order failed — the position may still be OPEN on the exchange. Check manually.",
                error: describeError(error)
            });
        },

        trailStop({ side, entryPrice, previousSL, newSL, level, price }) {
            write("trail_sl", {
                side,
                price,
                trail: { entryPrice, previousSL, newSL, rMultiple: level }
            });
        },

        tickError(err) {
            write("error", { error: describeError(err) });
        }
    };
}

/**
 * The trade plan attached to every entry record: exactly what the bot
 * intended, so a fill can be judged against it later.
 */
function buildPlan({ side, entryPrice, size, stopLoss, rrRatio, slMode, multiplier, exitMode }) {
    const riskPerContract = Math.abs(entryPrice - stopLoss);
    const target = exitMode === "fixed"
        ? (side === "buy"
            ? entryPrice + rrRatio * riskPerContract
            : entryPrice - rrRatio * riskPerContract)
        : undefined;

    return {
        entryPrice,
        size,
        stopLoss: round(stopLoss),
        target: target !== undefined ? round(target) : undefined,
        riskReward: exitMode === "fixed" ? `1:${rrRatio}` : "trailing",
        rrRatio: exitMode === "fixed" ? rrRatio : undefined,
        stopMode: slMode,
        exitMode,
        riskPerContract: round(riskPerContract),
        riskUsd: round(riskPerContract * size * multiplier),
        rewardUsd: target !== undefined
            ? round(Math.abs(target - entryPrice) * size * multiplier)
            : undefined,
        stopDistancePct: round((riskPerContract / entryPrice) * 100, 4)
    };
}

function round(n, dp = 2) {
    if (n === undefined || n === null || Number.isNaN(n)) return undefined;
    return Number(n.toFixed(dp));
}

module.exports = { createJournal, buildPlan, round };
