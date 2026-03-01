import { getCurrentState, roundQty } from './exchange.js';
import db from '../db.js';

const BYBIT_BASE = 'https://api.bybit.com';
const BINANCE_BASE = 'https://fapi.binance.com';

const DEFAULT_FEES = {
    bybitTaker: 0.00055,
    binanceTaker: 0.00050,
};

/**
 * Run 5 pre-trade profitability checks server-side.
 * Returns { pass, checks, adjustedSize, breakEvenHours, annualizedApr }
 */
export async function runPreflightChecks({
    symbol, pair, price,
    bybitHourly, binanceHourly, hourlySpread,
    bybitSide, binanceSide,
    size, leverage,
    feeConfig = DEFAULT_FEES,
}) {
    const checks = [];
    const { balances } = getCurrentState();
    let adjustedSize = size;
    let allPassed = true;

    // ── CHECK 1: Spread vs Fees ───────────────────────────────────────────
    const bybitFeeRate = feeConfig.bybitTaker * 100;
    const binanceFeeRate = feeConfig.binanceTaker * 100;
    const totalFeeRate = bybitFeeRate + binanceFeeRate;
    const roundTripFeeRate = totalFeeRate * 2;
    const spreadVsFee = hourlySpread > 0 && hourlySpread > totalFeeRate / 24;
    const breakEvenHours = hourlySpread > 0 ? Math.ceil(roundTripFeeRate / hourlySpread) : Infinity;

    checks.push({
        name: 'Spread vs Fees',
        pass: spreadVsFee,
        detail: `Hourly spread: ${hourlySpread.toFixed(4)}% | Entry fees: ${totalFeeRate.toFixed(3)}% | Break-even: ${breakEvenHours}h`,
        severity: spreadVsFee ? 'ok' : 'fail',
    });
    if (!spreadVsFee) allPassed = false;

    // ── CHECK 2: Funding Yield ────────────────────────────────────────────
    const annualizedApr = hourlySpread * 24 * 365;
    const yieldPass = annualizedApr >= 15;

    checks.push({
        name: 'Funding Yield',
        pass: yieldPass,
        detail: `Est. APR: ${annualizedApr.toFixed(1)}% | Min threshold: 15%`,
        severity: yieldPass ? 'ok' : annualizedApr >= 10 ? 'warn' : 'fail',
    });
    if (!yieldPass) allPassed = false;

    // ── CHECK 3: Liquidity Depth ──────────────────────────────────────────
    let liquidityPass = true;
    let liquidityDetail = '';

    try {
        const [bybitBook, binanceBook] = await Promise.allSettled([
            fetch(`${BYBIT_BASE}/v5/market/orderbook?category=linear&symbol=${symbol}&limit=5`).then(r => r.json()),
            fetch(`${BINANCE_BASE}/fapi/v1/depth?symbol=${symbol}&limit=5`).then(r => r.json()),
        ]);

        if (bybitBook.status === 'fulfilled' && binanceBook.status === 'fulfilled') {
            const bybitAsks = bybitBook.value.result.a || [];
            const bybitBids = bybitBook.value.result.b || [];
            const binanceAsks = binanceBook.value.asks || [];
            const binanceBids = binanceBook.value.bids || [];

            const bybitLiquidity = bybitSide === 'LONG'
                ? bybitAsks.slice(0, 3).reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0)
                : bybitBids.slice(0, 3).reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0);

            const binanceLiquidity = binanceSide === 'LONG'
                ? binanceAsks.slice(0, 3).reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0)
                : binanceBids.slice(0, 3).reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0);

            const minLiquidity = Math.min(bybitLiquidity, binanceLiquidity);

            if (size > minLiquidity) {
                adjustedSize = Math.floor(minLiquidity * 0.8);
                liquidityPass = adjustedSize > 0;
                liquidityDetail = `Available: BB $${bybitLiquidity.toFixed(0)} / BN $${binanceLiquidity.toFixed(0)} | Size reduced to $${adjustedSize}`;
            } else {
                liquidityDetail = `Available: BB $${bybitLiquidity.toFixed(0)} / BN $${binanceLiquidity.toFixed(0)} | Size $${size} OK`;
            }

            const bybitBestPrice = bybitSide === 'LONG'
                ? parseFloat(bybitAsks[0]?.[0] || price)
                : parseFloat(bybitBids[0]?.[0] || price);
            const binanceBestPrice = binanceSide === 'LONG'
                ? parseFloat(binanceAsks[0]?.[0] || price)
                : parseFloat(binanceBids[0]?.[0] || price);

            const bybitSlippage = Math.abs(bybitBestPrice - price) / price * 100;
            const binanceSlippage = Math.abs(binanceBestPrice - price) / price * 100;
            liquidityDetail += ` | Slippage: BB ~${bybitSlippage.toFixed(3)}% / BN ~${binanceSlippage.toFixed(3)}%`;
        } else {
            liquidityDetail = 'Could not fetch orderbook data';
        }
    } catch (err) {
        liquidityDetail = `Orderbook fetch failed: ${err.message}`;
    }

    checks.push({
        name: 'Liquidity Depth',
        pass: liquidityPass,
        detail: liquidityDetail,
        severity: liquidityPass ? (adjustedSize < size ? 'warn' : 'ok') : 'fail',
    });
    if (!liquidityPass) allPassed = false;

    // ── CHECK 4: Delta Bound ──────────────────────────────────────────────
    let deltaPass = true;
    let deltaDetail = '';

    try {
        const dbPositions = db.prepare(
            'SELECT notional FROM positions WHERE status = ? AND symbol = ?'
        ).all('open', symbol);

        const existingNotional = dbPositions.reduce((s, p) => s + (p.notional || 0), 0);
        const totalExposure = existingNotional + adjustedSize;
        const maxExposure = balances.totalBalance * 3;

        if (totalExposure > maxExposure) {
            deltaPass = false;
            deltaDetail = `Existing: $${existingNotional.toFixed(0)} + New: $${adjustedSize} = $${totalExposure.toFixed(0)} > Max: $${maxExposure.toFixed(0)}`;
        } else {
            deltaDetail = existingNotional > 0
                ? `Existing: $${existingNotional.toFixed(0)} + New: $${adjustedSize} = $${totalExposure.toFixed(0)} (Max: $${maxExposure.toFixed(0)})`
                : `No existing positions on ${pair}`;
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

    // ── CHECK 5: Balance ──────────────────────────────────────────────────
    const marginRequired = adjustedSize / leverage;
    const bybitOk = balances.bybitBalance >= marginRequired;
    const binanceOk = balances.binanceBalance >= marginRequired;
    const balancePass = bybitOk && binanceOk;

    checks.push({
        name: 'Balance',
        pass: balancePass,
        detail: `Need $${marginRequired.toFixed(2)} per exchange | BB: $${balances.bybitBalance.toFixed(2)} ${bybitOk ? '✓' : '✗'} | BN: $${balances.binanceBalance.toFixed(2)} ${binanceOk ? '✓' : '✗'}`,
        severity: balancePass ? 'ok' : 'fail',
    });
    if (!balancePass) allPassed = false;

    return { pass: allPassed, checks, adjustedSize, breakEvenHours, annualizedApr };
}
