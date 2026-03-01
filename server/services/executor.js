import crypto from 'crypto';
import { placeBybitOrder, closeBybitPosition, placeBybitLimitOrder, cancelBybitOrder, getBybitOrderStatus } from './bybit.js';
import { placeBinanceOrder, closeBinancePosition, placeBinanceLimitOrder, cancelBinanceOrder, getBinanceOrderStatus } from './binance.js';
import { roundQty } from './exchange.js';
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

    log('Phase A: Preparing orders...', 'info');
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
        log(`Bybit filled: orderId ${result.bybitOrderId}`, 'success');
    } else {
        log(`Bybit FAILED: ${bybitResult.reason?.message || 'Unknown'}`, 'error');
    }

    if (binanceOk) {
        result.binanceOrderId = binanceResult.value.orderId;
        log(`Binance filled: orderId ${result.binanceOrderId}`, 'success');
    } else {
        log(`Binance FAILED: ${binanceResult.reason?.message || 'Unknown'}`, 'error');
    }

    if (bybitOk && binanceOk) {
        try {
            const [bbFill, bnFill] = await Promise.allSettled([
                getBybitOrderStatus({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, orderId: result.bybitOrderId }),
                getBinanceOrderStatus({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, orderId: result.binanceOrderId }),
            ]);

            if (bbFill.status === 'fulfilled') {
                result.bybitFilled = parseFloat(bbFill.value.cumExecQty || 0);
                result.bybitAvgPrice = parseFloat(bbFill.value.avgPrice || 0);
                result.bybitFee = parseFloat(bbFill.value.cumExecFee || 0);
            }
            if (bnFill.status === 'fulfilled') {
                result.binanceFilled = parseFloat(bnFill.value.executedQty || 0);
                result.binanceAvgPrice = parseFloat(bnFill.value.avgPrice || 0);
                result.binanceFee = result.binanceFilled * result.binanceAvgPrice * feeConfig.binanceTaker;
            }

            log(`Bybit: ${result.bybitFilled} @ ${result.bybitAvgPrice}`, 'info');
            log(`Binance: ${result.binanceFilled} @ ${result.binanceAvgPrice}`, 'info');

            const qtyDiff = Math.abs(result.bybitFilled - result.binanceFilled);
            if (qtyDiff > qty * 0.001) {
                log(`Qty mismatch: BB ${result.bybitFilled} vs BN ${result.binanceFilled}`, 'warn');
                await handleQtyMismatch(keys, symbol, result, bybitSide, binanceSide, log);
            } else {
                log('Quantities matched within tolerance', 'success');
            }

            result.success = true;
        } catch (err) {
            log(`Verification error: ${err.message}`, 'warn');
            result.success = true;
        }

    } else if (bybitOk && !binanceOk) {
        log('CRITICAL: Bybit filled but Binance failed — emergency closing Bybit', 'error');
        try {
            const closeSide = bybitOrderSide === 'Buy' ? 'Sell' : 'Buy';
            await closeBybitPosition({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, side: closeSide, qty: roundQty(qty, symbol) });
            log('Bybit emergency close OK', 'success');
        } catch (err) {
            log(`EMERGENCY CLOSE FAILED: ${err.message} — MANUAL INTERVENTION NEEDED`, 'error');
        }

    } else if (!bybitOk && binanceOk) {
        log('CRITICAL: Binance filled but Bybit failed — emergency closing Binance', 'error');
        try {
            const closeSide = binanceOrderSide === 'BUY' ? 'SELL' : 'BUY';
            await closeBinancePosition({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, side: closeSide, qty: roundQty(qty, symbol) });
            log('Binance emergency close OK', 'success');
        } catch (err) {
            log(`EMERGENCY CLOSE FAILED: ${err.message} — MANUAL INTERVENTION NEEDED`, 'error');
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
                (result.bybitFee || qty * price * feeConfig.bybitTaker) +
                (result.binanceFee || qty * price * feeConfig.binanceTaker);

            const tradeStmt = db.prepare(`
                INSERT INTO trades (arb_id, exchange, symbol, side, qty, price, notional, leverage, fee, order_id, action)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);

            db.transaction(() => {
                tradeStmt.run(result.arbId, 'bybit', symbol, bybitSide, result.bybitFilled || qty,
                    result.bybitAvgPrice || price, (result.bybitFilled || qty) * (result.bybitAvgPrice || price),
                    leverage, result.bybitFee || qty * price * feeConfig.bybitTaker, result.bybitOrderId || '', 'open');
                tradeStmt.run(result.arbId, 'binance', symbol, binanceSide, result.binanceFilled || qty,
                    result.binanceAvgPrice || price, (result.binanceFilled || qty) * (result.binanceAvgPrice || price),
                    leverage, result.binanceFee || qty * price * feeConfig.binanceTaker, result.binanceOrderId || '', 'open');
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
 * Returns { success, logs, limitFilled }
 */
export async function smartClose({ keys, pos, closeSettings = DEFAULT_CLOSE_SETTINGS, feeConfig = DEFAULT_FEES }) {
    const logs = [];
    const log = (msg, type = 'info') => {
        const time = new Date().toTimeString().slice(0, 8);
        logs.push({ time, msg, type });
    };

    log(`Closing ${pos.pair} — smart close (limit profit, market loss)`, 'warn');

    const bybitPnl = pos.bybit?.unrealisedPnl || 0;
    const binancePnl = pos.binance?.unrealisedPnl || 0;
    log(`Bybit PnL: ${bybitPnl.toFixed(4)} | Binance PnL: ${binancePnl.toFixed(4)}`, 'info');

    const losingExchange = bybitPnl <= binancePnl ? 'bybit' : 'binance';
    const profitExchange = losingExchange === 'bybit' ? 'binance' : 'bybit';
    log(`Losing: ${losingExchange.toUpperCase()} → market | Profit: ${profitExchange.toUpperCase()} → limit`, 'info');

    // Market-close losing leg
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

    // Limit-close profitable leg
    let limitFilled = false;

    if (profitExchange === 'bybit' && pos.bybit) {
        const side = pos.bybit.side === 'LONG' ? 'Sell' : 'Buy';
        const qty = roundQty(pos.bybit.size, pos.symbol);
        const offset = pos.bybit.markPrice * (closeSettings.limitOffset / 100);
        const limitPrice = (side === 'Sell'
            ? pos.bybit.markPrice + offset
            : pos.bybit.markPrice - offset).toFixed(4);

        log(`Bybit limit ${side} @ ${limitPrice} (${closeSettings.limitTimeout}s timeout)`, 'info');
        limitFilled = await tryLimitClose({
            keys, exchange: 'bybit', symbol: pos.symbol, side, qty, price: limitPrice,
            timeout: closeSettings.limitTimeout, log,
        });

    } else if (profitExchange === 'binance' && pos.binance) {
        const side = pos.binance.side === 'LONG' ? 'SELL' : 'BUY';
        const qty = roundQty(pos.binance.size, pos.symbol);
        const offset = pos.binance.markPrice * (closeSettings.limitOffset / 100);
        const limitPrice = (side === 'SELL'
            ? pos.binance.markPrice + offset
            : pos.binance.markPrice - offset).toFixed(4);

        log(`Binance limit ${side} @ ${limitPrice} (${closeSettings.limitTimeout}s timeout)`, 'info');
        limitFilled = await tryLimitClose({
            keys, exchange: 'binance', symbol: pos.symbol, side, qty, price: limitPrice,
            timeout: closeSettings.limitTimeout, log,
        });
    }

    log(`${pos.pair} fully closed`, 'success');

    // Update DB
    try {
        const dbPos = db.prepare('SELECT * FROM positions WHERE status = ? AND symbol = ?').get('open', pos.symbol);
        if (dbPos) {
            const fr = feeConfig;
            const profitFeeRate = limitFilled
                ? (profitExchange === 'bybit' ? fr.bybitMaker : fr.binanceMaker)
                : (profitExchange === 'bybit' ? fr.bybitTaker : fr.binanceTaker);
            const lossFeeRate = losingExchange === 'bybit' ? fr.bybitTaker : fr.binanceTaker;
            const profitLeg = profitExchange === 'bybit' ? pos.bybit : pos.binance;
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

async function tryLimitClose({ keys, exchange, symbol, side, qty, price, timeout, log }) {
    try {
        let orderId;
        if (exchange === 'bybit') {
            const order = await placeBybitLimitOrder({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, side, qty, price });
            orderId = order.orderId;
        } else {
            const order = await placeBinanceLimitOrder({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, side, qty, price });
            orderId = order.orderId;
        }

        const deadline = Date.now() + timeout * 1000;
        while (Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 2000));

            if (exchange === 'bybit') {
                const status = await getBybitOrderStatus({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, orderId });
                if (status.orderStatus === 'Filled') { log('Limit filled (maker fee)', 'success'); return true; }
            } else {
                const status = await getBinanceOrderStatus({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, orderId });
                if (status.status === 'FILLED') { log('Limit filled (maker fee)', 'success'); return true; }
            }

            log(`Waiting... ${Math.round((deadline - Date.now()) / 1000)}s remaining`, 'info');
        }

        // Timeout — cancel and market fallback
        log('Limit timeout — cancelling, falling back to market', 'warn');
        if (exchange === 'bybit') {
            await cancelBybitOrder({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, orderId });
            await closeBybitPosition({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, side, qty });
        } else {
            await cancelBinanceOrder({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, orderId });
            await closeBinancePosition({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, side, qty });
        }
        log('Market fallback closed', 'success');
        return false;

    } catch (err) {
        log(`Limit failed: ${err.message} — market fallback`, 'warn');
        if (exchange === 'bybit') {
            await closeBybitPosition({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, side, qty });
        } else {
            await closeBinancePosition({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, side, qty });
        }
        log('Market fallback closed', 'success');
        return false;
    }
}

async function handleQtyMismatch(keys, symbol, result, bybitSide, binanceSide, log) {
    const diff = result.bybitFilled - result.binanceFilled;
    if (Math.abs(diff) < 0.0001) return;

    const excessQty = roundQty(Math.abs(diff), symbol);

    if (diff > 0) {
        log(`Hedging ${excessQty} excess on Bybit...`, 'warn');
        try {
            const closeSide = bybitSide === 'LONG' ? 'Sell' : 'Buy';
            await closeBybitPosition({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, side: closeSide, qty: excessQty });
            result.bybitFilled -= excessQty;
            result.hedged = true;
            result.hedgeQty = excessQty;
            log(`Hedged ${excessQty} on Bybit`, 'success');
        } catch (err) {
            log(`Hedge failed: ${err.message}`, 'error');
        }
    } else {
        log(`Hedging ${excessQty} excess on Binance...`, 'warn');
        try {
            const closeSide = binanceSide === 'LONG' ? 'SELL' : 'BUY';
            await closeBinancePosition({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, side: closeSide, qty: excessQty });
            result.binanceFilled -= excessQty;
            result.hedged = true;
            result.hedgeQty = excessQty;
            log(`Hedged ${excessQty} on Binance`, 'success');
        } catch (err) {
            log(`Hedge failed: ${err.message}`, 'error');
        }
    }
}
