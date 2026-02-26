import axios from 'axios';
import { BYBIT_BASE, BINANCE_BASE, API_BASE } from '$lib/config.js';
import { get } from 'svelte/store';
import { feeConfig, balances } from '$lib/store.js';

/**
 * Pre-trade profitability checks
 * Returns { pass: boolean, checks: [], adjustedQty: number }
 */
export async function runPreflightChecks({ symbol, pair, price, bybitHourly, binanceHourly, hourlySpread, bybitSide, binanceSide, size, leverage }) {
    const checks = [];
    const fees = get(feeConfig);
    const bal = get(balances);

    let adjustedSize = size;
    let allPassed = true;

    // ============ CHECK 1: Spread vs Fees ============
    const bybitFeeRate = fees.bybitTaker * 100;   // as percentage
    const binanceFeeRate = fees.binanceTaker * 100;
    const totalFeeRate = bybitFeeRate + binanceFeeRate; // one-way fees
    const roundTripFeeRate = totalFeeRate * 2;          // entry + exit

    const spreadVsFee = hourlySpread > 0 && hourlySpread > (totalFeeRate / 24);
    // How many hours to break even on round-trip fees
    const breakEvenHours = hourlySpread > 0 ? Math.ceil(roundTripFeeRate / hourlySpread) : Infinity;

    checks.push({
        name: 'Spread vs Fees',
        pass: spreadVsFee,
        detail: `Hourly spread: ${hourlySpread.toFixed(4)}% | Entry fees: ${totalFeeRate.toFixed(3)}% | Break-even: ${breakEvenHours}h`,
        severity: spreadVsFee ? 'ok' : 'fail',
    });

    if (!spreadVsFee) allPassed = false;

    // ============ CHECK 2: Funding Yield ============
    const annualizedApr = hourlySpread * 24 * 365;
    const minApr = 15; // minimum 15% APR to be worth it
    const yieldPass = annualizedApr >= minApr;

    checks.push({
        name: 'Funding Yield',
        pass: yieldPass,
        detail: `Est. APR: ${annualizedApr.toFixed(1)}% | Min threshold: ${minApr}%`,
        severity: yieldPass ? 'ok' : annualizedApr >= 10 ? 'warn' : 'fail',
    });

    if (!yieldPass) allPassed = false;

    // ============ CHECK 3: Liquidity Depth ============
    let liquidityPass = true;
    let liquidityDetail = '';

    try {
        const [bybitBook, binanceBook] = await Promise.all([
            axios.get(`${BYBIT_BASE}/v5/market/orderbook`, { params: { category: 'linear', symbol, limit: 5 } }),
            axios.get(`${BINANCE_BASE}/fapi/v1/depth`, { params: { symbol, limit: 5 } }),   
        ]);

        // Get top-of-book volume in USDT
        const bybitAsks = bybitBook.data.result.a || [];
        const bybitBids = bybitBook.data.result.b || [];
        const binanceAsks = binanceBook.data.asks || [];
        const binanceBids = binanceBook.data.bids || [];

        // For the buy side (long), check asks. For sell (short), check bids
        const bybitLiquidity = bybitSide === 'LONG'
            ? bybitAsks.slice(0, 3).reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0)
            : bybitBids.slice(0, 3).reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0);

        const binanceLiquidity = binanceSide === 'LONG'
            ? binanceAsks.slice(0, 3).reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0)
            : binanceBids.slice(0, 3).reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0);

        const minLiquidity = Math.min(bybitLiquidity, binanceLiquidity);

        // If our size exceeds available liquidity, reduce
        if (size > minLiquidity) {
            adjustedSize = Math.floor(minLiquidity * 0.8); // use 80% of available
            liquidityPass = adjustedSize > 0;
            liquidityDetail = `Available: BB $${bybitLiquidity.toFixed(0)} / BN $${binanceLiquidity.toFixed(0)} | Size reduced to $${adjustedSize}`;
        } else {
            liquidityDetail = `Available: BB $${bybitLiquidity.toFixed(0)} / BN $${binanceLiquidity.toFixed(0)} | Size $${size} OK`;
        }

        // Also calculate estimated slippage
        const bybitBestPrice = bybitSide === 'LONG'
            ? parseFloat(bybitAsks[0]?.[0] || price)
            : parseFloat(bybitBids[0]?.[0] || price);
        const binanceBestPrice = binanceSide === 'LONG'
            ? parseFloat(binanceAsks[0]?.[0] || price)
            : parseFloat(binanceBids[0]?.[0] || price);

        const bybitSlippage = Math.abs(bybitBestPrice - price) / price * 100;
        const binanceSlippage = Math.abs(binanceBestPrice - price) / price * 100;

        liquidityDetail += ` | Slippage: BB ~${bybitSlippage.toFixed(3)}% / BN ~${binanceSlippage.toFixed(3)}%`;
    } catch (err) {
        liquidityDetail = `Could not fetch orderbook: ${err.message}`;
        liquidityPass = true; // don't block on orderbook failure
    }

    checks.push({
        name: 'Liquidity Depth',
        pass: liquidityPass,
        detail: liquidityDetail,
        severity: liquidityPass ? (adjustedSize < size ? 'warn' : 'ok') : 'fail',
    });

    if (!liquidityPass) allPassed = false;

    // ============ CHECK 4: Delta Bound ============
    // Check if we already have open positions on this symbol
    let deltaPass = true;
    let deltaDetail = '';

    try {
        const dbPositions = await fetch(`${API_BASE}/positions?status=open&symbol=${symbol}`).then(r => r.json());  
        if (dbPositions.length > 0) {
            const existingNotional = dbPositions.reduce((s, p) => s + (p.notional || 0), 0);
            const totalExposure = existingNotional + adjustedSize;
            const maxExposure = bal.totalBalance * 3; // max 3x total balance

            if (totalExposure > maxExposure) {
                deltaPass = false;
                deltaDetail = `Existing: $${existingNotional.toFixed(0)} + New: $${adjustedSize} = $${totalExposure.toFixed(0)} > Max: $${maxExposure.toFixed(0)}`;
            } else {
                deltaDetail = `Existing: $${existingNotional.toFixed(0)} + New: $${adjustedSize} = $${totalExposure.toFixed(0)} (Max: $${maxExposure.toFixed(0)})`;
            }
        } else {
            deltaDetail = `No existing positions on ${pair}`;
        }
    } catch {
        deltaDetail = 'DB check skipped';
    }

    checks.push({
        name: 'Delta Bound',
        pass: deltaPass,
        detail: deltaDetail,
        severity: deltaPass ? 'ok' : 'fail',
    });

    if (!deltaPass) allPassed = false;

    // ============ CHECK 5: Balance ============
    const marginRequired = adjustedSize / leverage;
    const marginPerExchange = marginRequired; // need margin on both sides
    const bybitOk = bal.bybitBalance >= marginPerExchange;
    const binanceOk = bal.binanceBalance >= marginPerExchange;
    const balancePass = bybitOk && binanceOk;

    checks.push({
        name: 'Balance',
        pass: balancePass,
        detail: `Need $${marginPerExchange.toFixed(2)} per exchange | BB: $${bal.bybitBalance.toFixed(2)} ${bybitOk ? '✓' : '✗'} | BN: $${bal.binanceBalance.toFixed(2)} ${binanceOk ? '✓' : '✗'}`,
        severity: balancePass ? 'ok' : 'fail',
    });

    if (!balancePass) allPassed = false;

    return {
        pass: allPassed,
        checks,
        adjustedSize,
        breakEvenHours,
        annualizedApr,
    };
}