import crypto from 'crypto';
import { placeBybitOrder, closeBybitPosition, placeBybitLimitOrder, cancelBybitOrder, getBybitOrderStatus } from './bybit.js';
import { placeBinanceOrder, closeBinancePosition, placeBinanceLimitOrder, cancelBinanceOrder, getBinanceOrderStatus } from './binance.js';
import { roundQty, roundPrice, validateOrder } from './exchange.js';
import db from '../db.js';

const DEFAULT_FEES = {
    bybitTaker: 0.00055,
    bybitMaker: 0.00020,
    binanceTaker: 0.00050,
    binanceMaker: 0.00020,
};

const DEFAULT_CLOSE_SETTINGS = {
    limitTimeout: 30,
    limitOffset: 0.01,
};

/** Retry/poll timing. Exported so tests can make it instant. */
export const timing = {
    verifyAttempts: 5,      // polls for a terminal fill status after a market order
    verifyDelayMs: 400,
    closeAttempts: 3,       // tries for an emergency / fallback close
    closeRetryDelayMs: 1000,
};

const sleep = (ms) => (ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve());

const BYBIT_DONE = new Set(['Filled', 'Cancelled', 'PartiallyFilledCanceled', 'Rejected', 'Deactivated']);
const BINANCE_DONE = new Set(['FILLED', 'CANCELED', 'REJECTED', 'EXPIRED', 'EXPIRED_IN_MATCH']);

/**
 * Poll an order until the exchange reports a final status.
 * Returns { known, filled, avgPrice, fee } — known=false means we could not confirm the fill.
 */
async function waitForFill(exchange, keys, symbol, orderId) {
    let last = null;
    for (let i = 0; i < timing.verifyAttempts; i++) {
        try {
            if (exchange === 'bybit') {
                const s = await getBybitOrderStatus({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, orderId });
                if (s) {
                    last = { filled: parseFloat(s.cumExecQty || 0), avgPrice: parseFloat(s.avgPrice || 0), fee: parseFloat(s.cumExecFee || 0) };
                    if (BYBIT_DONE.has(s.orderStatus)) return { known: true, ...last };
                }
            } else {
                const s = await getBinanceOrderStatus({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, orderId });
                if (s) {
                    last = { filled: parseFloat(s.executedQty || 0), avgPrice: parseFloat(s.avgPrice || 0), fee: null };
                    if (BINANCE_DONE.has(s.status)) return { known: true, ...last };
                }
            }
        } catch { /* try again */ }
        await sleep(timing.verifyDelayMs);
    }
    return { known: false, ...(last || { filled: 0, avgPrice: 0, fee: 0 }) };
}

/**
 * Market-close (reduce-only) with retries. Returns { ok, error }.
 * side is the CLOSING side in the exchange's own casing (Bybit 'Buy'/'Sell', Binance 'BUY'/'SELL').
 */
async function closeWithRetry(exchange, keys, symbol, side, qty, log) {
    let lastErr = null;
    for (let attempt = 1; attempt <= timing.closeAttempts; attempt++) {
        try {
            if (exchange === 'bybit') {
                await closeBybitPosition({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, side, qty });
            } else {
                await closeBinancePosition({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, side, qty });
            }
            return { ok: true };
        } catch (err) {
            lastErr = err;
            log(`${exchange === 'bybit' ? 'Bybit' : 'Binance'} close attempt ${attempt}/${timing.closeAttempts} failed: ${err.message}`, 'warn');
            if (attempt < timing.closeAttempts) await sleep(timing.closeRetryDelayMs * attempt);
        }
    }
    return { ok: false, error: lastErr?.message || 'unknown error' };
}

/**
 * Execute a delta-neutral arbitrage trade.
 * Returns { success, logs, bybitFilled, binanceFilled, bybitAvgPrice, binanceAvgPrice, bybitFee, binanceFee, hedged, hedgeQty, arbId }
 */
export async function executeArbitrage({ keys, symbol, pair, price, bybitSide, binanceSide, qty, leverage, size, feeConfig = DEFAULT_FEES }) {
    const logs = [];
    const log = (msg, type = 'info') => {
        const time = new Date().toTimeString().slice(0, 8);
        logs.push({ time, msg, type });
    };
    const fees = { ...DEFAULT_FEES, ...feeConfig };

    const result = {
        success: false,
        bybitFilled: 0, binanceFilled: 0,
        bybitOrderId: null, binanceOrderId: null,
        bybitAvgPrice: 0, binanceAvgPrice: 0,
        bybitFee: 0, binanceFee: 0,
        hedged: false, hedgeQty: 0,
        arbId: null,
    };

    const bybitOrderSide = bybitSide === 'LONG' ? 'Buy' : 'Sell';
    const binanceOrderSide = binanceSide === 'LONG' ? 'BUY' : 'SELL';

    log('Phase A: Checking the order against both exchanges\' rules...', 'info');
    const check = validateOrder(symbol, qty, price);
    if (!check.ok) {
        for (const p of check.problems) log(`Rejected before sending: ${p}`, 'error');
        log('No orders sent — nothing to unwind', 'info');
        return { ...result, error: check.problems.join('; '), logs };
    }

    log(`Phase B: Firing both legs — Bybit ${bybitOrderSide} ${qty} / Binance ${binanceOrderSide} ${qty}`, 'info');

    const startTime = Date.now();
    const [bybitResult, binanceResult] = await Promise.allSettled([
        placeBybitOrder({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, side: bybitOrderSide, qty, leverage }),
        placeBinanceOrder({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, side: binanceOrderSide, qty, leverage }),
    ]);

    log(`Phase B complete: ${Date.now() - startTime}ms`, 'info');
    log('Phase C: Verifying fills...', 'info');

    const bybitOk = bybitResult.status === 'fulfilled';
    const binanceOk = binanceResult.status === 'fulfilled';

    if (bybitOk) {
        result.bybitOrderId = bybitResult.value.orderId;
        log(`Bybit accepted: orderId ${result.bybitOrderId}`, 'success');
    } else {
        log(`Bybit FAILED: ${bybitResult.reason?.message || 'Unknown'}`, 'error');
    }

    if (binanceOk) {
        result.binanceOrderId = binanceResult.value.orderId;
        log(`Binance accepted: orderId ${result.binanceOrderId}`, 'success');
    } else {
        log(`Binance FAILED: ${binanceResult.reason?.message || 'Unknown'}`, 'error');
    }

    if (bybitOk && binanceOk) {
        const [bb, bn] = await Promise.all([
            waitForFill('bybit', keys, symbol, result.bybitOrderId),
            waitForFill('binance', keys, symbol, result.binanceOrderId),
        ]);

        result.bybitFilled = bb.filled;
        result.bybitAvgPrice = bb.avgPrice;
        result.bybitFee = bb.fee || 0;
        result.binanceFilled = bn.filled;
        result.binanceAvgPrice = bn.avgPrice;
        result.binanceFee = bn.filled * bn.avgPrice * fees.binanceTaker;

        log(`Bybit: ${result.bybitFilled} @ ${result.bybitAvgPrice}${bb.known ? '' : ' (unconfirmed)'}`, bb.known ? 'info' : 'warn');
        log(`Binance: ${result.binanceFilled} @ ${result.binanceAvgPrice}${bn.known ? '' : ' (unconfirmed)'}`, bn.known ? 'info' : 'warn');

        if (!bb.known || !bn.known) {
            // Never "fix" a mismatch we cannot see: that is how a good leg gets closed by mistake.
            log('Could not confirm both fills — NOT auto-hedging. Check positions on both exchanges.', 'warn');
        } else if (Math.abs(result.bybitFilled - result.binanceFilled) > qty * 0.001) {
            log(`Qty mismatch: BB ${result.bybitFilled} vs BN ${result.binanceFilled}`, 'warn');
            await handleQtyMismatch(keys, symbol, result, bybitSide, binanceSide, log);
        } else {
            log('Quantities matched within tolerance', 'success');
        }

        result.success = true;

    } else if (bybitOk !== binanceOk) {
        // One leg is open, the other is not. Unwind the open one with retries.
        const openEx = bybitOk ? 'bybit' : 'binance';
        const openName = bybitOk ? 'Bybit' : 'Binance';
        const failedName = bybitOk ? 'Binance' : 'Bybit';
        log(`CRITICAL: ${openName} filled but ${failedName} failed — emergency closing ${openName}`, 'error');

        const fill = await waitForFill(openEx, keys, symbol, bybitOk ? result.bybitOrderId : result.binanceOrderId);
        const filledQty = fill.known && fill.filled > 0 ? fill.filled : qty;
        if (fill.known && fill.filled === 0) {
            log(`${openName} order reports 0 filled — nothing to unwind`, 'info');
        } else {
            const closeSide = bybitOk
                ? (bybitOrderSide === 'Buy' ? 'Sell' : 'Buy')
                : (binanceOrderSide === 'BUY' ? 'SELL' : 'BUY');
            const closed = await closeWithRetry(openEx, keys, symbol, closeSide, roundQty(filledQty, symbol), log);
            if (closed.ok) {
                log(`${openName} emergency close OK (${filledQty})`, 'success');
            } else {
                log(`EMERGENCY CLOSE FAILED: ${closed.error} — MANUAL INTERVENTION NEEDED`, 'error');
                result.nakedLeg = { exchange: openEx, qty: filledQty };
            }
        }

    } else {
        log('Both legs failed — no position opened', 'error');
    }

    // Record to DB
    if (result.success) {
        try {
            result.arbId = crypto.randomUUID();
            const effectiveQty = Math.min(result.bybitFilled || qty, result.binanceFilled || qty);
            const totalEntryFees =
                (result.bybitFee || qty * price * fees.bybitTaker) +
                (result.binanceFee || qty * price * fees.binanceTaker);

            const tradeStmt = db.prepare(`
                INSERT INTO trades (arb_id, exchange, symbol, side, qty, price, notional, leverage, fee, order_id, action)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);

            db.transaction(() => {
                tradeStmt.run(result.arbId, 'bybit', symbol, bybitSide, result.bybitFilled || qty,
                    result.bybitAvgPrice || price, (result.bybitFilled || qty) * (result.bybitAvgPrice || price),
                    leverage, result.bybitFee || qty * price * fees.bybitTaker, result.bybitOrderId || '', 'open');
                tradeStmt.run(result.arbId, 'binance', symbol, binanceSide, result.binanceFilled || qty,
                    result.binanceAvgPrice || price, (result.binanceFilled || qty) * (result.binanceAvgPrice || price),
                    leverage, result.binanceFee || qty * price * fees.binanceTaker, result.binanceOrderId || '', 'open');
            })();

            db.prepare(`
                INSERT INTO positions (arb_id, symbol, pair, bybit_side, binance_side, bybit_entry_price,
                    binance_entry_price, qty, notional, leverage)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(result.arbId, symbol, pair, bybitSide, binanceSide,
                result.bybitAvgPrice || price, result.binanceAvgPrice || price,
                effectiveQty, effectiveQty * price, leverage);

            db.prepare('UPDATE positions SET total_fees = ? WHERE arb_id = ?').run(totalEntryFees, result.arbId);

            log(`DB recorded: ${result.arbId.slice(0, 8)}... (fees: $${totalEntryFees.toFixed(4)})`, 'success');
        } catch (err) {
            log(`DB error: ${err.message}`, 'warn');
        }
    }

    return { ...result, logs };
}

/**
 * Smart close: market-close the losing leg, limit-close the profitable leg.
 * Never throws. Returns { success, logs, limitFilled, error? }
 * success=false with nakedLeg set means one leg is closed and the other is still open.
 */
export async function smartClose({ keys, pos, closeSettings = DEFAULT_CLOSE_SETTINGS, feeConfig = DEFAULT_FEES }) {
    const logs = [];
    const log = (msg, type = 'info') => {
        const time = new Date().toTimeString().slice(0, 8);
        logs.push({ time, msg, type });
    };
    const settings = { ...DEFAULT_CLOSE_SETTINGS, ...closeSettings };
    const fr = { ...DEFAULT_FEES, ...feeConfig };

    log(`Closing ${pos.pair} — smart close (limit profit, market loss)`, 'warn');

    const bybitPnl = pos.bybit?.unrealisedPnl || 0;
    const binancePnl = pos.binance?.unrealisedPnl || 0;
    log(`Bybit PnL: ${bybitPnl.toFixed(4)} | Binance PnL: ${binancePnl.toFixed(4)}`, 'info');

    const losingExchange = bybitPnl <= binancePnl ? 'bybit' : 'binance';
    const profitExchange = losingExchange === 'bybit' ? 'binance' : 'bybit';
    log(`Losing: ${losingExchange.toUpperCase()} → market | Profit: ${profitExchange.toUpperCase()} → limit`, 'info');

    // Market-close losing leg. If this fails, both legs are still open — still hedged.
    if (losingExchange === 'bybit' && pos.bybit) {
        const side = pos.bybit.side === 'LONG' ? 'Sell' : 'Buy';
        const qty = roundQty(pos.bybit.size, pos.symbol);
        try {
            await closeBybitPosition({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol: pos.symbol, side, qty });
            log(`Bybit market closed: ${side} ${qty}`, 'success');
        } catch (err) {
            log(`Bybit close FAILED: ${err.message}`, 'error');
            return { success: false, error: err.message, logs };
        }
    } else if (losingExchange === 'binance' && pos.binance) {
        const side = pos.binance.side === 'LONG' ? 'SELL' : 'BUY';
        const qty = roundQty(pos.binance.size, pos.symbol);
        try {
            await closeBinancePosition({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol: pos.symbol, side, qty });
            log(`Binance market closed: ${side} ${qty}`, 'success');
        } catch (err) {
            log(`Binance close FAILED: ${err.message}`, 'error');
            return { success: false, error: err.message, logs };
        }
    }

    // Limit-close profitable leg (maker fee), market fallback with retries.
    let limitFilled = false;
    let profitClosed = true;
    let profitError = null;
    const profitLeg = profitExchange === 'bybit' ? pos.bybit : pos.binance;

    if (profitLeg) {
        const side = profitExchange === 'bybit'
            ? (profitLeg.side === 'LONG' ? 'Sell' : 'Buy')
            : (profitLeg.side === 'LONG' ? 'SELL' : 'BUY');
        const isSell = side.toUpperCase() === 'SELL';
        const qty = roundQty(profitLeg.size, pos.symbol);
        const offset = profitLeg.markPrice * (settings.limitOffset / 100);
        // Round to this exchange's tick, away from the market so PostOnly is not rejected.
        const limitPrice = roundPrice(
            isSell ? profitLeg.markPrice + offset : profitLeg.markPrice - offset,
            pos.symbol, profitExchange, isSell ? 'up' : 'down',
        );

        log(`${profitExchange === 'bybit' ? 'Bybit' : 'Binance'} limit ${side} @ ${limitPrice} (${settings.limitTimeout}s timeout)`, 'info');
        const r = await tryLimitClose({
            keys, exchange: profitExchange, symbol: pos.symbol, side, qty, price: limitPrice,
            timeout: settings.limitTimeout, log,
        });
        limitFilled = r.limitFilled;
        profitClosed = r.closed;
        profitError = r.error;
    }

    if (!profitClosed) {
        log(`${profitExchange.toUpperCase()} leg still OPEN after retries: ${profitError} — position is no longer hedged, close it manually`, 'error');
        return { success: false, error: profitError, nakedLeg: profitExchange, logs, limitFilled };
    }

    log(`${pos.pair} fully closed`, 'success');

    // Update DB
    try {
        const dbPos = db.prepare('SELECT * FROM positions WHERE status = ? AND symbol = ?').get('open', pos.symbol);
        if (dbPos) {
            const profitFeeRate = limitFilled
                ? (profitExchange === 'bybit' ? fr.bybitMaker : fr.binanceMaker)
                : (profitExchange === 'bybit' ? fr.bybitTaker : fr.binanceTaker);
            const lossFeeRate = losingExchange === 'bybit' ? fr.bybitTaker : fr.binanceTaker;
            const losingLeg = losingExchange === 'bybit' ? pos.bybit : pos.binance;
            const closeFees = (profitLeg?.size || 0) * (profitLeg?.markPrice || 0) * profitFeeRate
                + (losingLeg?.size || 0) * (losingLeg?.markPrice || 0) * lossFeeRate;
            const totalFees = dbPos.total_fees + closeFees;
            const netPnl = pos.combinedPnl + pos.totalFunding - totalFees;

            db.prepare(`
                UPDATE positions SET status='closed', closed_at=?, close_pnl=?, total_funding=?, total_fees=?, net_pnl=?
                WHERE arb_id=?
            `).run(new Date().toISOString(), pos.combinedPnl, pos.totalFunding, totalFees, netPnl, dbPos.arb_id);

            log(`DB: net PnL ${netPnl.toFixed(4)}`, 'info');
        }
    } catch (err) {
        log(`DB update failed: ${err.message}`, 'warn');
    }

    return { success: true, logs, limitFilled };
}

/**
 * Post-only limit close, then market fallback for whatever did not fill.
 * Never throws. Returns { closed, limitFilled, error? }
 */
async function tryLimitClose({ keys, exchange, symbol, side, qty, price, timeout, log }) {
    const isBybit = exchange === 'bybit';
    let orderId = null;
    let filledQty = 0;

    try {
        const order = isBybit
            ? await placeBybitLimitOrder({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, side, qty, price })
            : await placeBinanceLimitOrder({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, side, qty, price });
        orderId = order.orderId;

        const deadline = Date.now() + timeout * 1000;
        while (Date.now() < deadline) {
            await sleep(2000);
            const status = isBybit
                ? await getBybitOrderStatus({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, orderId })
                : await getBinanceOrderStatus({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, orderId });
            const st = isBybit ? status?.orderStatus : status?.status;
            if (st === 'Filled' || st === 'FILLED') { log('Limit filled (maker fee)', 'success'); return { closed: true, limitFilled: true }; }
            // A PostOnly order that would cross is cancelled by the exchange — stop waiting.
            if (['Cancelled', 'Rejected', 'CANCELED', 'EXPIRED', 'REJECTED', 'EXPIRED_IN_MATCH'].includes(st)) break;
            log(`Waiting... ${Math.round((deadline - Date.now()) / 1000)}s remaining`, 'info');
        }

        log('Limit not filled — cancelling, falling back to market', 'warn');
        try {
            if (isBybit) await cancelBybitOrder({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, orderId });
            else await cancelBinanceOrder({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, orderId });
        } catch (err) {
            log(`Cancel failed (may already be done): ${err.message}`, 'warn');
        }

        // Only market-close what the limit did not already close.
        try {
            const after = isBybit
                ? await getBybitOrderStatus({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, orderId })
                : await getBinanceOrderStatus({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, orderId });
            filledQty = parseFloat((isBybit ? after?.cumExecQty : after?.executedQty) || 0);
        } catch { filledQty = 0; }
    } catch (err) {
        log(`Limit failed: ${err.message} — market fallback`, 'warn');
    }

    const remaining = roundQty(qty - filledQty, symbol);
    if (filledQty >= qty - 1e-12) {
        log('Limit filled during cancel (maker fee)', 'success');
        return { closed: true, limitFilled: true };
    }

    const closed = await closeWithRetry(exchange, keys, symbol, side, filledQty > 0 ? remaining : qty, log);
    if (closed.ok) {
        log('Market fallback closed', 'success');
        return { closed: true, limitFilled: false };
    }
    return { closed: false, limitFilled: false, error: closed.error };
}

async function handleQtyMismatch(keys, symbol, result, bybitSide, binanceSide, log) {
    const diff = result.bybitFilled - result.binanceFilled;
    if (Math.abs(diff) < 0.0001) return;

    const excessQty = roundQty(Math.abs(diff), symbol);
    const exchange = diff > 0 ? 'bybit' : 'binance';
    const name = diff > 0 ? 'Bybit' : 'Binance';
    const closeSide = diff > 0
        ? (bybitSide === 'LONG' ? 'Sell' : 'Buy')
        : (binanceSide === 'LONG' ? 'SELL' : 'BUY');

    log(`Hedging ${excessQty} excess on ${name}...`, 'warn');
    const closed = await closeWithRetry(exchange, keys, symbol, closeSide, excessQty, log);
    if (closed.ok) {
        if (diff > 0) result.bybitFilled -= excessQty;
        else result.binanceFilled -= excessQty;
        result.hedged = true;
        result.hedgeQty = excessQty;
        log(`Hedged ${excessQty} on ${name}`, 'success');
    } else {
        log(`Hedge failed: ${closed.error}`, 'error');
    }
}
