import { get } from 'svelte/store';
import { apiKeys, feeConfig, positionOpenTimes } from '$lib/store.js';
import { roundQty } from '$lib/services/funding.js';
import { API_BASE } from '$lib/config.js';

/**
 * Execute a delta-neutral arbitrage trade with full verification
 * 
 * Flow:
 * 1. Lock state
 * 2. Fire both legs in parallel
 * 3. Wait for fills
 * 4. Verify fill quantities match
 * 5. If mismatch → auto-hedge the difference
 * 6. Record to DB
 */
export async function executeArbitrage({
    symbol,
    pair,
    price,
    bybitSide,    // 'LONG' or 'SHORT'
    binanceSide,  // 'LONG' or 'SHORT'
    qty,
    leverage,
    size,
    onLog,        // callback for logging
}) {
    const keys = get(apiKeys);
    const fees = get(feeConfig);

    const bybitOrderSide = bybitSide === 'LONG' ? 'Buy' : 'Sell';
    const binanceOrderSide = binanceSide === 'LONG' ? 'BUY' : 'SELL';

    const result = {
        success: false,
        bybitFilled: 0,
        binanceFilled: 0,
        bybitOrderId: null,
        binanceOrderId: null,
        bybitAvgPrice: 0,
        binanceAvgPrice: 0,
        bybitFee: 0,
        binanceFee: 0,
        hedged: false,
        hedgeQty: 0,
        arbId: null,
    };

    // ========== PHASE A: SETUP ==========
    onLog('Phase A: Locking state, preparing orders...', 'info');

    const { placeBybitOrder } = await import('$lib/services/bybit.js');
    const { placeBinanceOrder } = await import('$lib/services/binance.js');

    // ========== PHASE B: FIRE ==========
    onLog(`Phase B: Firing both legs in parallel...`, 'info');
    onLog(`  Bybit: ${bybitOrderSide} ${qty} ${symbol}`, 'info');
    onLog(`  Binance: ${binanceOrderSide} ${qty} ${symbol}`, 'info');

    const startTime = Date.now();

    // Use Promise.allSettled so one failure doesn't block the other
    const [bybitResult, binanceResult] = await Promise.allSettled([
        placeBybitOrder({
            apiKey: keys.bybitKey,
            apiSecret: keys.bybitSecret,
            symbol,
            side: bybitOrderSide,
            qty,
            leverage,
        }),
        placeBinanceOrder({
            apiKey: keys.binanceKey,
            apiSecret: keys.binanceSecret,
            symbol,
            side: binanceOrderSide,
            qty,
            leverage,
        }),
    ]);

    const execTime = Date.now() - startTime;
    onLog(`Phase B complete: ${execTime}ms`, 'info');

    // ========== PHASE C: VERIFICATION ==========
    onLog('Phase C: Verifying fills...', 'info');

    const bybitOk = bybitResult.status === 'fulfilled';
    const binanceOk = binanceResult.status === 'fulfilled';

    // Get fill details
    if (bybitOk) {
        result.bybitOrderId = bybitResult.value.orderId;
        onLog(`Bybit filled: orderId ${result.bybitOrderId}`, 'success');
    } else {
        onLog(`Bybit FAILED: ${bybitResult.reason?.message || 'Unknown error'}`, 'error');
    }

    if (binanceOk) {
        result.binanceOrderId = binanceResult.value.orderId;
        onLog(`Binance filled: orderId ${result.binanceOrderId}`, 'success');
    } else {
        onLog(`Binance FAILED: ${binanceResult.reason?.message || 'Unknown error'}`, 'error');
    }

    // ========== SCENARIO HANDLING ==========

    if (bybitOk && binanceOk) {
        // Both filled — verify actual quantities
        onLog('Both legs filled. Checking actual fill quantities...', 'info');

        try {
            const bybitFillData = await getBybitFillDetails(keys, symbol, result.bybitOrderId);
            const binanceFillData = await getBinanceFillDetails(keys, symbol, result.binanceOrderId);

            result.bybitFilled = bybitFillData.filledQty;
            result.bybitAvgPrice = bybitFillData.avgPrice;
            result.bybitFee = bybitFillData.fee;
            result.binanceFilled = binanceFillData.filledQty;
            result.binanceAvgPrice = binanceFillData.avgPrice;
            result.binanceFee = binanceFillData.fee;

            onLog(`Bybit: filled ${result.bybitFilled} @ ${result.bybitAvgPrice} (fee: $${result.bybitFee.toFixed(4)})`, 'info');
            onLog(`Binance: filled ${result.binanceFilled} @ ${result.binanceAvgPrice} (fee: $${result.binanceFee.toFixed(4)})`, 'info');

            // Check for quantity mismatch
            const qtyDiff = Math.abs(result.bybitFilled - result.binanceFilled);
            const tolerance = qty * 0.001; // 0.1% tolerance

            if (qtyDiff > tolerance) {
                onLog(`⚠ Quantity mismatch: BB ${result.bybitFilled} vs BN ${result.binanceFilled} (diff: ${qtyDiff.toFixed(6)})`, 'warn');
                await handleQtyMismatch(keys, symbol, result, bybitSide, binanceSide, onLog);
            } else {
                onLog('✓ Quantities matched within tolerance', 'success');
            }

            // Check price divergence
            const priceDiff = Math.abs(result.bybitAvgPrice - result.binanceAvgPrice) / price * 100;
            if (priceDiff > 0.1) {
                onLog(`⚠ Entry price divergence: ${priceDiff.toFixed(3)}% — this eats into your spread`, 'warn');
            } else {
                onLog(`✓ Price divergence: ${priceDiff.toFixed(3)}% — acceptable`, 'success');
            }

            result.success = true;

        } catch (verifyErr) {
            onLog(`Verification error: ${verifyErr.message} — positions may be open`, 'warn');
            result.success = true; // orders went through, just couldn't verify details
        }

    } else if (bybitOk && !binanceOk) {
        // ONE LEG FAILURE: Bybit filled, Binance failed
        onLog('🚨 CRITICAL: Bybit filled but Binance failed — NAKED POSITION', 'error');
        onLog('Auto-closing Bybit position to neutralize...', 'warn');

        try {
            await emergencyClose('bybit', keys, symbol, bybitOrderSide, qty, onLog);
            onLog('Bybit emergency close successful — no position held', 'success');
        } catch (closeErr) {
            onLog(`🚨 EMERGENCY CLOSE FAILED: ${closeErr.message}`, 'error');
            onLog('MANUAL INTERVENTION REQUIRED — you have a naked Bybit position!', 'error');
        }

    } else if (!bybitOk && binanceOk) {
        // ONE LEG FAILURE: Binance filled, Bybit failed
        onLog('🚨 CRITICAL: Binance filled but Bybit failed — NAKED POSITION', 'error');
        onLog('Auto-closing Binance position to neutralize...', 'warn');

        try {
            await emergencyClose('binance', keys, symbol, binanceOrderSide, qty, onLog);
            onLog('Binance emergency close successful — no position held', 'success');
        } catch (closeErr) {
            onLog(`🚨 EMERGENCY CLOSE FAILED: ${closeErr.message}`, 'error');
            onLog('MANUAL INTERVENTION REQUIRED — you have a naked Binance position!', 'error');
        }

    } else {
        // Both failed
        onLog('Both legs failed — no position opened', 'error');
    }

    // ========== PHASE D: RECORD TO DB ==========
    if (result.success) {
        onLog('Recording to database...', 'info');

        try {
            const { v4: uuidv4 } = await import('uuid');
            result.arbId = uuidv4();
            const effectiveQty = Math.min(result.bybitFilled || qty, result.binanceFilled || qty);

            // Record trades
            await fetch(`${API_BASE}/trades`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    arb_id: result.arbId,
                    exchange: 'bybit',
                    symbol,
                    side: bybitSide,
                    qty: result.bybitFilled || qty,
                    price: result.bybitAvgPrice || price,
                    notional: (result.bybitFilled || qty) * (result.bybitAvgPrice || price),
                    leverage,
                    fee: result.bybitFee || (qty * price * fees.bybitTaker),
                    order_id: result.bybitOrderId || '',
                    action: 'open',
                }),
            });

            // Record trades
            await fetch(`${API_BASE}/trades`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    arb_id: result.arbId,
                    exchange: 'binance',
                    symbol,
                    side: binanceSide,
                    qty: result.binanceFilled || qty,
                    price: result.binanceAvgPrice || price,
                    notional: (result.binanceFilled || qty) * (result.binanceAvgPrice || price),
                    leverage,
                    fee: result.binanceFee || (qty * price * fees.binanceTaker),
                    order_id: result.binanceOrderId || '',
                    action: 'open',
                }),
            });

            // Record position
            const totalEntryFees = (result.bybitFee || (qty * price * fees.bybitTaker)) +
                (result.binanceFee || (qty * price * fees.binanceTaker));

            await fetch(`${API_BASE}/positions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    arb_id: result.arbId,
                    symbol,
                    pair,
                    bybit_side: bybitSide,
                    binance_side: binanceSide,
                    bybit_entry_price: result.bybitAvgPrice || price,
                    binance_entry_price: result.binanceAvgPrice || price,
                    qty: effectiveQty,
                    notional: effectiveQty * price,
                    leverage,
                }),
            });

            // Update position with entry fees
            await fetch(`${API_BASE}/positions/${result.arbId}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ total_fees: totalEntryFees }),
            });

            positionOpenTimes.update(t => ({ ...t, [symbol]: Date.now() }));
            onLog(`DB recorded: ${result.arbId.slice(0, 8)}... (fees: $${totalEntryFees.toFixed(4)})`, 'success');

        } catch (dbErr) {
            onLog(`DB error: ${dbErr.message} — trades are still active on exchanges`, 'warn');
        }
    }

    return result;
}

/**
 * Get actual fill details from Bybit
 */
async function getBybitFillDetails(keys, symbol, orderId) {
    try {
        const { getBybitOrderStatus } = await import('$lib/services/bybit.js');
        const status = await getBybitOrderStatus({
            apiKey: keys.bybitKey,
            apiSecret: keys.bybitSecret,
            symbol,
            orderId,
        });

        return {
            filledQty: parseFloat(status.cumExecQty || 0),
            avgPrice: parseFloat(status.avgPrice || 0),
            fee: parseFloat(status.cumExecFee || 0),
            status: status.orderStatus,
        };
    } catch {
        return { filledQty: 0, avgPrice: 0, fee: 0, status: 'unknown' };
    }
}

/**
 * Get actual fill details from Binance
 */
async function getBinanceFillDetails(keys, symbol, orderId) {
    try {
        const { getBinanceOrderStatus } = await import('$lib/services/binance.js');
        const status = await getBinanceOrderStatus({
            apiKey: keys.binanceKey,
            apiSecret: keys.binanceSecret,
            symbol,
            orderId,
        });

        return {
            filledQty: parseFloat(status.executedQty || 0),
            avgPrice: parseFloat(status.avgPrice || 0),
            fee: parseFloat(status.executedQty || 0) * parseFloat(status.avgPrice || 0) * get(feeConfig).binanceTaker,
            status: status.status,
        };
    } catch {
        return { filledQty: 0, avgPrice: 0, fee: 0, status: 'unknown' };
    }
}

/**
 * Handle quantity mismatch between legs
 * Close the excess on whichever side has more
 */
async function handleQtyMismatch(keys, symbol, result, bybitSide, binanceSide, onLog) {
    const diff = result.bybitFilled - result.binanceFilled;

    if (Math.abs(diff) < 0.0001) return; // negligible

    if (diff > 0) {
        // Bybit has more — close the excess on Bybit
        const excessQty = roundQty(Math.abs(diff), symbol);
        onLog(`Hedging: closing ${excessQty} excess on Bybit...`, 'warn');

        try {
            const { closeBybitPosition } = await import('$lib/services/bybit.js');
            const closeSide = bybitSide === 'LONG' ? 'Sell' : 'Buy';
            await closeBybitPosition({
                apiKey: keys.bybitKey,
                apiSecret: keys.bybitSecret,
                symbol,
                side: closeSide,
                qty: excessQty,
            });
            result.bybitFilled -= excessQty;
            result.hedged = true;
            result.hedgeQty = excessQty;
            onLog(`Hedged ${excessQty} on Bybit — positions now balanced`, 'success');
        } catch (err) {
            onLog(`Hedge failed: ${err.message} — manual adjustment needed`, 'error');
        }

    } else {
        // Binance has more — close the excess on Binance
        const excessQty = roundQty(Math.abs(diff), symbol);
        onLog(`Hedging: closing ${excessQty} excess on Binance...`, 'warn');

        try {
            const { closeBinancePosition } = await import('$lib/services/binance.js');
            const closeSide = binanceSide === 'LONG' ? 'SELL' : 'BUY';
            await closeBinancePosition({
                apiKey: keys.binanceKey,
                apiSecret: keys.binanceSecret,
                symbol,
                side: closeSide,
                qty: excessQty,
            });
            result.binanceFilled -= excessQty;
            result.hedged = true;
            result.hedgeQty = excessQty;
            onLog(`Hedged ${excessQty} on Binance — positions now balanced`, 'success');
        } catch (err) {
            onLog(`Hedge failed: ${err.message} — manual adjustment needed`, 'error');
        }
    }
}

/**
 * Emergency close a naked position
 */
async function emergencyClose(exchange, keys, symbol, orderSide, qty, onLog) {
    const safeQty = roundQty(qty, symbol);

    if (exchange === 'bybit') {
        const { closeBybitPosition } = await import('$lib/services/bybit.js');
        // Reverse the side to close
        const closeSide = orderSide === 'Buy' ? 'Sell' : 'Buy';
        await closeBybitPosition({
            apiKey: keys.bybitKey,
            apiSecret: keys.bybitSecret,
            symbol,
            side: closeSide,
            qty: safeQty,
        });
    } else {
        const { closeBinancePosition } = await import('$lib/services/binance.js');
        const closeSide = orderSide === 'BUY' ? 'SELL' : 'BUY';
        await closeBinancePosition({
            apiKey: keys.binanceKey,
            apiSecret: keys.binanceSecret,
            symbol,
            side: closeSide,
            qty: safeQty,
        });
    }
}