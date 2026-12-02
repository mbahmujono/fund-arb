import { getCurrentState, roundQty, validateOrder } from './exchange.js';
import db from '../db.js';

const BYBIT_BASE = 'https://api.bybit.com';
const BINANCE_BASE = 'https://fapi.binance.com';

const DEFAULT_FEES = {
    bybitTaker: 0.00055,
    binanceTaker: 0.00050,
};

// Entry rules. Override per request with `entryConfig`.
export const DEFAULT_ENTRY_CONFIG = {
    // How long you expect to hold a position. Spreads rarely last; be honest here.
    expectedHoldHours: 24,
    // Expected funding over the hold must beat the full round-trip cost by this multiple.
    minEdgeMultiple: 1.5,
    // Minimum annualised spread.
    minApr: 15,
    // Orderbook levels to walk when estimating slippage.
    depthLevels: 50,
    // Never take more than this share of the visible book on either side.
    maxBookShare: 0.3,
};

/**
 * Walk one side of an orderbook to fill `notional` USD.
 * levels: [[price, qty], ...] best first. Returns { vwap, filledNotional }.
 */
export function walkBook(levels, notional) {
    let remaining = notional;
    let qty = 0;
    let cost = 0;
    for (const [p, q] of levels) {
        const price = parseFloat(p);
        const levelNotional = price * parseFloat(q);
        const take = Math.min(remaining, levelNotional);
        cost += take;
        qty += take / price;
        remaining -= take;
        if (remaining <= 1e-9) break;
    }
    return { vwap: qty > 0 ? cost / qty : 0, filledNotional: notional - Math.max(remaining, 0) };
}

/**
 * Full cost of a round trip, in % of notional:
 *   4 taker fees (open + close on both exchanges)
 * + entry slippage on both legs, counted twice (assume the exit costs the same)
 * + the cross-exchange price gap you pay up front (only when it is against you)
 */
export function roundTripCostPct({ feeConfig, entrySlippagePct = 0, basisPct = 0 }) {
    const feesPct = (feeConfig.bybitTaker + feeConfig.binanceTaker) * 2 * 100;
    const slippagePct = entrySlippagePct * 2;
    const basisCostPct = Math.max(basisPct, 0);
    return { feesPct, slippagePct, basisCostPct, totalPct: feesPct + slippagePct + basisCostPct };
}

/**
 * Funding you earn per hour for a given direction, in %/h.
 * Positive = you collect, negative = you pay.
 */
export function signedHourlyEdge({ bybitSide, bybitHourly, binanceHourly }) {
    return bybitSide === 'SHORT' ? bybitHourly - binanceHourly : binanceHourly - bybitHourly;
}

/**
 * Run pre-trade checks server-side.
 * Returns { pass, checks, adjustedSize, breakEvenHours, annualizedApr, roundTripCostPct, expectedFundingPct }
 */
export async function runPreflightChecks({
    symbol, pair, price,
    bybitHourly, binanceHourly, hourlySpread,
    bybitSide, binanceSide,
    size, leverage,
    feeConfig = DEFAULT_FEES,
    entryConfig = {},
}) {
    const cfg = { ...DEFAULT_ENTRY_CONFIG, ...entryConfig };
    const fees = { ...DEFAULT_FEES, ...feeConfig };
    const checks = [];
    const { balances } = getCurrentState();
    let adjustedSize = size;
    let allPassed = true;

    // ── CHECK: Direction — the side we short must be the one paying more per hour ──
    const signedEdge = signedHourlyEdge({ bybitSide, bybitHourly, binanceHourly });
    const directionOk = signedEdge > 0;
    checks.push({
        name: 'Direction',
        pass: directionOk,
        detail: directionOk
            ? `This direction earns ${signedEdge.toFixed(4)}%/h`
            : `This direction PAYS ${Math.abs(signedEdge).toFixed(4)}%/h — flip the sides`,
        severity: directionOk ? 'ok' : 'fail',
    });
    if (!directionOk) allPassed = false;

    // ── Orderbooks (used by liquidity, slippage and fee checks) ───────────
    let bybitBook = null;
    let binanceBook = null;
    try {
        const [bb, bn] = await Promise.allSettled([
            fetch(`${BYBIT_BASE}/v5/market/orderbook?category=linear&symbol=${symbol}&limit=${cfg.depthLevels}`).then(r => r.json()),
            fetch(`${BINANCE_BASE}/fapi/v1/depth?symbol=${symbol}&limit=${cfg.depthLevels}`).then(r => r.json()),
        ]);
        if (bb.status === 'fulfilled' && bb.value?.result) {
            bybitBook = { asks: bb.value.result.a || [], bids: bb.value.result.b || [] };
        }
        if (bn.status === 'fulfilled' && Array.isArray(bn.value?.asks)) {
            binanceBook = { asks: bn.value.asks, bids: bn.value.bids || [] };
        }
    } catch { /* handled below */ }

    // ── Liquidity, slippage and price gap ─────────────────────────────────
    let liquidityPass = true;
    let liquidityDetail = '';
    let entrySlippagePct = 0;
    let basisPct = 0;

    if (bybitBook && binanceBook && bybitBook.asks.length && binanceBook.asks.length) {
        const bybitLevels = bybitSide === 'LONG' ? bybitBook.asks : bybitBook.bids;
        const binanceLevels = binanceSide === 'LONG' ? binanceBook.asks : binanceBook.bids;
        const depthOf = (lv) => lv.reduce((s, [p, q]) => s + parseFloat(p) * parseFloat(q), 0);
        const bybitDepth = depthOf(bybitLevels);
        const binanceDepth = depthOf(binanceLevels);
        const maxSize = Math.floor(Math.min(bybitDepth, binanceDepth) * cfg.maxBookShare);

        if (size > maxSize) {
            adjustedSize = maxSize;
            liquidityDetail = `Book: BB $${bybitDepth.toFixed(0)} / BN $${binanceDepth.toFixed(0)} | Size reduced to $${adjustedSize}`;
        } else {
            liquidityDetail = `Book: BB $${bybitDepth.toFixed(0)} / BN $${binanceDepth.toFixed(0)} | Size $${size} OK`;
        }
        liquidityPass = adjustedSize > 0;

        const mid = (book) => (parseFloat(book.asks[0]?.[0] || price) + parseFloat(book.bids[0]?.[0] || price)) / 2;
        const bybitMid = mid(bybitBook);
        const binanceMid = mid(binanceBook);
        const slip = (vwap, m) => (vwap > 0 ? Math.abs(vwap - m) / m * 100 : 0);
        const bybitSlip = slip(walkBook(bybitLevels, adjustedSize).vwap, bybitMid);
        const binanceSlip = slip(walkBook(binanceLevels, adjustedSize).vwap, binanceMid);
        entrySlippagePct = bybitSlip + binanceSlip;

        // Buying the dearer exchange and selling the cheaper one costs you that gap
        // when the two prices converge.
        const longMid = bybitSide === 'LONG' ? bybitMid : binanceMid;
        const shortMid = bybitSide === 'LONG' ? binanceMid : bybitMid;
        basisPct = (longMid - shortMid) / ((longMid + shortMid) / 2) * 100;

        liquidityDetail += ` | Slippage: BB ~${bybitSlip.toFixed(3)}% / BN ~${binanceSlip.toFixed(3)}%`
            + ` | Price gap ${basisPct >= 0 ? 'against' : 'for'} you ${Math.abs(basisPct).toFixed(3)}%`;
    } else {
        liquidityPass = false;
        liquidityDetail = 'Could not fetch both orderbooks — not trading blind';
    }

    // ── CHECK: Tradable on both exchanges (status, step, min/max qty, min notional) ──
    const qty = roundQty(adjustedSize / price, symbol);
    const orderCheck = validateOrder(symbol, qty, price);
    checks.push({
        name: 'Tradable',
        pass: orderCheck.ok,
        detail: orderCheck.ok ? `Qty ${qty} accepted by both exchanges` : orderCheck.problems.join(' | '),
        severity: orderCheck.ok ? 'ok' : 'fail',
    });
    if (!orderCheck.ok) allPassed = false;

    // ── CHECK: Spread vs full round-trip cost ─────────────────────────────
    const cost = roundTripCostPct({ feeConfig: fees, entrySlippagePct, basisPct });
    const expectedFundingPct = Math.max(signedEdge, 0) * cfg.expectedHoldHours;
    const breakEvenHours = signedEdge > 0 ? Math.ceil(cost.totalPct / signedEdge) : Infinity;
    const spreadVsFee = expectedFundingPct >= cost.totalPct * cfg.minEdgeMultiple;

    checks.push({
        name: 'Spread vs Fees',
        pass: spreadVsFee,
        detail: `Funding over ${cfg.expectedHoldHours}h: ${expectedFundingPct.toFixed(3)}%`
            + ` | Round-trip cost: ${cost.totalPct.toFixed(3)}% (fees ${cost.feesPct.toFixed(3)}% + slippage ${cost.slippagePct.toFixed(3)}% + gap ${cost.basisCostPct.toFixed(3)}%)`
            + ` | Need ${cfg.minEdgeMultiple}x | Break-even: ${breakEvenHours}h`,
        severity: spreadVsFee ? 'ok' : 'fail',
    });
    if (!spreadVsFee) allPassed = false;

    // ── CHECK: Funding Yield ──────────────────────────────────────────────
    const annualizedApr = hourlySpread * 24 * 365;
    const yieldPass = annualizedApr >= cfg.minApr;
    checks.push({
        name: 'Funding Yield',
        pass: yieldPass,
        detail: `Est. APR: ${annualizedApr.toFixed(1)}% | Min threshold: ${cfg.minApr}%`,
        severity: yieldPass ? 'ok' : annualizedApr >= cfg.minApr * 0.66 ? 'warn' : 'fail',
    });
    if (!yieldPass) allPassed = false;

    checks.push({
        name: 'Liquidity Depth',
        pass: liquidityPass,
        detail: liquidityDetail,
        severity: liquidityPass ? (adjustedSize < size ? 'warn' : 'ok') : 'fail',
    });
    if (!liquidityPass) allPassed = false;

    // ── CHECK: Delta Bound ────────────────────────────────────────────────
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

    // ── CHECK: Balance ────────────────────────────────────────────────────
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

    return {
        pass: allPassed, checks, adjustedSize, breakEvenHours, annualizedApr,
        roundTripCostPct: cost.totalPct, expectedFundingPct,
    };
}
