import { Router } from 'express';
import db from './db.js';
import {
    addClient, removeClient, getCurrentState, setApiKeys, clearApiKeys, getApiKeys, runFetchCycle,
} from './services/exchange.js';
import { runPreflightChecks } from './services/preflight.js';
import { executeArbitrage, smartClose } from './services/executor.js';
import { getBybitBalance, getBybitAllClosedPnl, getBybitFundingIncome, closeBybitPosition } from './services/bybit.js';
import { getBinanceBalance, getBinanceAllIncome, closeBinancePosition } from './services/binance.js';
import { getExitConfig, setExitConfig, getExitStatus } from './services/exitMonitor.js';

const router = Router();

// ============ TRADES ============

// Record a trade
router.post('/trades', (req, res) => {
    const { arb_id, exchange, symbol, side, qty, price, notional, leverage, fee, order_id, action } = req.body;

    const stmt = db.prepare(`
    INSERT INTO trades (arb_id, exchange, symbol, side, qty, price, notional, leverage, fee, order_id, action)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

    const result = stmt.run(arb_id, exchange, symbol, side, qty, price, notional, leverage, fee, order_id, action);
    res.json({ id: result.lastInsertRowid });
});

// Get trades, optionally filtered
router.get('/trades', (req, res) => {
    const { arb_id, symbol, action, limit = 100, offset = 0 } = req.query;
    let sql = 'SELECT * FROM trades WHERE 1=1';
    const params = [];

    if (arb_id) { sql += ' AND arb_id = ?'; params.push(arb_id); }
    if (symbol) { sql += ' AND symbol = ?'; params.push(symbol); }
    if (action) { sql += ' AND action = ?'; params.push(action); }

    sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));

    res.json(db.prepare(sql).all(...params));
});

// ============ POSITIONS ============

// Create position
router.post('/positions', (req, res) => {
    const { arb_id, symbol, pair, bybit_side, binance_side, bybit_entry_price, binance_entry_price, qty, notional, leverage } = req.body;

    const stmt = db.prepare(`
    INSERT INTO positions (arb_id, symbol, pair, bybit_side, binance_side, bybit_entry_price, binance_entry_price, qty, notional, leverage)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

    const result = stmt.run(arb_id, symbol, pair, bybit_side, binance_side, bybit_entry_price, binance_entry_price, qty, notional, leverage);
    res.json({ id: result.lastInsertRowid, arb_id });
});

// List positions
router.get('/positions', (req, res) => {
    const { status, symbol, limit = 50, offset = 0 } = req.query;
    let sql = 'SELECT * FROM positions WHERE 1=1';
    const params = [];

    if (status) { sql += ' AND status = ?'; params.push(status); }
    if (symbol) { sql += ' AND symbol = ?'; params.push(symbol); }

    sql += ' ORDER BY opened_at DESC LIMIT ? OFFSET ?';
    params.push(parseInt(limit), parseInt(offset));

    res.json(db.prepare(sql).all(...params));
});

// Get single position with trades and funding
router.get('/positions/:arb_id', (req, res) => {
    const { arb_id } = req.params;

    const position = db.prepare('SELECT * FROM positions WHERE arb_id = ?').get(arb_id);
    if (!position) return res.status(404).json({ error: 'Position not found' });

    const trades = db.prepare('SELECT * FROM trades WHERE arb_id = ? ORDER BY created_at').all(arb_id);
    const funding = db.prepare('SELECT * FROM funding_history WHERE arb_id = ? ORDER BY settled_at').all(arb_id);

    res.json({ ...position, trades, funding });
});

// Update position (close, update funding)
router.patch('/positions/:arb_id', (req, res) => {
    const { arb_id } = req.params;
    const fields = req.body;

    const allowed = ['status', 'closed_at', 'close_pnl', 'total_funding', 'total_fees', 'net_pnl'];
    const updates = [];
    const params = [];

    for (const [key, val] of Object.entries(fields)) {
        if (allowed.includes(key)) {
            updates.push(`${key} = ?`);
            params.push(val);
        }
    }

    if (updates.length === 0) return res.status(400).json({ error: 'No valid fields' });

    params.push(arb_id);
    db.prepare(`UPDATE positions SET ${updates.join(', ')} WHERE arb_id = ?`).run(...params);

    const updated = db.prepare('SELECT * FROM positions WHERE arb_id = ?').get(arb_id);
    res.json(updated);
});

// ============ FUNDING ============

// Record funding payment (upsert by exchange+symbol+settled_at)
router.post('/funding', (req, res) => {
    const { arb_id, exchange, symbol, side, funding_rate, amount, interval_h, settled_at } = req.body;

    const stmt = db.prepare(`
    INSERT INTO funding_history (arb_id, exchange, symbol, side, funding_rate, amount, interval_h, settled_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(exchange, symbol, settled_at) DO UPDATE SET
      amount = excluded.amount,
      funding_rate = excluded.funding_rate
  `);

    const result = stmt.run(arb_id, exchange, symbol, side, funding_rate, amount, interval_h, settled_at);
    res.json({ id: result.lastInsertRowid });
});

// Batch record funding
router.post('/funding/batch', (req, res) => {
    const { records } = req.body;
    if (!Array.isArray(records)) return res.status(400).json({ error: 'records must be an array' });

    const stmt = db.prepare(`
    INSERT INTO funding_history (arb_id, exchange, symbol, side, funding_rate, amount, interval_h, settled_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(exchange, symbol, settled_at) DO UPDATE SET
      amount = excluded.amount,
      funding_rate = excluded.funding_rate
  `);

    const insertMany = db.transaction((items) => {
        for (const r of items) {
            stmt.run(r.arb_id, r.exchange, r.symbol, r.side, r.funding_rate, r.amount, r.interval_h, r.settled_at);
        }
    });

    insertMany(records);
    res.json({ inserted: records.length });
});

// Get funding history
router.get('/funding', (req, res) => {
    const { arb_id, symbol, limit = 100 } = req.query;
    let sql = 'SELECT * FROM funding_history WHERE 1=1';
    const params = [];

    if (arb_id) { sql += ' AND arb_id = ?'; params.push(arb_id); }
    if (symbol) { sql += ' AND symbol = ?'; params.push(symbol); }

    sql += ' ORDER BY settled_at DESC LIMIT ?';
    params.push(parseInt(limit));

    res.json(db.prepare(sql).all(...params));
});

// Funding summary grouped by day
router.get('/funding/summary', (req, res) => {
    const { symbol, days = 30 } = req.query;

    let sql = `
    SELECT 
      date(settled_at) as date,
      symbol,
      SUM(amount) as total_funding,
      COUNT(*) as payment_count
    FROM funding_history
    WHERE settled_at >= datetime('now', ?)
  `;
    const params = [`-${parseInt(days)} days`];

    if (symbol) { sql += ' AND symbol = ?'; params.push(symbol); }

    sql += ' GROUP BY date(settled_at), symbol ORDER BY date DESC';

    res.json(db.prepare(sql).all(...params));
});

// ============ SNAPSHOTS ============

// Save snapshot
router.post('/snapshots', (req, res) => {
    const { bybit_balance, binance_balance, total_balance, total_deployed, unrealized_pnl, open_positions } = req.body;

    const stmt = db.prepare(`
    INSERT INTO snapshots (bybit_balance, binance_balance, total_balance, total_deployed, unrealized_pnl, open_positions)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

    const result = stmt.run(bybit_balance, binance_balance, total_balance, total_deployed, unrealized_pnl, open_positions);
    res.json({ id: result.lastInsertRowid });
});

// Get snapshots for equity curve
router.get('/snapshots', (req, res) => {
    const { days = 30, limit = 1000 } = req.query;

    const rows = db.prepare(`
    SELECT * FROM snapshots
    WHERE captured_at >= datetime('now', ?)
    ORDER BY captured_at ASC
    LIMIT ?
  `).all(`-${parseInt(days)} days`, parseInt(limit));

    res.json(rows);
});

// ============ SYNC (backfill from exchange history) ============

router.post('/sync/positions', (req, res) => {
    const { positions } = req.body;
    if (!Array.isArray(positions)) return res.status(400).json({ error: 'positions must be array' });

    const stmt = db.prepare(`
        INSERT OR IGNORE INTO positions
        (arb_id, symbol, pair, bybit_side, binance_side, bybit_entry_price,
         binance_entry_price, qty, notional, leverage, opened_at,
         closed_at, status, close_pnl, total_funding, total_fees, net_pnl)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);

    db.transaction((items) => {
        for (const p of items) stmt.run(
            p.arb_id, p.symbol, p.pair,
            p.bybit_side, p.binance_side,
            p.bybit_entry_price, p.binance_entry_price,
            p.qty, p.notional, p.leverage,
            p.opened_at, p.closed_at, p.status,
            p.close_pnl, p.total_funding, p.total_fees, p.net_pnl
        );
    })(positions);

    res.json({ inserted: positions.length });
});

// Full sync: fetch exchange history and backfill DB
router.post('/sync', async (req, res) => {
    const keys = getApiKeys();
    if (!keys) return res.status(401).json({ error: 'API keys not set' });

    const logs = [];
    const log = (msg, type = 'info') => logs.push({ msg, type });
    const MATCH_WINDOW_MS = 5 * 60 * 1000;

    try {
        log('Fetching Bybit closed PnL...', 'info');
        const bybitClosed = await getBybitAllClosedPnl(keys.bybitKey, keys.bybitSecret);
        log(`Got ${bybitClosed.length} Bybit records`, 'info');

        log('Fetching Binance realized PnL...', 'info');
        const binanceClosed = await getBinanceAllIncome(keys.binanceKey, keys.binanceSecret, 'REALIZED_PNL');
        log(`Got ${binanceClosed.length} Binance records`, 'info');

        // Match Bybit → Binance records by symbol + close time
        const binanceBySymbol = {};
        for (const b of binanceClosed) (binanceBySymbol[b.symbol] ||= []).push(b);

        const matched = [], unmatched = [];
        const used = new Set();
        for (const bybit of bybitClosed) {
            const closeTime = parseInt(bybit.updatedTime);
            const candidates = binanceBySymbol[bybit.symbol] || [];
            let best = null, bestDelta = Infinity;
            for (const bn of candidates) {
                const delta = Math.abs(parseInt(bn.time) - closeTime);
                const key = `${bybit.symbol}_${bn.time}`;
                if (delta < MATCH_WINDOW_MS && delta < bestDelta && !used.has(key)) { best = bn; bestDelta = delta; }
            }
            if (best) { used.add(`${bybit.symbol}_${best.time}`); matched.push({ bybit, binance: best }); }
            else unmatched.push(bybit);
        }
        log(`Matched: ${matched.length} pairs | Unmatched (Bybit-only): ${unmatched.length}`, 'warn');

        // Build position records
        const positionRecords = matched.map(({ bybit, binance }) => {
            const qty = parseFloat(bybit.qty);
            const entryPrice = parseFloat(bybit.avgEntryPrice);
            const notional = qty * entryPrice;
            const bybitSide = bybit.side === 'Buy' ? 'LONG' : 'SHORT';
            const closePnl = parseFloat(bybit.closedPnl) + parseFloat(binance.income);
            const estFees = notional * (0.00055 + 0.00050) * 2;
            return {
                arb_id: `sync_${bybit.symbol}_${bybit.createdTime}`,
                symbol: bybit.symbol,
                pair: bybit.symbol.replace('USDT', '/USDT'),
                bybit_side: bybitSide,
                binance_side: bybitSide === 'LONG' ? 'SHORT' : 'LONG',
                bybit_entry_price: entryPrice,
                binance_entry_price: entryPrice,
                qty, notional, leverage: 10,
                opened_at: new Date(parseInt(bybit.createdTime)).toISOString(),
                closed_at: new Date(parseInt(bybit.updatedTime)).toISOString(),
                status: 'closed',
                close_pnl: closePnl, total_funding: 0, total_fees: estFees, net_pnl: closePnl - estFees,
            };
        });

        // Insert positions (skip duplicates)
        log('Inserting positions into DB...', 'info');
        const insertPos = db.prepare(`
            INSERT OR IGNORE INTO positions
            (arb_id, symbol, pair, bybit_side, binance_side, bybit_entry_price,
             binance_entry_price, qty, notional, leverage, opened_at,
             closed_at, status, close_pnl, total_funding, total_fees, net_pnl)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        let inserted = 0;
        db.transaction((items) => {
            for (const p of items) {
                const r = insertPos.run(p.arb_id, p.symbol, p.pair, p.bybit_side, p.binance_side,
                    p.bybit_entry_price, p.binance_entry_price, p.qty, p.notional, p.leverage,
                    p.opened_at, p.closed_at, p.status, p.close_pnl, p.total_funding, p.total_fees, p.net_pnl);
                if (r.changes > 0) inserted++;
            }
        })(positionRecords);
        log(`Positions: ${inserted} inserted (duplicates skipped)`, 'success');

        // Fetch funding for each matched symbol
        const symbols = [...new Set(positionRecords.map(p => p.symbol))];
        const allFunding = [];

        function assignArbId(timeMs, posRecs) {
            for (const p of posRecs) {
                const open = new Date(p.opened_at).getTime();
                const close = new Date(p.closed_at).getTime();
                if (timeMs >= open && timeMs <= close) return p.arb_id;
            }
            return null;
        }

        for (const symbol of symbols) {
            log(`Fetching funding: ${symbol}`, 'info');
            const [bbFund, bnFundAll] = await Promise.all([
                getBybitFundingIncome(keys.bybitKey, keys.bybitSecret, symbol),
                getBinanceAllIncome(keys.binanceKey, keys.binanceSecret, 'FUNDING_FEE', 1000),
            ]);
            const bnFund = bnFundAll.filter(f => f.symbol === symbol);
            const symPos = positionRecords.filter(p => p.symbol === symbol);

            for (const f of bbFund) {
                const t = parseInt(f.time);
                allFunding.push({ arb_id: assignArbId(t, symPos) || `sync_funding_${symbol}_${t}`, exchange: 'bybit', symbol, side: f.side, funding_rate: f.feeRate, amount: f.amount, interval_h: 8, settled_at: new Date(t).toISOString() });
            }
            for (const f of bnFund) {
                const t = parseInt(f.time);
                allFunding.push({ arb_id: assignArbId(t, symPos) || `sync_funding_${symbol}_${t}`, exchange: 'binance', symbol, side: symPos[0]?.binance_side || 'SHORT', funding_rate: null, amount: parseFloat(f.income), interval_h: 8, settled_at: new Date(t).toISOString() });
            }
        }

        if (allFunding.length > 0) {
            log(`Inserting ${allFunding.length} funding records...`, 'info');
            const stmtF = db.prepare(`
                INSERT INTO funding_history (arb_id, exchange, symbol, side, funding_rate, amount, interval_h, settled_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(exchange, symbol, settled_at) DO UPDATE SET
                  amount = excluded.amount, funding_rate = excluded.funding_rate
            `);
            db.transaction((items) => { for (const r of items) stmtF.run(r.arb_id, r.exchange, r.symbol, r.side, r.funding_rate, r.amount, r.interval_h, r.settled_at); })(allFunding);
        }

        // Update position funding totals
        log('Updating position funding totals...', 'info');
        for (const pos of positionRecords) {
            const fundRows = db.prepare('SELECT amount FROM funding_history WHERE arb_id = ?').all(pos.arb_id);
            const totalFunding = fundRows.reduce((s, f) => s + (f.amount || 0), 0);
            db.prepare('UPDATE positions SET total_funding = ?, net_pnl = ? WHERE arb_id = ?')
                .run(totalFunding, pos.close_pnl + totalFunding - pos.total_fees, pos.arb_id);
        }

        log(`Sync complete: ${positionRecords.length} positions, ${allFunding.length} funding records`, 'success');
        res.json({ positions: positionRecords.length, funding: allFunding.length, unmatched: unmatched.length, logs });
    } catch (err) {
        log(`Sync error: ${err.message}`, 'error');
        res.json({ positions: 0, funding: 0, unmatched: 0, logs });
    }
});

// Partial close one leg (rebalance delta drift)
router.post('/rebalance', async (req, res) => {
    const keys = getApiKeys();
    if (!keys) return res.status(401).json({ error: 'API keys not set' });

    const { exchange, symbol, positionSide, excessQty } = req.body;

    try {
        const { roundQty } = await import('./services/exchange.js');
        const qty = roundQty(excessQty, symbol);
        if (!qty || qty <= 0) return res.json({ ok: true, closedQty: 0, msg: 'qty below minimum' });

        if (exchange === 'bybit') {
            const side = positionSide === 'LONG' ? 'Sell' : 'Buy';
            await closeBybitPosition({ apiKey: keys.bybitKey, apiSecret: keys.bybitSecret, symbol, side, qty });
        } else {
            const side = positionSide === 'LONG' ? 'SELL' : 'BUY';
            await closeBinancePosition({ apiKey: keys.binanceKey, apiSecret: keys.binanceSecret, symbol, side, qty });
        }
        res.json({ ok: true, closedQty: qty });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// ============ ANALYTICS ============

// Daily PnL breakdown
router.get('/analytics/pnl', (req, res) => {
    const { days = 30 } = req.query;

    const rows = db.prepare(`
    SELECT 
      date(closed_at) as date,
      COUNT(*) as trades,
      SUM(close_pnl) as price_pnl,
      SUM(total_funding) as funding_pnl,
      SUM(total_fees) as fees,
      SUM(net_pnl) as net_pnl
    FROM positions
    WHERE status = 'closed' AND closed_at >= datetime('now', ?)
    GROUP BY date(closed_at)
    ORDER BY date DESC
  `).all(`-${parseInt(days)} days`);

    res.json(rows);
});

// Best performing pairs
router.get('/analytics/best-pairs', (req, res) => {
    const rows = db.prepare(`
    SELECT 
      symbol,
      pair,
      COUNT(*) as total_trades,
      SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) as closed_trades,
      SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) as open_trades,
      SUM(net_pnl) as total_net_pnl,
      SUM(total_funding) as total_funding_earned,
      SUM(total_fees) as total_fees_paid,
      AVG(CASE WHEN status = 'closed' THEN 
        (julianday(closed_at) - julianday(opened_at)) * 24 
      END) as avg_hold_hours,
      AVG(CASE WHEN status = 'closed' AND (julianday(closed_at) - julianday(opened_at)) > 0 THEN 
        total_funding / ((julianday(closed_at) - julianday(opened_at)) * 24)
      END) as avg_funding_per_hour
    FROM positions
    GROUP BY symbol
    ORDER BY total_net_pnl DESC
  `).all();

    res.json(rows);
});

// Portfolio overview
router.get('/analytics/overview', (req, res) => {
    const totals = db.prepare(`
    SELECT
      COUNT(*) as total_positions,
      SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) as open_positions,
      SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) as closed_positions,
      SUM(CASE WHEN status = 'closed' AND net_pnl > 0 THEN 1 ELSE 0 END) as winning_trades,
      SUM(net_pnl) as total_net_pnl,
      SUM(total_funding) as total_funding_earned,
      SUM(total_fees) as total_fees_paid,
      SUM(close_pnl) as total_close_pnl
    FROM positions
  `).get();

    const winRate = totals.closed_positions > 0
        ? (totals.winning_trades / totals.closed_positions * 100).toFixed(1)
        : 0;

    res.json({ ...totals, win_rate: parseFloat(winRate) });
});

// Equity curve from snapshots
router.get('/analytics/equity-curve', (req, res) => {
    const { days = 30 } = req.query;

    const rows = db.prepare(`
    SELECT 
      captured_at,
      total_balance,
      total_deployed,
      unrealized_pnl,
      open_positions
    FROM snapshots
    WHERE captured_at >= datetime('now', ?)
    ORDER BY captured_at ASC
  `).all(`-${parseInt(days)} days`);

    res.json(rows);
});

// ============ API KEYS ============

router.get('/keys', (req, res) => {
    const rows = db.prepare(
        'SELECT key, value FROM settings WHERE key IN (?, ?, ?, ?)'
    ).all('bybit_key', 'bybit_secret', 'binance_key', 'binance_secret');
    const m = Object.fromEntries(rows.map(r => [r.key, r.value]));
    res.json({
        bybitKey:      m.bybit_key      || '',
        bybitSecret:   m.bybit_secret   || '',
        binanceKey:    m.binance_key    || '',
        binanceSecret: m.binance_secret || '',
    });
});

router.post('/keys', (req, res) => {
    const { bybitKey, bybitSecret, binanceKey, binanceSecret } = req.body;
    if (!bybitKey || !bybitSecret || !binanceKey || !binanceSecret) {
        return res.status(400).json({ error: 'All keys required' });
    }
    const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    db.transaction(() => {
        stmt.run('bybit_key',      bybitKey);
        stmt.run('bybit_secret',   bybitSecret);
        stmt.run('binance_key',    binanceKey);
        stmt.run('binance_secret', binanceSecret);
    })();
    setApiKeys({ bybitKey, bybitSecret, binanceKey, binanceSecret });
    res.json({ ok: true });
});

router.delete('/keys', (req, res) => {
    clearApiKeys();
    res.json({ ok: true });
});

// ============ SSE STREAM ============

router.get('/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.flushHeaders();

    // Send current state immediately
    const state = getCurrentState();
    if (state.lastUpdated) {
        res.write(`data: ${JSON.stringify(state)}\n\n`);
    }

    addClient(res);
    req.on('close', () => removeClient(res));
});

// ============ REFRESH (trigger immediate fetch cycle) ============

router.post('/refresh', async (req, res) => {
    runFetchCycle().catch(err => console.error('Manual refresh error:', err.message));
    res.json({ ok: true });
});

// ============ EXECUTE ============

router.post('/execute/test', async (req, res) => {
    const { bybitKey, bybitSecret, binanceKey, binanceSecret } = req.body;
    const [bybitRes, binanceRes] = await Promise.allSettled([
        getBybitBalance(bybitKey, bybitSecret),
        getBinanceBalance(binanceKey, binanceSecret),
    ]);
    res.json({
        bybitOk: bybitRes.status === 'fulfilled',
        binanceOk: binanceRes.status === 'fulfilled',
        bybitError: bybitRes.status === 'rejected' ? bybitRes.reason?.message : null,
        binanceError: binanceRes.status === 'rejected' ? binanceRes.reason?.message : null,
    });
});

router.post('/execute/preflight', async (req, res) => {
    try {
        const result = await runPreflightChecks(req.body);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/execute/open', async (req, res) => {
    const keys = getApiKeys();
    if (!keys) return res.status(401).json({ error: 'API keys not set' });

    const { symbol, pair, price, bybitSide, binanceSide, size, leverage, feeConfig } = req.body;

    try {
        const { roundQty, getQtyPrecision } = await import('./services/exchange.js');
        const rawQty = size / price;
        const qty = roundQty(rawQty, symbol);

        const result = await executeArbitrage({
            keys, symbol, pair, price, bybitSide, binanceSide, qty, leverage, size, feeConfig,
        });
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/execute/close', async (req, res) => {
    const keys = getApiKeys();
    if (!keys) return res.status(401).json({ error: 'API keys not set' });

    const { pos, closeSettings, feeConfig } = req.body;

    try {
        const result = await smartClose({ keys, pos, closeSettings, feeConfig });
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message, logs: [{ time: '--', msg: err.message, type: 'error' }] });
    }
});

// ============ EXIT MONITOR (auto-close on funding flip) ============

router.get('/exit/config', (req, res) => {
    res.json(getExitConfig());
});

router.put('/exit/config', (req, res) => {
    res.json(setExitConfig(req.body || {}));
});

router.get('/exit/status', (req, res) => {
    res.json(getExitStatus());
});

export default router;
