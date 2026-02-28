import { API_BASE } from '$lib/config.js';
import { getBybitAllClosedPnl, getBybitFundingIncome } from './bybit.js';
import { getBinanceAllIncome } from './binance.js';

const MATCH_WINDOW_MS = 5 * 60 * 1000; // 5 min

function matchRecords(bybitList, binanceList) {
    const binanceBySymbol = {};
    for (const b of binanceList) {
        (binanceBySymbol[b.symbol] ||= []).push(b);
    }

    const matched = [], unmatched = [];
    const used = new Set();

    for (const bybit of bybitList) {
        const closeTime = parseInt(bybit.updatedTime);
        const candidates = binanceBySymbol[bybit.symbol] || [];
        let best = null, bestDelta = Infinity;

        for (const bn of candidates) {
            const delta = Math.abs(parseInt(bn.time) - closeTime);
            const key = `${bybit.symbol}_${bn.time}`;
            if (delta < MATCH_WINDOW_MS && delta < bestDelta && !used.has(key)) {
                best = bn;
                bestDelta = delta;
            }
        }

        if (best) {
            used.add(`${bybit.symbol}_${best.time}`);
            matched.push({ bybit, binance: best });
        } else {
            unmatched.push(bybit);
        }
    }
    return { matched, unmatched };
}

function buildPosition({ bybit, binance }) {
    const symbol = bybit.symbol;
    const qty = parseFloat(bybit.qty);
    const entryPrice = parseFloat(bybit.avgEntryPrice);
    const notional = qty * entryPrice;
    const bybitSide = bybit.side === 'Buy' ? 'LONG' : 'SHORT';
    const closePnl = parseFloat(bybit.closedPnl) + parseFloat(binance.income);
    const estFees = notional * (0.00055 + 0.00050) * 2; // taker open+close both legs

    return {
        arb_id: `sync_${symbol}_${bybit.createdTime}`,
        symbol,
        pair: symbol.replace('USDT', '/USDT'),
        bybit_side: bybitSide,
        binance_side: bybitSide === 'LONG' ? 'SHORT' : 'LONG',
        bybit_entry_price: entryPrice,
        binance_entry_price: entryPrice,
        qty,
        notional,
        leverage: 10,
        opened_at: new Date(parseInt(bybit.createdTime)).toISOString(),
        closed_at: new Date(parseInt(bybit.updatedTime)).toISOString(),
        status: 'closed',
        close_pnl: closePnl,
        total_funding: 0,
        total_fees: estFees,
        net_pnl: closePnl - estFees,
    };
}

function assignArbId(timeMs, positions) {
    for (const p of positions) {
        const open = new Date(p.opened_at).getTime();
        const close = new Date(p.closed_at).getTime();
        if (timeMs >= open && timeMs <= close) return p.arb_id;
    }
    return null;
}

export async function syncFromExchanges(keys, onLog) {
    onLog('Fetching Bybit closed PnL...', 'info');
    const bybitClosed = await getBybitAllClosedPnl(keys.bybitKey, keys.bybitSecret);
    onLog(`Got ${bybitClosed.length} Bybit records`, 'info');

    onLog('Fetching Binance realized PnL...', 'info');
    const binanceClosed = await getBinanceAllIncome(keys.binanceKey, keys.binanceSecret, 'REALIZED_PNL');
    onLog(`Got ${binanceClosed.length} Binance records`, 'info');

    const { matched, unmatched } = matchRecords(bybitClosed, binanceClosed);
    onLog(`Matched: ${matched.length} pairs | Unmatched (Bybit-only): ${unmatched.length}`, 'warn');

    const positionRecords = matched.map(buildPosition);

    onLog('Inserting positions into DB...', 'info');
    const posRes = await fetch(`${API_BASE}/sync/positions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positions: positionRecords }),
    }).then(r => r.json());
    onLog(`Positions: ${posRes.inserted} inserted (duplicates skipped)`, 'success');

    // Fetch and insert funding for all matched symbols
    const symbols = [...new Set(positionRecords.map(p => p.symbol))];
    const allFunding = [];

    for (const symbol of symbols) {
        onLog(`Fetching funding: ${symbol}`, 'info');
        const [bbFund, bnFund] = await Promise.all([
            getBybitFundingIncome(keys.bybitKey, keys.bybitSecret, symbol),
            getBinanceAllIncome(keys.binanceKey, keys.binanceSecret, 'FUNDING_FEE', 1000)
                .then(list => list.filter(f => f.symbol === symbol)),
        ]);

        const symPos = positionRecords.filter(p => p.symbol === symbol);

        for (const f of bbFund) {
            const t = parseInt(f.time);
            allFunding.push({
                arb_id: assignArbId(t, symPos) || `sync_funding_${symbol}_${t}`,
                exchange: 'bybit',
                symbol,
                side: f.side,
                funding_rate: f.feeRate,
                amount: f.amount,
                interval_h: 8,
                settled_at: new Date(t).toISOString(),
            });
        }
        for (const f of bnFund) {
            const t = parseInt(f.time);
            const matchedPos = symPos[0];
            allFunding.push({
                arb_id: assignArbId(t, symPos) || `sync_funding_${symbol}_${t}`,
                exchange: 'binance',
                symbol,
                side: matchedPos?.binance_side || 'SHORT',
                funding_rate: null,
                amount: parseFloat(f.income),
                interval_h: 8,
                settled_at: new Date(t).toISOString(),
            });
        }
    }

    if (allFunding.length > 0) {
        onLog(`Inserting ${allFunding.length} funding records...`, 'info');
        await fetch(`${API_BASE}/funding/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ records: allFunding }),
        });
    }

    // Update position total_funding + net_pnl
    onLog('Updating position funding totals...', 'info');
    for (const pos of positionRecords) {
        const fundRows = await fetch(`${API_BASE}/funding?arb_id=${pos.arb_id}&limit=500`).then(r => r.json());
        const totalFunding = fundRows.reduce((s, f) => s + (f.amount || 0), 0);
        await fetch(`${API_BASE}/positions/${pos.arb_id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                total_funding: totalFunding,
                net_pnl: pos.close_pnl + totalFunding - pos.total_fees,
            }),
        });
    }

    onLog(`Sync complete: ${positionRecords.length} positions, ${allFunding.length} funding records`, 'success');
    return { positions: positionRecords.length, funding: allFunding.length, unmatched: unmatched.length };
}
