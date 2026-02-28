import { get } from 'svelte/store';
import { apiKeys, feeConfig, positions, balances } from '$lib/store.js';
import { roundQty, binanceFundingIntervals } from '$lib/services/funding.js';
import { BYBIT_BASE, BINANCE_BASE } from '$lib/config.js';

/**
 * Monitor configuration
 */
const DEFAULT_CONFIG = {
    deltaThreshold: 0.02,      // 2% qty mismatch triggers rebalance
    maxDeltaUSD: 50,            // max $ delta before forced rebalance
    takeProfitPct: null,        // null = disabled, e.g. 0.5 = close at 0.5% profit
    stopLossPct: null,          // null = disabled, e.g. -1.0 = close at 1% loss
    fundingAlertThreshold: 0,   // alert if funding flips against you (negative)
    checkIntervalMs: 10000,     // check every 10 seconds
};

let monitorInterval = null;
let monitorConfig = { ...DEFAULT_CONFIG };
let onLog = () => { };
let onAlert = () => { };

/**
 * Start the monitoring loop
 */
export function startMonitor(config = {}, logCallback, alertCallback) {
    monitorConfig = { ...DEFAULT_CONFIG, ...config };
    onLog = logCallback || (() => { });
    onAlert = alertCallback || (() => { });

    if (monitorInterval) clearInterval(monitorInterval);

    onLog('Monitor started — watching positions', 'info');

    monitorInterval = setInterval(async () => {
        try {
            await runMonitorCycle();
        } catch (err) {
            onLog(`Monitor error: ${err.message}`, 'error');
        }
    }, monitorConfig.checkIntervalMs);

    // Run immediately
    runMonitorCycle();
}

/**
 * Stop the monitoring loop
 */
export function stopMonitor() {
    if (monitorInterval) {
        clearInterval(monitorInterval);
        monitorInterval = null;
        onLog('Monitor stopped', 'info');
    }
}

/**
 * Update monitor configuration
 */
export function updateMonitorConfig(newConfig) {
    monitorConfig = { ...monitorConfig, ...newConfig };
}

/**
 * Check if monitor is running
 */
export function isMonitorRunning() {
    return monitorInterval !== null;
}

/**
 * Single monitor cycle — runs all checks
 */
async function runMonitorCycle() {
    const keys = get(apiKeys);
    if (!keys.bybitKey || !keys.binanceKey) return;

    const pos = get(positions);
    const deltaNeutralPositions = pos.filter(p => p.isDeltaNeutral);

    if (deltaNeutralPositions.length === 0) return;

    for (const position of deltaNeutralPositions) {
        await checkDelta(position, keys);
        await checkPnL(position, keys);
        await checkFundingDirection(position, keys);
    }
}

/**
 * CHECK 1: Delta Monitoring
 * Ensure both legs are still balanced
 */
async function checkDelta(pos, keys) {
    if (!pos.bybit || !pos.binance) return;

    const bybitSize = pos.bybit.size;
    const binanceSize = pos.binance.size;

    if (bybitSize === 0 || binanceSize === 0) return;

    const qtyDiff = Math.abs(bybitSize - binanceSize);
    const avgSize = (bybitSize + binanceSize) / 2;
    const deltaPct = (qtyDiff / avgSize) * 100;
    const deltaUSD = qtyDiff * pos.bybit.markPrice;

    // Check against thresholds
    if (deltaPct > monitorConfig.deltaThreshold * 100 || deltaUSD > monitorConfig.maxDeltaUSD) {
        onLog(`⚠ DELTA DRIFT on ${pos.pair}: BB ${bybitSize} vs BN ${binanceSize} (${deltaPct.toFixed(2)}% / $${deltaUSD.toFixed(2)})`, 'warn');
        onAlert({
            type: 'delta_drift',
            symbol: pos.symbol,
            pair: pos.pair,
            deltaPct,
            deltaUSD,
            bybitSize,
            binanceSize,
        });

        // Auto-rebalance if delta exceeds max USD threshold
        if (deltaUSD > monitorConfig.maxDeltaUSD) {
            await autoRebalance(pos, keys, bybitSize, binanceSize);
        }
    }
}

/**
 * CHECK 2: PnL Monitoring
 * Check take-profit and stop-loss thresholds
 */
async function checkPnL(pos, keys) {
    const combinedPnl = pos.combinedPnl;
    const totalFunding = pos.totalFunding;
    const netPnl = combinedPnl + totalFunding;
    const notional = pos.notional || 1;
    const netPnlPct = (netPnl / notional) * 100;

    // Take Profit
    if (monitorConfig.takeProfitPct !== null && netPnlPct >= monitorConfig.takeProfitPct) {
        onLog(`🎯 TAKE PROFIT triggered on ${pos.pair}: ${netPnlPct.toFixed(3)}% (threshold: ${monitorConfig.takeProfitPct}%)`, 'success');
        onAlert({
            type: 'take_profit',
            symbol: pos.symbol,
            pair: pos.pair,
            netPnl,
            netPnlPct,
            action: 'close',
        });
    }

    // Stop Loss
    if (monitorConfig.stopLossPct !== null && netPnlPct <= monitorConfig.stopLossPct) {
        onLog(`🛑 STOP LOSS triggered on ${pos.pair}: ${netPnlPct.toFixed(3)}% (threshold: ${monitorConfig.stopLossPct}%)`, 'error');
        onAlert({
            type: 'stop_loss',
            symbol: pos.symbol,
            pair: pos.pair,
            netPnl,
            netPnlPct,
            action: 'close',
        });
    }

    // Warning at 50% of stop loss
    if (monitorConfig.stopLossPct !== null && netPnlPct <= monitorConfig.stopLossPct * 0.5 && netPnlPct > monitorConfig.stopLossPct) {
        onLog(`⚠ PnL warning on ${pos.pair}: ${netPnlPct.toFixed(3)}% — approaching stop loss`, 'warn');
    }
}

/**
 * CHECK 3: Funding Direction
 * Alert if funding rate flips against your position
 */
async function checkFundingDirection(pos, keys) {
    if (!pos.bybit || !pos.binance) return;

    // We need to check if the current funding rate still favors our position
    // If we're short on the exchange with previously high rate,
    // and the rate flips negative, we're now paying instead of collecting
    try {
        const axios = (await import('axios')).default;

        const [bybitTicker, binanceIndex] = await Promise.all([
            axios.get(`${BYBIT_BASE}/v5/market/tickers`, { params: { category: 'linear', symbol: pos.symbol } }),
            axios.get(`${BINANCE_BASE}/fapi/v1/premiumIndex`, { params: { symbol: pos.symbol } }),
        ]);

        const bybitRate = parseFloat(bybitTicker.data.result.list[0]?.fundingRate || 0) * 100;
        const binanceRate = parseFloat(binanceIndex.data[0]?.lastFundingRate || 0) * 100;

        // Check if our position is now paying on both sides
        const bybitSide = pos.bybit.side;
        const binanceSide = pos.binance.side;

        // Positive rate: longs pay shorts
        // If we're LONG and rate is positive → we pay
        // If we're SHORT and rate is negative → we pay
        const bybitPaying = (bybitSide === 'LONG' && bybitRate > 0) || (bybitSide === 'SHORT' && bybitRate < 0);
        const binancePaying = (binanceSide === 'LONG' && binanceRate > 0) || (binanceSide === 'SHORT' && binanceRate < 0);

        if (bybitPaying && binancePaying) {
            onLog(`🔴 FUNDING ADVERSE on ${pos.pair}: paying on BOTH exchanges (BB: ${bybitRate.toFixed(4)}% / BN: ${binanceRate.toFixed(4)}%)`, 'error');
            onAlert({
                type: 'funding_adverse',
                symbol: pos.symbol,
                pair: pos.pair,
                bybitRate,
                binanceRate,
                bybitSide,
                binanceSide,
                action: 'review',
            });
        }

        // Check if the spread has flipped (we're now on the wrong side)
        const bybitIntervalH = parseInt(bybitTicker.data.result.list[0]?.fundingIntervalHour) || 8;
        const binanceIntervalH = binanceFundingIntervals[pos.symbol] || 8;
        const bybitHourly = bybitRate / bybitIntervalH;
        const binanceHourly = binanceRate / binanceIntervalH;
        const currentSpread = Math.abs(bybitHourly - binanceHourly);

        // Determine if our direction is still profitable
        const ourDirection = bybitSide === 'SHORT' ? 'short_bb' : 'long_bb';
        const optimalDirection = bybitHourly > binanceHourly ? 'short_bb' : 'long_bb';

        if (ourDirection !== optimalDirection && currentSpread > 0.001) {
            onLog(`⚠ SPREAD FLIPPED on ${pos.pair}: optimal is now ${optimalDirection === 'short_bb' ? 'Short BB → Long BN' : 'Short BN → Long BB'}`, 'warn');
            onAlert({
                type: 'spread_flip',
                symbol: pos.symbol,
                pair: pos.pair,
                currentSpread,
                ourDirection,
                optimalDirection,
                action: 'review',
            });
        }

    } catch {
        // Skip funding check on API failure
    }
}

/**
 * Auto-rebalance when delta drifts too far
 */
async function autoRebalance(pos, keys, bybitSize, binanceSize) {
    const diff = bybitSize - binanceSize;
    if (Math.abs(diff) < 0.0001) return;

    const rebalanceQty = roundQty(Math.abs(diff), pos.symbol);
    if (rebalanceQty === 0) return;

    onLog(`Auto-rebalancing ${pos.pair}: closing ${rebalanceQty} excess...`, 'warn');

    try {
        if (diff > 0) {
            // Bybit has more — close excess on Bybit
            const { closeBybitPosition } = await import('$lib/services/bybit.js');
            const closeSide = pos.bybit.side === 'LONG' ? 'Sell' : 'Buy';
            await closeBybitPosition({
                apiKey: keys.bybitKey,
                apiSecret: keys.bybitSecret,
                symbol: pos.symbol,
                side: closeSide,
                qty: rebalanceQty,
            });
            onLog(`Rebalanced: closed ${rebalanceQty} on Bybit`, 'success');
        } else {
            // Binance has more — close excess on Binance
            const { closeBinancePosition } = await import('$lib/services/binance.js');
            const closeSide = pos.binance.side === 'LONG' ? 'SELL' : 'BUY';
            await closeBinancePosition({
                apiKey: keys.binanceKey,
                apiSecret: keys.binanceSecret,
                symbol: pos.symbol,
                side: closeSide,
                qty: rebalanceQty,
            });
            onLog(`Rebalanced: closed ${rebalanceQty} on Binance`, 'success');
        }
    } catch (err) {
        onLog(`Rebalance failed: ${err.message}`, 'error');
    }
}