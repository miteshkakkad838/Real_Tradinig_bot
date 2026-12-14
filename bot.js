const fs = require("fs");
const path = require("path");
const defaultConfig = require("./config");
const defaultApi = require("./api");
const defaultStateMgr = require("./state");
const defaultRisk = require("./risk");
const defaultStrategy = require("./strategy");
const defaultNotifier = require("./notifier");
const { createControlServer } = require("./controlServer");

function createBot(deps = {}) {
    const cfg = deps.config || defaultConfig;
    const api = deps.api || defaultApi;
    const stateMgr = deps.stateMgr || defaultStateMgr;
    const risk = deps.risk || defaultRisk;
    const strategy = deps.strategy || defaultStrategy;
    const notifier = deps.notifier || defaultNotifier;
    const nowFn = deps.nowFn || (() => Date.now());
    const baseDir = deps.baseDir || __dirname;

    const symbols = Array.isArray(cfg.SYMBOLS) && cfg.SYMBOLS.length > 0
        ? cfg.SYMBOLS
        : [cfg.SYMBOL];
    const primarySymbol = symbols[0];

    const stateFile = deps.stateFile || (cfg.DRY_RUN
        ? stateMgr.DEFAULT_DRY_RUN_STATE_FILE
        : stateMgr.DEFAULT_STATE_FILE);

    const historyFile = deps.historyFile || path.join(
        baseDir,
        cfg.DRY_RUN ? "dry_run_history.json" : "trade_history.json"
    );

    let isRunning = false;
    let isShuttingDown = false;
    let intervalHandle = null;
    let controlApiHandle = null;
    const verifiedProducts = new Set();

    const productSpecs = new Map();
    for (const sym of symbols) {
        productSpecs.set(sym, {
            id: sym === cfg.SYMBOL ? cfg.PRODUCT_ID : null,
            symbol: sym,
            contractValue: risk.getDefaultContractValue(sym),
            tickSize: sym === "ETHUSD" ? 0.05 : 0.01
        });
    }

    function getSymConfig(symbol) {
        if (typeof cfg.getSymbolConfig === "function") {
            return cfg.getSymbolConfig(symbol, cfg);
        }
        const overrides = (cfg.SYMBOL_CONFIGS && cfg.SYMBOL_CONFIGS[symbol]) || {};
        return { ...cfg, ...overrides, SYMBOL: symbol };
    }

    function getSpec(symbol) {
        return productSpecs.get(symbol) || {
            id: cfg.PRODUCT_ID,
            symbol,
            contractValue: risk.getDefaultContractValue(symbol),
            tickSize: 0.01
        };
    }

    function getBotMode(state = null) {
        const current = state || stateMgr.loadState(stateFile, cfg.DRY_RUN_INITIAL_BALANCE, primarySymbol);
        if (current.botMode === "signals_only" || current.botMode === "auto_trade") {
            return current.botMode;
        }
        return cfg.BOT_MODE === "signals_only" ? "signals_only" : "auto_trade";
    }

    function buildSignalLevels(symbol, evalResult) {
        const spec = getSpec(symbol);
        const sl = risk.roundToTick(evalResult.slPrice, spec.tickSize);
        const riskDist = Math.abs(evalResult.price - sl);
        const ctc = risk.roundToTick(
            evalResult.signal === "buy" ? evalResult.price + riskDist : evalResult.price - riskDist,
            spec.tickSize
        );
        const rr2 = risk.roundToTick(
            evalResult.signal === "buy" ? evalResult.price + 2 * riskDist : evalResult.price - 2 * riskDist,
            spec.tickSize
        );
        return { sl, ctc, rr2 };
    }

    function readHistorySafe() {
        try {
            if (!fs.existsSync(historyFile)) return [];
            return JSON.parse(fs.readFileSync(historyFile, "utf8") || "[]");
        } catch (_) {
            return [];
        }
    }

    function logTradeEvent(event) {
        try {
            let history = [];
            if (fs.existsSync(historyFile)) {
                const fileData = fs.readFileSync(historyFile, "utf8");
                history = JSON.parse(fileData || "[]");
            }
            history.push({
                timestamp: new Date(nowFn()).toISOString(),
                dryRun: Boolean(cfg.DRY_RUN),
                env: cfg.ENV,
                ...event
            });
            stateMgr.atomicWriteJson(historyFile, history);
        } catch (err) {
            console.error("Error writing trade history log:", err.message);
        }
    }

    async function getWalletSnapshot(state) {
        if (cfg.DRY_RUN) {
            const totalBalance = Number.isFinite(state.dryRunBalance) ? state.dryRunBalance : cfg.DRY_RUN_INITIAL_BALANCE;
            const reserved = Object.values(state.positions || {}).reduce(
                (sum, p) => sum + (p && p.isActive ? (p.marginReserved ?? p.notionalReserved ?? 0) : 0),
                0
            );
            return {
                totalBalance,
                availableBalance: Math.max(0, totalBalance - reserved)
            };
        }
        if (typeof api.getWalletSummary === "function") {
            return api.getWalletSummary(cfg);
        }
        const availableBalance = await api.getWalletBalance(cfg);
        return { totalBalance: availableBalance, availableBalance };
    }

    function syncEquityCounters(state, balance) {
        if (!Number.isFinite(balance) || balance <= 0) return state;
        const updates = {};
        if (!Number.isFinite(state.dailyStartBalance) || state.dailyStartBalance === null) {
            updates.dailyStartBalance = balance;
        }
        if (!Number.isFinite(state.peakEquity) || state.peakEquity === null || balance > state.peakEquity) {
            updates.peakEquity = balance;
        }
        if (Object.keys(updates).length > 0) {
            return stateMgr.updateState(updates, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
        }
        return state;
    }

    function recordRealizedPnl(symbol, side, entryPrice, exitPrice, size) {
        const multiplier = getSpec(symbol).contractValue || risk.getDefaultContractValue(symbol);
        const pnl = side === "buy"
            ? size * (exitPrice - entryPrice) * multiplier
            : size * (entryPrice - exitPrice) * multiplier;

        const state = stateMgr.loadState(stateFile, cfg.DRY_RUN_INITIAL_BALANCE, primarySymbol);
        const newDailyPnl = (state.dailyRealizedPnl || 0) + pnl;
        const updates = { dailyRealizedPnl: newDailyPnl };

        if (cfg.DRY_RUN) {
            const currentBal = Number.isFinite(state.dryRunBalance) ? state.dryRunBalance : cfg.DRY_RUN_INITIAL_BALANCE;
            const nextBal = Math.max(0, currentBal + pnl);
            updates.dryRunBalance = nextBal;
            if (!state.peakEquity || nextBal > state.peakEquity) {
                updates.peakEquity = nextBal;
            }
        }

        stateMgr.updateState(updates, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
        return pnl;
    }

    async function reconcileExchangePosition(symbol = primarySymbol) {
        let state = stateMgr.loadState(stateFile, cfg.DRY_RUN_INITIAL_BALANCE, primarySymbol);
        let symState = stateMgr.getSymbolState(state, symbol);
        if (cfg.DRY_RUN) return { state, symState };

        const symCfg = getSymConfig(symbol);
        const allowManual = symCfg.ALLOW_MANUAL_POSITIONS !== false;
        if (allowManual && (state.haltedReason === "unexpected_exchange_position" || state.haltedReason === "position_size_mismatch")) {
            state = stateMgr.updateState({ haltedReason: null }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
            symState = stateMgr.getSymbolState(state, symbol);
        }
        const spec = getSpec(symbol);
        const productId = spec.id || cfg.PRODUCT_ID;
        const positions = await api.getPositions(productId, cfg);
        const matching = positions.find(p => Number(p.product_id) === productId) || positions[0];
        const exchangeSize = matching ? Math.abs(Number(matching.size || 0)) : 0;
        const rawSize = matching ? Number(matching.size || 0) : 0;
        const exchangeSide = rawSize > 0 ? "buy" : rawSize < 0 ? "sell" : null;

        if (symState.isActive && exchangeSize === 0) {
            let exitPrice = null;
            let pnl = null;
            let slAlreadyFilled = false;

            if (symState.slOrderId && typeof api.getOrder === "function") {
                try {
                    const slOrd = await api.getOrder(symState.slOrderId, cfg);
                    if (slOrd && slOrd.state === "closed" && slOrd.average_fill_price) {
                        exitPrice = parseFloat(slOrd.average_fill_price);
                        if (Number.isFinite(exitPrice)) {
                            pnl = Number(recordRealizedPnl(symbol, symState.side, symState.entryPrice, exitPrice, symState.size).toFixed(4));
                            slAlreadyFilled = true;
                        }
                    }
                } catch (_) {
                    // Best-effort SL fill lookup
                }
            }

            if (symState.slOrderId && !slAlreadyFilled) {
                try {
                    await api.cancelOrder(symState.slOrderId, productId, cfg);
                } catch (_) {
                    // Stop order may already be filled or cancelled
                }
            }

            if (exitPrice !== null) {
                notifier.sendAlert(`[${symbol}] Position closed externally (${symState.side.toUpperCase()} x${symState.size}) | Entry: ${symState.entryPrice} -> Exit: ${exitPrice} | PnL: $${pnl}`);
            } else {
                notifier.sendAlert(`[${symbol}] Local state was active, but exchange position is flat. Reconciling to flat.`);
            }

            logTradeEvent({
                type: "reconciled_external_close",
                symbol,
                side: symState.side,
                entryPrice: symState.entryPrice,
                ...(exitPrice !== null ? { exitPrice, pnl } : {}),
                size: symState.size
            });
            const nextState = stateMgr.clearSymbolPosition(symbol, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
            return { state: nextState, symState: stateMgr.getSymbolState(nextState, symbol) };
        }

        if (!symState.isActive && exchangeSize > 0) {
            if (allowManual) {
                if (!symState.manualOverride || symState.manualSide !== exchangeSide || symState.manualSize !== exchangeSize) {
                    notifier.sendAlert(`[${symbol}] Manual ${exchangeSide.toUpperCase()} position (${exchangeSize}) detected on exchange. Pausing auto-trading on ${symbol} until closed.`);
                    logTradeEvent({
                        type: "manual_position_detected",
                        symbol,
                        exchangeSide,
                        exchangeSize
                    });
                    const nextState = stateMgr.updateSymbolState(symbol, {
                        manualOverride: true,
                        manualSide: exchangeSide,
                        manualSize: exchangeSize
                    }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
                    return { state: nextState, symState: stateMgr.getSymbolState(nextState, symbol) };
                }
                return { state, symState };
            }

            const msg = `[${symbol}] Unexpected open ${exchangeSide} position (${exchangeSize}) on exchange not tracked locally. Halting new entries.`;
            notifier.sendAlert(msg);
            logTradeEvent({
                type: "reconcile_mismatch",
                symbol,
                exchangeSide,
                exchangeSize
            });
            const nextState = stateMgr.updateState({ haltedReason: "unexpected_exchange_position" }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
            return { state: nextState, symState: stateMgr.getSymbolState(nextState, symbol) };
        }

        if (!symState.isActive && symState.manualOverride && exchangeSize === 0) {
            notifier.sendAlert(`[${symbol}] Manual position closed on exchange. Resuming auto-trading on ${symbol}.`);
            logTradeEvent({
                type: "manual_position_cleared",
                symbol,
                previousSide: symState.manualSide,
                previousSize: symState.manualSize
            });
            const nextState = stateMgr.updateSymbolState(symbol, {
                manualOverride: false,
                manualSide: null,
                manualSize: 0
            }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
            return { state: nextState, symState: stateMgr.getSymbolState(nextState, symbol) };
        }

        if (symState.isActive && (exchangeSide !== symState.side || exchangeSize !== symState.size)) {
            if (allowManual) {
                notifier.sendAlert(`[${symbol}] Manual position change detected (bot ${symState.side} ${symState.size} -> exchange ${exchangeSide} ${exchangeSize}). Handing ${symbol} over to manual control until closed.`);
                logTradeEvent({
                    type: "manual_override_on_mismatch",
                    symbol,
                    localSide: symState.side,
                    localSize: symState.size,
                    exchangeSide,
                    exchangeSize
                });
                const nextState = stateMgr.updateSymbolState(symbol, {
                    isActive: false,
                    side: null,
                    entryPrice: 0,
                    initialSL: 0,
                    currentSL: 0,
                    size: 0,
                    takeProfitLevel: 0,
                    entryOrderId: null,
                    slOrderId: null,
                    clientOrderId: null,
                    notionalReserved: 0,
                    marginReserved: 0,
                    manualOverride: true,
                    manualSide: exchangeSide,
                    manualSize: exchangeSize
                }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
                return { state: nextState, symState: stateMgr.getSymbolState(nextState, symbol) };
            }

            const msg = `[${symbol}] Position mismatch: local ${symState.side} ${symState.size} vs exchange ${exchangeSide} ${exchangeSize}. Halting new entries.`;
            notifier.sendAlert(msg);
            logTradeEvent({
                type: "reconcile_size_mismatch",
                symbol,
                localSide: symState.side,
                localSize: symState.size,
                exchangeSide,
                exchangeSize
            });
            const nextState = stateMgr.updateState({ haltedReason: "position_size_mismatch" }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
            return { state: nextState, symState: stateMgr.getSymbolState(nextState, symbol) };
        }

        return { state, symState };
    }

    async function closeActivePosition(symState, exitPrice, reasonType, symbol = primarySymbol) {
        const closeSide = symState.side === "buy" ? "sell" : "buy";
        let actualExitPrice = exitPrice;
        const productId = getSpec(symbol).id || cfg.PRODUCT_ID;

        if (!cfg.DRY_RUN) {
            if (symState.slOrderId) {
                try {
                    await api.cancelOrder(symState.slOrderId, productId, cfg);
                } catch (err) {
                    console.warn(`[${symbol}] Could not cancel existing SL order before close:`, err.message);
                }
            }

            const orderRes = await api.placeOrder(
                productId,
                closeSide,
                symState.size,
                "market_order",
                {
                    reduce_only: true,
                    client_order_id: (api.generateClientOrderId || defaultApi.generateClientOrderId)("close")
                },
                cfg
            );

            if (orderRes.averageFillPrice) {
                actualExitPrice = orderRes.averageFillPrice;
            }
        }

        const pnl = recordRealizedPnl(symbol, symState.side, symState.entryPrice, actualExitPrice, symState.size);
        stateMgr.clearSymbolPosition(symbol, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
        logTradeEvent({
            type: cfg.DRY_RUN ? `dry_run_${reasonType}` : reasonType,
            symbol,
            side: symState.side,
            entryPrice: symState.entryPrice,
            exitPrice: actualExitPrice,
            size: symState.size,
            pnl: Number(pnl.toFixed(4))
        });
        notifier.sendAlert(`[${symbol}] Closed ${symState.side.toUpperCase()} x${symState.size} (${reasonType}) | Entry: ${symState.entryPrice} -> Exit: ${actualExitPrice} | PnL: $${pnl.toFixed(4)}`);

        return { actualExitPrice, pnl };
    }

    async function manageOpenPositions(symbol = primarySymbol) {
        const { symState } = await reconcileExchangePosition(symbol);
        if (!symState.isActive) return;

        const symCfg = getSymConfig(symbol);
        const spec = getSpec(symbol);
        const productId = spec.id || cfg.PRODUCT_ID;
        const candles = await api.getCandles(symbol, "1m", 3, cfg);
        const sorted = strategy.sortAndDedupeCandles(candles);
        if (sorted.length === 0) return;

        const latest = sorted[sorted.length - 1];
        const currPrice = latest.close;
        const barHigh = latest.high;
        const barLow = latest.low;

        console.log(
            `[${symbol} POS ${symState.side.toUpperCase()} x${symState.size}] Entry: ${symState.entryPrice} | ` +
            `1m Close: ${currPrice} (H:${barHigh} L:${barLow}) | Current SL: ${symState.currentSL}`
        );

        const slHit = (symState.side === "buy" && barLow <= symState.currentSL) ||
                      (symState.side === "sell" && barHigh >= symState.currentSL);

        if (slHit) {
            const triggerPrice = symState.currentSL;
            notifier.sendAlert(`[${symbol}] Stop Loss hit for ${symState.side.toUpperCase()} position at ${triggerPrice}`);
            await closeActivePosition(symState, triggerPrice, "close_sl", symbol);
            return;
        }

        const riskDist = Math.abs(symState.entryPrice - symState.initialSL);
        if (!Number.isFinite(riskDist) || riskDist <= 0) {
            notifier.sendAlert(`[${symbol}] Invalid risk distance in active state; skipping TP/trailing update.`);
            return;
        }

        if (symCfg.EXIT_MODE === "fixed") {
            const tpPrice = symState.side === "buy"
                ? symState.entryPrice + (symCfg.FIXED_RR_RATIO * riskDist)
                : symState.entryPrice - (symCfg.FIXED_RR_RATIO * riskDist);

            const tpHit = (symState.side === "buy" && barHigh >= tpPrice) ||
                          (symState.side === "sell" && barLow <= tpPrice);

            if (tpHit) {
                notifier.sendAlert(`[${symbol}] Take Profit hit for ${symState.side.toUpperCase()} position at ${tpPrice.toFixed(2)}`);
                await closeActivePosition(symState, tpPrice, "close_tp", symbol);
            }
            return;
        }

        const favorablePrice = symState.side === "buy" ? Math.max(currPrice, barHigh) : Math.min(currPrice, barLow);
        const profitR = symState.side === "buy"
            ? (favorablePrice - symState.entryPrice) / riskDist
            : (symState.entryPrice - favorablePrice) / riskDist;
        const targetLevel = Math.floor(profitR);
        const startR = symCfg.TRAILING_START_R ?? 1;

        if (targetLevel >= startR && targetLevel > symState.takeProfitLevel) {
            const rawNewSL = symState.side === "buy"
                ? symState.entryPrice + (targetLevel - 1) * riskDist
                : symState.entryPrice - (targetLevel - 1) * riskDist;
            const newSL = risk.roundToTick(rawNewSL, spec.tickSize);

            const milestoneLabel = targetLevel === 1 ? "CTC (Breakeven 1:1)" : `${targetLevel}R (SL locked at +${targetLevel - 1}R)`;
            notifier.sendAlert(`[${symbol}] Trailing SL moved to ${newSL} (${milestoneLabel})`);
            let updatedSlOrderId = symState.slOrderId;
            if (!cfg.DRY_RUN && symCfg.ENABLE_EXCHANGE_SL) {
                try {
                    if (symState.slOrderId) {
                        await api.cancelOrder(symState.slOrderId, productId, cfg);
                    }
                    const slSide = symState.side === "buy" ? "sell" : "buy";
                    const newSlRes = await api.placeStopOrder(productId, slSide, symState.size, newSL, {}, cfg);
                    updatedSlOrderId = newSlRes.id;
                } catch (slErr) {
                    notifier.sendAlert(`[${symbol}] Failed to update exchange trailing SL (${slErr.message}).`);
                }
            }
            stateMgr.updateSymbolState(symbol, {
                currentSL: newSL,
                takeProfitLevel: targetLevel,
                slOrderId: updatedSlOrderId
            }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
        }
    }

    async function executeTrade(side, price, slPrice, signalName, candleTime, symbol = primarySymbol) {
        let state = stateMgr.loadState(stateFile, cfg.DRY_RUN_INITIAL_BALANCE, primarySymbol);
        if (getBotMode(state) === "signals_only") {
            return false;
        }
        const symCfg = getSymConfig(symbol);
        const spec = getSpec(symbol);
        const productId = spec.id || cfg.PRODUCT_ID;

        let wallet;
        try {
            wallet = await getWalletSnapshot(state);
        } catch (err) {
            notifier.sendAlert(`[${symbol}] Blocked ${side} entry: failed to fetch balance (${err.message})`);
            logTradeEvent({ type: "entry_blocked", symbol, side, reason: "balance_fetch_failed", error: err.message });
            return false;
        }

        state = syncEquityCounters(state, wallet.totalBalance);
        const activePositionCount = stateMgr.countActivePositions(state, symbol);

        let leverage = cfg.DRY_RUN ? (symCfg.DEFAULT_DRY_RUN_LEVERAGE ?? 10) : null;
        if (!cfg.DRY_RUN && typeof api.getProductLeverage === "function") {
            try {
                leverage = await api.getProductLeverage(productId, cfg);
            } catch (levErr) {
                notifier.sendAlert(`[${symbol}] Blocked ${side} entry: failed to verify leverage (${levErr.message})`);
                logTradeEvent({ type: "entry_blocked", symbol, side, reason: "leverage_fetch_failed", error: levErr.message });
                return false;
            }
        }

        // Evaluate drawdown against total account equity, and size from remaining available balance
        const equityCheck = risk.checkCircuitBreakers({
            balance: wallet.totalBalance,
            state,
            cfg: symCfg,
            baseDir
        });
        const decision = equityCheck.ok
            ? risk.evaluateTradeRisk({
                side,
                entryPrice: price,
                slPrice,
                balance: wallet.availableBalance,
                state: { ...state, peakEquity: null },
                contractValue: spec.contractValue,
                tickSize: spec.tickSize,
                candleTime,
                nowSec: Math.floor(nowFn() / 1000),
                activePositionCount,
                leverage,
                cfg: symCfg,
                baseDir
            })
            : { allowed: false, reason: equityCheck.reason, details: equityCheck.details };

        if (!decision.allowed) {
            notifier.sendAlert(`[${symbol}] Risk gate blocked ${side.toUpperCase()} (${signalName}): ${decision.reason}`);
            logTradeEvent({
                type: "entry_blocked",
                symbol,
                side,
                price,
                signal: signalName,
                reason: decision.reason,
                details: decision.details || null
            });
            return false;
        }

        if (cfg.DRY_RUN) {
            notifier.sendAlert(`[DRY RUN][${symbol}] Simulated ${side.toUpperCase()} ${decision.size} @ ${price} | SL ${decision.slPrice} | TP ${decision.tpPrice} (${decision.marginPctUsed}% of avail)`);
            stateMgr.updateSymbolState(symbol, {
                isActive: true,
                side,
                entryPrice: price,
                initialSL: decision.slPrice,
                currentSL: decision.slPrice,
                size: decision.size,
                takeProfitLevel: 0,
                entryOrderId: `dry_${symbol}_${nowFn()}`,
                slOrderId: null,
                clientOrderId: `dry_${symbol}_${nowFn()}`,
                notionalReserved: decision.notionalUsd,
                marginReserved: decision.marginUsd
            }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);

            logTradeEvent({
                type: "dry_run_entry",
                symbol,
                side,
                price,
                size: decision.size,
                sl: decision.slPrice,
                tp: decision.tpPrice,
                signal: signalName,
                marginUsd: decision.marginUsd,
                marginPctUsed: decision.marginPctUsed
            });
            return true;
        }

        const clientOrderId = (api.generateClientOrderId || defaultApi.generateClientOrderId)(`en_${symbol.slice(0, 4)}`);
        try {
            const orderRes = await api.placeOrder(
                productId,
                side,
                decision.size,
                "market_order",
                { client_order_id: clientOrderId },
                cfg
            );

            let verifiedOrder = orderRes;
            if (orderRes.id && !orderRes.averageFillPrice) {
                try {
                    const fetched = await api.getOrder(orderRes.id, cfg);
                    if (fetched && fetched.average_fill_price) {
                        verifiedOrder = {
                            ...orderRes,
                            state: fetched.state,
                            averageFillPrice: parseFloat(fetched.average_fill_price),
                            unfilledSize: fetched.unfilled_size !== undefined ? Number(fetched.unfilled_size) : orderRes.unfilledSize
                        };
                    }
                } catch (_) {
                    // Use initial order response if follow-up query fails
                }
            }

            if (verifiedOrder.state === "cancelled" || verifiedOrder.state === "rejected") {
                throw new Error(`Order ${verifiedOrder.id} ended in state ${verifiedOrder.state}`);
            }

            const fillPrice = verifiedOrder.averageFillPrice || price;
            let slOrderId = null;
            if (symCfg.ENABLE_EXCHANGE_SL) {
                try {
                    const slSide = side === "buy" ? "sell" : "buy";
                    const slRes = await api.placeStopOrder(productId, slSide, decision.size, decision.slPrice, {}, cfg);
                    slOrderId = slRes.id;
                } catch (slErr) {
                    notifier.sendAlert(`CRITICAL [${symbol}]: Entry filled without exchange SL (${slErr.message}).`);
                }
            }

            stateMgr.updateSymbolState(symbol, {
                isActive: true,
                side,
                entryPrice: fillPrice,
                initialSL: decision.slPrice,
                currentSL: decision.slPrice,
                size: decision.size,
                takeProfitLevel: 0,
                entryOrderId: verifiedOrder.id,
                slOrderId,
                clientOrderId,
                notionalReserved: decision.notionalUsd,
                marginReserved: decision.marginUsd
            }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);

            logTradeEvent({
                type: "entry_success",
                symbol,
                side,
                price: fillPrice,
                size: decision.size,
                sl: decision.slPrice,
                tp: decision.tpPrice,
                orderId: verifiedOrder.id,
                slOrderId,
                clientOrderId,
                signal: signalName,
                marginUsd: decision.marginUsd,
                marginPctUsed: decision.marginPctUsed
            });
            notifier.sendAlert(`[${symbol}] Opened ${side.toUpperCase()} x${decision.size} @ ${fillPrice} | SL: ${decision.slPrice} | Margin: $${decision.marginUsd} (${decision.marginPctUsed}%) | Signal: ${signalName}`);
            return true;
        } catch (err) {
            notifier.sendAlert(`[${symbol}] Failed to place ${side} order: ${err.message}`);
            logTradeEvent({
                type: "entry_error",
                symbol,
                side,
                price,
                size: decision.size,
                sl: decision.slPrice,
                clientOrderId,
                signal: signalName,
                error: err.message
            });
            return false;
        }
    }

    async function checkEntrySignals(symbol = primarySymbol) {
        const symCfg = getSymConfig(symbol);
        const resSeconds = symCfg.SUPPORTED_RESOLUTIONS[symCfg.TIMEFRAME];
        const rawCandles = await api.getCandles(symbol, symCfg.TIMEFRAME, symCfg.CANDLE_LIMIT, cfg);
        const { closedCandles } = strategy.getClosedCandles(rawCandles, resSeconds, Math.floor(nowFn() / 1000));

        const minNeeded = Math.max(symCfg.EMA_MACRO_PERIOD, symCfg.VOLUME_SMA_PERIOD, symCfg.ATR_PERIOD, symCfg.RSI_PERIOD) + 10;
        if (closedCandles.length < minNeeded) {
            console.log(`[${symbol}] Not enough closed candles (${closedCandles.length}/${minNeeded}).`);
            return;
        }

        const latestClosed = closedCandles[closedCandles.length - 1];
        const state = stateMgr.loadState(stateFile, cfg.DRY_RUN_INITIAL_BALANCE, primarySymbol);
        const symState = stateMgr.getSymbolState(state, symbol);
        if (symState.lastProcessedCandleTime && latestClosed.time <= symState.lastProcessedCandleTime) {
            return;
        }

        const { aligned } = strategy.computeIndicatorSeries(closedCandles, symCfg);
        const evalResult = strategy.evaluateSignalAtIndex(aligned, aligned.length - 1, symCfg);
        stateMgr.updateSymbolState(symbol, { lastProcessedCandleTime: latestClosed.time }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);

        if (evalResult && evalResult.diagnostics) {
            const d = evalResult.diagnostics;
            const barIso = new Date(d.candleTime * 1000).toISOString();
            const volMark = symCfg.USE_VOLUME_FILTER === false ? "OFF" : (d.isHighVolume ? "OK" : "LOW");
            console.log(
                `[${barIso}] Scan ${symbol} ${symCfg.TIMEFRAME} | Close: $${d.price} | ` +
                `EMA9: ${d.emaShort.toFixed(2)} | EMA21: ${d.emaLong.toFixed(2)} | ` +
                `RSI: ${d.rsi.toFixed(1)} | ATR: ${d.atr.toFixed(2)} | ` +
                `Vol: ${d.volume.toFixed(0)}/${d.volSma.toFixed(0)} (${volMark}) | ` +
                `Signal: ${evalResult.rawSignal ? `${evalResult.signalName} -> ${evalResult.signal ? "VALID" : "FILTERED"}` : "None"}`
            );
            if (evalResult.rawSignal && !evalResult.signal) {
                const blockedBy = [];
                if (!d.isHighVolume) blockedBy.push("volume");
                if (evalResult.rawSignal === "buy" && !d.isSlopeUp) blockedBy.push("slopeUp");
                if (evalResult.rawSignal === "sell" && !d.isSlopeDown) blockedBy.push("slopeDown");
                if (evalResult.rawSignal === "buy" && !d.isRsiValidBuy) blockedBy.push("rsiOverbought");
                if (evalResult.rawSignal === "sell" && !d.isRsiValidSell) blockedBy.push("rsiOversold");
                if (evalResult.rawSignal === "buy" && !d.isMacroValidBuy) blockedBy.push("macro200");
                if (evalResult.rawSignal === "sell" && !d.isMacroValidSell) blockedBy.push("macro200");
                console.log(`   -> Filtered out by: ${blockedBy.join(", ")}`);
            }
        }

        if (!evalResult || !evalResult.signal) {
            return;
        }

        const latestState = stateMgr.loadState(stateFile, cfg.DRY_RUN_INITIAL_BALANCE, primarySymbol);
        const activeMode = getBotMode(latestState);
        const levels = buildSignalLevels(symbol, evalResult);
        logTradeEvent({
            type: "signal_detected",
            symbol,
            side: evalResult.signal,
            signal: evalResult.signalName,
            mode: activeMode,
            price: evalResult.price,
            sl: levels.sl,
            ctc: levels.ctc,
            rr2: levels.rr2,
            candleTime: evalResult.candleTime
        });
        notifier.sendAlert(
            `SIGNAL [${symbol} ${symCfg.TIMEFRAME}] ${evalResult.signal.toUpperCase()} (${evalResult.signalName}) | ` +
            `Entry: ${evalResult.price} | SL: ${levels.sl} | 1:1 CTC: ${levels.ctc} | 1:2: ${levels.rr2}`
        );

        if (activeMode === "signals_only") {
            console.log(`[${symbol}] Mode=signals_only: Telegram signal sent without placing order.`);
            return;
        }

        const activeSymState = stateMgr.getSymbolState(latestState, symbol);
        if (activeSymState.manualOverride) {
            console.log(`[${symbol}] Manual ${String(activeSymState.manualSide || "").toUpperCase()} position active (x${activeSymState.manualSize}); skipping auto ${evalResult.signal.toUpperCase()} entry.`);
            return;
        }
        if (activeSymState.isActive && activeSymState.side === evalResult.signal) {
            console.log(`[${symbol}] Already in a ${evalResult.signal.toUpperCase()} position, ignoring.`);
            return;
        }

        if (activeSymState.isActive && activeSymState.side !== evalResult.signal) {
            console.log(`[${symbol}] Closing existing ${activeSymState.side.toUpperCase()} position due to ${evalResult.signalName} reversal...`);
            try {
                await closeActivePosition(activeSymState, evalResult.price, "close_reversal", symbol);
            } catch (closeErr) {
                notifier.sendAlert(`[${symbol}] Reversal close failed; aborting new ${evalResult.signal} entry: ${closeErr.message}`);
                return;
            }
        }

        await executeTrade(
            evalResult.signal,
            evalResult.price,
            evalResult.slPrice,
            evalResult.signalName,
            evalResult.candleTime,
            symbol
        );
    }

    async function ensureProductVerified(symbol) {
        if (verifiedProducts.has(symbol)) return true;
        if (typeof api.getProduct !== "function") {
            verifiedProducts.add(symbol);
            return true;
        }
        try {
            const spec = await api.getProduct(symbol, cfg);
            productSpecs.set(symbol, spec);
            verifiedProducts.add(symbol);
            return true;
        } catch (err) {
            if (cfg.DRY_RUN) {
                console.warn(`[${symbol}] Using default product spec in DRY_RUN (${err.message})`);
                verifiedProducts.add(symbol);
                return true;
            }
            console.warn(`[${symbol}] Waiting for exchange product verification (${err.message})`);
            return false;
        }
    }

    async function runTick() {
        if (isRunning || isShuttingDown) return;
        isRunning = true;
        try {
            for (const symbol of symbols) {
                try {
                    if (!cfg.DRY_RUN && !verifiedProducts.has(symbol)) {
                        const ready = await ensureProductVerified(symbol);
                        if (!ready) continue;
                    }
                    await manageOpenPositions(symbol);
                    await checkEntrySignals(symbol);
                } catch (symErr) {
                    console.error(`[${symbol}] Tick error: ${symErr.message || symErr}`);
                }
            }
        } finally {
            isRunning = false;
        }
    }

    async function init() {
        cfg.validateConfig(cfg);
        for (const sym of symbols) {
            await ensureProductVerified(sym);
        }
    }

    function getStatus() {
        const st = stateMgr.loadState(stateFile, cfg.DRY_RUN_INITIAL_BALANCE, primarySymbol);
        const history = readHistorySafe();
        const recentSignals = history
            .filter(e => e && e.type === "signal_detected")
            .slice(-10)
            .reverse();
        const positions = {};
        for (const sym of symbols) {
            positions[sym] = stateMgr.getSymbolState(st, sym);
        }
        return {
            mode: getBotMode(st),
            env: cfg.ENV,
            dryRun: Boolean(cfg.DRY_RUN),
            timeframe: cfg.TIMEFRAME,
            symbols,
            haltedReason: st.haltedReason || null,
            dailyRealizedPnl: st.dailyRealizedPnl || 0,
            peakEquity: st.peakEquity ?? null,
            positions,
            recentSignals
        };
    }

    function setMode(nextMode) {
        const normalized = String(nextMode || "").trim().toLowerCase();
        if (normalized !== "signals_only" && normalized !== "auto_trade") {
            throw new Error(`Invalid mode "${nextMode}". Must be "signals_only" or "auto_trade".`);
        }
        const prevMode = getBotMode();
        stateMgr.updateState({ botMode: normalized }, stateFile, cfg.DRY_RUN_INITIAL_BALANCE);
        if (prevMode !== normalized) {
            logTradeEvent({ type: "mode_changed", from: prevMode, to: normalized });
            const label = normalized === "signals_only"
                ? "Telegram Signals ONLY (no auto orders)"
                : "Auto Trade + Telegram Signals";
            notifier.sendAlert(`Bot mode switched to: ${label}`);
        }
        return getStatus();
    }

    async function stop() {
        if (isShuttingDown) return;
        isShuttingDown = true;
        if (intervalHandle) clearInterval(intervalHandle);
        if (controlApiHandle) {
            await controlApiHandle.stop();
            controlApiHandle = null;
        }
        stateMgr.releaseLock();
    }

    async function start() {
        await init();
        stateMgr.acquireLock();

        const shutdown = async () => {
            if (isShuttingDown) return;
            console.log("Shutting down bot gracefully...");
            await stop();
            process.exit(0);
        };

        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);

        const st = stateMgr.loadState(stateFile, cfg.DRY_RUN_INITIAL_BALANCE, primarySymbol);
        const startMode = getBotMode(st);
        console.log(`Starting Delta Exchange Trading Bot [ENV=${cfg.ENV}, DRY_RUN=${cfg.DRY_RUN}, MODE=${startMode}, SYMBOLS=${symbols.join(",")}, TIMEFRAME=${cfg.TIMEFRAME}]`);
        for (const sym of symbols) {
            const sc = getSymConfig(sym);
            const sp = getSpec(sym);
            console.log(`  - ${sym} (ID=${sp.id}, Contract=${sp.contractValue}, Tick=${sp.tickSize}) | MaxMargin: ${sc.MAX_MARGIN_PCT}% | Risk/Trade: ${sc.RISK_PER_TRADE_PCT}%`);
        }
        let startupBal = null;
        try {
            const { availableBalance: bal } = await getWalletSnapshot(st);
            startupBal = Number(bal).toFixed(2);
            console.log(`Available Balance (${cfg.DRY_RUN ? "Simulated" : "Demo/Live"}): $${startupBal} | Max Concurrent Positions: ${cfg.MAX_OPEN_POSITIONS}`);
        } catch (err) {
            console.warn(`Could not fetch initial balance: ${err.message}`);
        }
        if (cfg.ENABLE_CONTROL_API !== false && Number.isInteger(cfg.CONTROL_API_PORT) && cfg.CONTROL_API_PORT > 0) {
            controlApiHandle = createControlServer({
                bot: { getStatus, setMode },
                host: cfg.CONTROL_API_HOST || "127.0.0.1",
                port: cfg.CONTROL_API_PORT,
                token: cfg.CONTROL_API_TOKEN
            });
            const bound = await controlApiHandle.start();
            console.log(`Control API listening on http://${bound.host}:${bound.port} (GET /status, POST /mode)`);
        }
        notifier.sendAlert(`Bot started [ENV=${cfg.ENV}, DRY_RUN=${cfg.DRY_RUN}, MODE=${startMode}, SYMBOLS=${symbols.join(",")}, TF=${cfg.TIMEFRAME}]${startupBal !== null ? ` | Balance: $${startupBal}` : ""}`);
        intervalHandle = setInterval(runTick, cfg.POLL_INTERVAL_MS);
        await runTick();
    }

    return {
        init,
        start,
        stop,
        runTick,
        manageOpenPositions,
        checkEntrySignals,
        executeTrade,
        closeActivePosition,
        reconcileExchangePosition,
        getStatus,
        setMode,
        setProductSpec: (spec, symbol = primarySymbol) => {
            productSpecs.set(symbol, { ...getSpec(symbol), ...spec, symbol });
            verifiedProducts.add(symbol);
        }
    };
}

if (require.main === module) {
    const bot = createBot();
    bot.start().catch(err => {
        console.error("Fatal startup error:", err.message);
        defaultStateMgr.releaseLock();
        process.exit(1);
    });
}

module.exports = { createBot };
