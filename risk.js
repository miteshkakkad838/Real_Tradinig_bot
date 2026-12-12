const fs = require("fs");
const path = require("path");
const defaultConfig = require("./config");

function roundToTick(price, tickSize) {
    if (!Number.isFinite(price) || price <= 0) return price;
    if (!Number.isFinite(tickSize) || tickSize <= 0) return price;
    const decimals = (tickSize.toString().split(".")[1] || "").length;
    const rounded = Math.round(price / tickSize) * tickSize;
    return Number(rounded.toFixed(decimals));
}

function isKillSwitchActive(cfg = defaultConfig, baseDir = __dirname) {
    if (cfg.KILL_SWITCH) return true;
    const fileName = cfg.KILL_SWITCH_FILE || "KILL_SWITCH";
    const fullPath = path.isAbsolute(fileName) ? fileName : path.join(baseDir, fileName);
    return fs.existsSync(fullPath);
}

function checkCircuitBreakers({ balance, state, cfg = defaultConfig, baseDir = __dirname }) {
    if (isKillSwitchActive(cfg, baseDir)) {
        return { ok: false, reason: "kill_switch_active" };
    }

    if (state && state.haltedReason) {
        return { ok: false, reason: state.haltedReason };
    }

    if (state && Number.isFinite(state.dailyStartBalance) && state.dailyStartBalance > 0) {
        const maxDailyLoss = state.dailyStartBalance * (cfg.DAILY_LOSS_LIMIT_PCT / 100);
        if (state.dailyRealizedPnl <= -maxDailyLoss) {
            return {
                ok: false,
                reason: "daily_loss_limit_reached",
                details: {
                    dailyRealizedPnl: state.dailyRealizedPnl,
                    maxDailyLoss
                }
            };
        }
    }

    if (state && Number.isFinite(state.peakEquity) && state.peakEquity > 0 && Number.isFinite(balance)) {
        const drawdownPct = ((state.peakEquity - balance) / state.peakEquity) * 100;
        if (drawdownPct >= cfg.MAX_DRAWDOWN_PCT) {
            return {
                ok: false,
                reason: "max_drawdown_reached",
                details: {
                    drawdownPct: Number(drawdownPct.toFixed(2)),
                    limitPct: cfg.MAX_DRAWDOWN_PCT
                }
            };
        }
    }

    return { ok: true };
}

function getDefaultContractValue(symbol) {
    if (symbol === "BTCUSD" || symbol === "XAUTUSD" || symbol === "PAXGUSD") {
        return 0.001;
    }
    return 0.01;
}

/**
 * Independent pre-trade risk gate and position sizing calculator.
 * Fails closed on invalid inputs, zero/missing balance, stale candles, or limit breaches.
 */
function evaluateTradeRisk({
    side,
    entryPrice,
    slPrice,
    balance,
    state,
    contractValue,
    tickSize = 0.01,
    candleTime = null,
    nowSec = Math.floor(Date.now() / 1000),
    activePositionCount = 0,
    leverage = null,
    cfg = defaultConfig,
    baseDir = __dirname
}) {
    if (side !== "buy" && side !== "sell") {
        return { allowed: false, reason: "invalid_side" };
    }

    const breaker = checkCircuitBreakers({ balance, state, cfg, baseDir });
    if (!breaker.ok) {
        return { allowed: false, reason: breaker.reason, details: breaker.details };
    }

    if (Number.isInteger(cfg.MAX_OPEN_POSITIONS) && activePositionCount >= cfg.MAX_OPEN_POSITIONS) {
        return {
            allowed: false,
            reason: "max_open_positions_reached",
            details: { activePositionCount, maxOpenPositions: cfg.MAX_OPEN_POSITIONS }
        };
    }

    if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(slPrice) || slPrice <= 0) {
        return { allowed: false, reason: "invalid_price_or_sl" };
    }

    if (side === "buy" && slPrice >= entryPrice) {
        return { allowed: false, reason: "invalid_buy_sl_above_entry" };
    }
    if (side === "sell" && slPrice <= entryPrice) {
        return { allowed: false, reason: "invalid_sell_sl_below_entry" };
    }

    const slDistance = Math.abs(entryPrice - slPrice);
    if (!Number.isFinite(slDistance) || slDistance <= 0) {
        return { allowed: false, reason: "zero_stop_distance" };
    }

    if (leverage !== null && leverage !== undefined) {
        if (!Number.isFinite(leverage) || leverage <= 0) {
            return { allowed: false, reason: "invalid_leverage" };
        }
        const maxLev = cfg.MAX_LEVERAGE ?? 25;
        if (leverage > maxLev) {
            return {
                allowed: false,
                reason: "leverage_exceeds_max",
                details: { leverage, maxLeverage: maxLev }
            };
        }
        const slDistancePct = (slDistance / entryPrice) * 100;
        const isolatedMarginPct = 100 / leverage;
        const maxRatio = cfg.MAX_SL_TO_MARGIN_RATIO ?? 0.5;
        const maxSafeSlPct = isolatedMarginPct * maxRatio;
        if (slDistancePct > maxSafeSlPct) {
            return {
                allowed: false,
                reason: "sl_too_close_to_liquidation",
                details: {
                    slDistancePct: Number(slDistancePct.toFixed(3)),
                    maxSafeSlPct: Number(maxSafeSlPct.toFixed(3)),
                    leverage
                }
            };
        }
    }

    if (candleTime !== null && candleTime !== undefined) {
        const resSec = (cfg.SUPPORTED_RESOLUTIONS || defaultConfig.SUPPORTED_RESOLUTIONS)[cfg.TIMEFRAME];
        if (!resSec) {
            return { allowed: false, reason: "unsupported_timeframe" };
        }
        const maxAgeSec = resSec * (cfg.MAX_CANDLE_AGE_MULTIPLIER || 2.5);
        if (nowSec - Number(candleTime) > maxAgeSec) {
            return {
                allowed: false,
                reason: "stale_market_data",
                details: { ageSec: nowSec - Number(candleTime), maxAgeSec }
            };
        }
    }

    if (!Number.isFinite(balance) || balance <= 0) {
        return { allowed: false, reason: "insufficient_or_invalid_balance" };
    }

    const multiplier = Number.isFinite(contractValue) && contractValue > 0
        ? contractValue
        : getDefaultContractValue(cfg.SYMBOL);

    const notionalPerContract = entryPrice * multiplier;
    const useMarginMode = cfg.MARGIN_SIZING_MODE === "margin" && Number.isFinite(leverage) && leverage > 0;
    const effectiveLev = useMarginMode ? leverage : 1;
    const maxNotionalByMarginPct = balance * (cfg.MAX_MARGIN_PCT / 100) * effectiveLev;
    const maxNotionalByEffLev = (useMarginMode && Number.isFinite(cfg.MAX_EFFECTIVE_LEVERAGE) && cfg.MAX_EFFECTIVE_LEVERAGE > 0)
        ? balance * cfg.MAX_EFFECTIVE_LEVERAGE
        : Infinity;
    const maxMarginNotional = Math.min(maxNotionalByMarginPct, maxNotionalByEffLev);
    const maxSizeByMargin = Math.floor(maxMarginNotional / notionalPerContract);
    const maxSizeByNotional = Math.floor((cfg.MAX_NOTIONAL_USD || Infinity) / notionalPerContract);

    let targetSize;
    if (cfg.SIZING_MODE === "fixed") {
        targetSize = Math.floor(cfg.FIXED_SIZE);
    } else {
        const riskBudgetUsd = balance * (cfg.RISK_PER_TRADE_PCT / 100);
        const riskPerContract = slDistance * multiplier;
        const sizeByRisk = Math.floor(riskBudgetUsd / riskPerContract);
        targetSize = Math.min(sizeByRisk, maxSizeByMargin);
    }

    const cappedSize = Math.min(targetSize, maxSizeByMargin, maxSizeByNotional, cfg.MAX_ORDER_SIZE);

    if (!Number.isInteger(cappedSize) || cappedSize < 1) {
        return {
            allowed: false,
            reason: "calculated_size_below_minimum",
            details: {
                targetSize,
                maxSizeByMargin,
                maxSizeByNotional,
                balance
            }
        };
    }

    const notionalUsd = cappedSize * notionalPerContract;
    const marginUsd = notionalUsd / effectiveLev;
    const marginPctUsed = (marginUsd / balance) * 100;
    if (marginPctUsed > cfg.MAX_MARGIN_PCT + 1e-9) {
        return {
            allowed: false,
            reason: "exceeds_max_margin_pct",
            details: { marginPctUsed, limit: cfg.MAX_MARGIN_PCT }
        };
    }

    const roundedSl = roundToTick(slPrice, tickSize);
    const riskPerUnit = Math.abs(entryPrice - roundedSl);
    if (riskPerUnit <= 0) {
        return { allowed: false, reason: "rounded_sl_zero_distance" };
    }

    const rawTp = side === "buy"
        ? entryPrice + (cfg.FIXED_RR_RATIO * riskPerUnit)
        : entryPrice - (cfg.FIXED_RR_RATIO * riskPerUnit);
    const roundedTp = roundToTick(rawTp, tickSize);

    return {
        allowed: true,
        size: cappedSize,
        slPrice: roundedSl,
        tpPrice: roundedTp,
        notionalUsd: Number(notionalUsd.toFixed(4)),
        marginUsd: Number(marginUsd.toFixed(4)),
        maxLossUsd: Number((cappedSize * riskPerUnit * multiplier).toFixed(4)),
        marginPctUsed: Number(marginPctUsed.toFixed(2)),
        contractValue: multiplier
    };
}

module.exports = {
    roundToTick,
    isKillSwitchActive,
    checkCircuitBreakers,
    getDefaultContractValue,
    evaluateTradeRisk
};
