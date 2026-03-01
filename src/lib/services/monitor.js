import { get } from 'svelte/store';
import { apiKeys, positions, balances, fundingData } from '$lib/store.js';
import { API_BASE } from '$lib/config.js';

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
 * Alert if funding rate flips against your position (uses SSE store data)
 */
async function checkFundingDirection(pos, keys) {
    if (!pos.bybit || !pos.binance) return;

    const opp = get(fundingData).find(o => o.symbol === pos.symbol);
    if (!opp) return; // symbol not in current SSE data

    const bybitRate = opp.bybitRate;
    const binanceRate = opp.binanceRate;
    const bybitHourly = opp.bybitHourly;
    const binanceHourly = opp.binanceHourly;

    const bybitSide = pos.bybit.side;
    const binanceSide = pos.binance.side;

    // Positive rate: longs pay shorts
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
    const currentSpread = Math.abs(bybitHourly - binanceHourly);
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
}

/**
 * Auto-rebalance when delta drifts too far
 */
async function autoRebalance(pos, keys, bybitSize, binanceSize) {
    const diff = bybitSize - binanceSize;
    if (Math.abs(diff) < 0.0001) return;

    onLog(`Auto-rebalancing ${pos.pair}: closing ${Math.abs(diff).toFixed(6)} excess...`, 'warn');

    try {
        const exchange = diff > 0 ? 'bybit' : 'binance';
        const positionSide = diff > 0 ? pos.bybit.side : pos.binance.side;

        const res = await fetch(`${API_BASE}/rebalance`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ exchange, symbol: pos.symbol, positionSide, excessQty: Math.abs(diff) }),
        });
        const result = await res.json();
        if (!result.ok) throw new Error(result.error || 'Rebalance failed');
        onLog(`Rebalanced: closed ${result.closedQty} on ${exchange}`, 'success');
    } catch (err) {
        onLog(`Rebalance failed: ${err.message}`, 'error');
    }
}
