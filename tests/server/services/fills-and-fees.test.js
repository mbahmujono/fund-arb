import { test, expect, describe, beforeEach } from 'bun:test';
import { makeFetchMock, bybitOk, timeSyncRoutes } from '../../helpers/mocks.js';
import { testKeys } from '../../helpers/setup.js';

import {
    instrumentInfo, validateOrder, roundPrice, isTradable, runFetchCycle, getCurrentState, getRates, clearApiKeys,
} from '../../../server/services/exchange.js';
import { executeArbitrage, smartClose, timing } from '../../../server/services/executor.js';
import { runPreflightChecks, roundTripCostPct, walkBook } from '../../../server/services/preflight.js';

Object.assign(timing, { verifyAttempts: 2, verifyDelayMs: 0, closeAttempts: 3, closeRetryDelayMs: 0 });

const btc = () => ({
    bybitQtyStep: 0.001, bybitMinQty: 0.001, bybitMaxMktQty: 100, bybitMinNotional: 5, bybitTickSize: 0.1,
    bybitStatus: 'Trading', bybitContractType: 'LinearPerpetual',
    binanceQtyStep: 0.001, binanceMinQty: 0.001, binanceMaxMktQty: 120, binanceMinNotional: 100, binanceTickSize: 0.1,
    binanceStatus: 'TRADING', binanceContractType: 'PERPETUAL',
});

beforeEach(() => {
    instrumentInfo['BTCUSDT'] = btc();
});

// ── Order validation (one leg rejected → one-legged position) ─────────────

describe('validateOrder', () => {
    test('accepts an order both exchanges allow', () => {
        expect(validateOrder('BTCUSDT', 0.01, 50000)).toEqual({ ok: true, problems: [] });
    });

    test('rejects when one exchange has the contract halted or settling', () => {
        instrumentInfo['BTCUSDT'].binanceStatus = 'SETTLING';
        const r = validateOrder('BTCUSDT', 0.01, 50000);
        expect(r.ok).toBe(false);
        expect(r.problems.join(' ')).toContain('SETTLING');
        expect(isTradable('BTCUSDT')).toBe(false);
    });

    test('rejects below one exchange\'s minimum notional', () => {
        // $50 passes Bybit ($5 min) but not Binance ($100 min)
        const r = validateOrder('BTCUSDT', 0.001, 50000);
        expect(r.ok).toBe(false);
        expect(r.problems.join(' ')).toContain('Binance minimum $100');
    });

    test('rejects a qty that is not a multiple of both steps', () => {
        instrumentInfo['BTCUSDT'].binanceQtyStep = 0.01;
        const r = validateOrder('BTCUSDT', 0.015, 50000);
        expect(r.ok).toBe(false);
        expect(r.problems.join(' ')).toContain('Binance step');
    });

    test('rejects above the max market order size', () => {
        const r = validateOrder('BTCUSDT', 101, 50000);
        expect(r.ok).toBe(false);
        expect(r.problems.join(' ')).toContain('Bybit max market order');
    });

    test('refuses a symbol with no instrument info', () => {
        expect(validateOrder('NOPEUSDT', 1, 1).ok).toBe(false);
    });
});

describe('roundPrice', () => {
    test('rounds to each exchange\'s own tick, away from the market for post-only', () => {
        instrumentInfo['PEPEUSDT'] = { bybitTickSize: 0.0000001, binanceTickSize: 0.00000001 };
        expect(roundPrice(0.0000123456, 'PEPEUSDT', 'bybit', 'up')).toBe('0.0000124');
        expect(roundPrice(0.0000123456, 'PEPEUSDT', 'binance', 'down')).toBe('0.00001234');
        expect(roundPrice(50000.04, 'BTCUSDT', 'bybit', 'up')).toBe('50000.1');
    });

    test('old toFixed(4) behaviour is gone: low prices do not become 0', () => {
        expect(roundPrice(0.0000123456, 'UNKNOWNUSDT', 'bybit')).not.toBe('0.0000');
    });
});

describe('runFetchCycle — untradable symbols', () => {
    test('drops a settling symbol from opportunities but keeps its rates for the exit monitor', async () => {
        clearApiKeys();
        instrumentInfo['DEADUSDT'] = { ...btc(), bybitStatus: 'Settling' };
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/market/tickers': bybitOk({ list: [
                { symbol: 'BTCUSDT', fundingRate: '0.0001', lastPrice: '50000', turnover24h: '1000000', fundingIntervalHour: '8' },
                { symbol: 'DEADUSDT', fundingRate: '0.02', lastPrice: '1', turnover24h: '1000000', fundingIntervalHour: '8' },
            ] }),
            '/fapi/v1/premiumIndex': [
                { symbol: 'BTCUSDT', lastFundingRate: '0.0003' },
                { symbol: 'DEADUSDT', lastFundingRate: '-0.02' },
            ],
            '/fapi/v1/fundingInfo': [],
            '/v5/market/instruments-info': bybitOk({ list: [] }),
            '/fapi/v1/exchangeInfo': { symbols: [] },
        });
        await runFetchCycle();
        const symbols = getCurrentState().opportunities.map(o => o.symbol);
        expect(symbols).toContain('BTCUSDT');
        expect(symbols).not.toContain('DEADUSDT');
        expect(getRates('DEADUSDT')).not.toBeNull();
    });
});

// ── Fees ──────────────────────────────────────────────────────────────────

describe('fee-aware entry', () => {
    const fees = { bybitTaker: 0.00055, binanceTaker: 0.00050 };

    test('round trip counts all four taker fees', () => {
        expect(roundTripCostPct({ feeConfig: fees }).feesPct).toBeCloseTo(0.21, 6);
    });

    test('walkBook gives the volume-weighted price across levels', () => {
        const { vwap } = walkBook([['100', '1'], ['101', '1']], 150);
        expect(vwap).toBeGreaterThan(100);
        expect(vwap).toBeLessThan(101);
    });

    const book = {
        ...timeSyncRoutes,
        '/v5/market/orderbook': bybitOk({ a: [['50001', '10']], b: [['49999', '10']] }),
        '/fapi/v1/depth': { asks: [['50001', '10']], bids: [['49999', '10']] },
    };
    const base = {
        symbol: 'BTCUSDT', pair: 'BTC/USDT', price: 50000,
        bybitSide: 'SHORT', binanceSide: 'LONG', size: 1000, leverage: 5, feeConfig: fees,
    };

    test('a spread the old check passed (beats entry fees over 24h) now fails', async () => {
        global.fetch = makeFetchMock(book);
        // 0.005%/h: old check needed > 0.105/24 = 0.0044%/h → passed. 24h earns 0.12% < 0.21% fees.
        const r = await runPreflightChecks({ ...base, bybitHourly: 0.006, binanceHourly: 0.001, hourlySpread: 0.005 });
        const c = r.checks.find(x => x.name === 'Spread vs Fees');
        expect(c.pass).toBe(false);
        expect(r.breakEvenHours).toBeGreaterThan(24);
    });

    test('a spread that pays for the round trip 1.5x passes', async () => {
        global.fetch = makeFetchMock(book);
        const r = await runPreflightChecks({ ...base, bybitHourly: 0.03, binanceHourly: 0.0, hourlySpread: 0.03 });
        expect(r.checks.find(x => x.name === 'Spread vs Fees').pass).toBe(true);
        expect(r.checks.find(x => x.name === 'Tradable').pass).toBe(true);
    });

    test('wrong direction (paying funding on the pair) fails', async () => {
        global.fetch = makeFetchMock(book);
        const r = await runPreflightChecks({ ...base, bybitSide: 'LONG', binanceSide: 'SHORT', bybitHourly: 0.03, binanceHourly: 0, hourlySpread: 0.03 });
        expect(r.checks.find(x => x.name === 'Direction').pass).toBe(false);
        expect(r.pass).toBe(false);
    });

    test('expectedHoldHours is configurable', async () => {
        global.fetch = makeFetchMock(book);
        const r = await runPreflightChecks({
            ...base, bybitHourly: 0.006, binanceHourly: 0.001, hourlySpread: 0.005,
            entryConfig: { expectedHoldHours: 96, minEdgeMultiple: 1.5 },
        });
        expect(r.checks.find(x => x.name === 'Spread vs Fees').pass).toBe(true);
    });
});

// ── Execution: one leg fails ──────────────────────────────────────────────

describe('executeArbitrage — leg failures', () => {
    const params = {
        keys: testKeys, symbol: 'BTCUSDT', pair: 'BTC/USDT', price: 50000,
        bybitSide: 'SHORT', binanceSide: 'LONG', qty: 0.01, leverage: 5, size: 500,
    };

    test('sends nothing when an order would be rejected by one exchange', async () => {
        instrumentInfo['BTCUSDT'].bybitStatus = 'PreLaunch';
        let orderCalls = 0;
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/order/create': () => { orderCalls++; return bybitOk({ orderId: 'x' }); },
            '/fapi/v1/order': () => { orderCalls++; return { orderId: 'y' }; },
        });
        const r = await executeArbitrage(params);
        expect(r.success).toBe(false);
        expect(orderCalls).toBe(0);
        expect(r.logs.some(l => l.msg.includes('Rejected before sending'))).toBe(true);
    });

    test('emergency close retries and closes the filled qty, not the requested qty', async () => {
        let closeTries = 0;
        let closedQty = null;
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/position/set-leverage': bybitOk({}),
            '/v5/order/create': (url, opts) => {
                const body = JSON.parse(opts.body);
                if (body.reduceOnly) {
                    closeTries++;
                    if (closeTries < 3) return { retCode: 10006, retMsg: 'Too many visits' };
                    closedQty = body.qty;
                    return bybitOk({ orderId: 'close' });
                }
                return bybitOk({ orderId: 'open' });
            },
            '/v5/order/realtime': bybitOk({ list: [{ orderStatus: 'PartiallyFilledCanceled', cumExecQty: '0.007', avgPrice: '50000', cumExecFee: '0.1' }] }),
            '/fapi/v1/leverage': {},
            '/fapi/v1/order': { code: -2019, msg: 'Margin is insufficient.' },
        });
        const r = await executeArbitrage(params);
        expect(r.success).toBe(false);
        expect(closeTries).toBe(3);
        expect(closedQty).toBe('0.007');
        expect(r.logs.some(l => l.msg.includes('emergency close OK'))).toBe(true);
    });

    test('does not auto-hedge when a fill cannot be confirmed', async () => {
        let reduceCalls = 0;
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/position/set-leverage': bybitOk({}),
            '/v5/order/create': (url, opts) => {
                if (JSON.parse(opts.body).reduceOnly) reduceCalls++;
                return bybitOk({ orderId: 'bb' });
            },
            '/v5/order/realtime': bybitOk({ list: [{ orderStatus: 'New', cumExecQty: '0', avgPrice: '0' }] }),
            '/fapi/v1/leverage': {},
            '/fapi/v1/order': (url) => (url.includes('reduceOnly') ? (reduceCalls++, {}) : { orderId: 'bn', status: 'FILLED', executedQty: '0.01', avgPrice: '50000' }),
        });
        const r = await executeArbitrage(params);
        expect(r.success).toBe(true);
        expect(reduceCalls).toBe(0);
        expect(r.logs.some(l => l.msg.includes('NOT auto-hedging'))).toBe(true);
    });
});

describe('smartClose — profitable leg cannot close', () => {
    test('reports the naked leg instead of claiming success', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/order/create': bybitOk({ orderId: 'bb-close' }), // losing leg (bybit) closes
            '/fapi/v1/order': { code: -1003, msg: 'IP banned' },   // binance limit + market all fail
        });
        const r = await smartClose({
            keys: testKeys,
            closeSettings: { limitTimeout: 0, limitOffset: 0.01 },
            pos: {
                symbol: 'BTCUSDT', pair: 'BTC/USDT', combinedPnl: 0, totalFunding: 0,
                bybit: { side: 'LONG', size: 0.01, markPrice: 50000, unrealisedPnl: -1 },
                binance: { side: 'SHORT', size: 0.01, markPrice: 50000, unrealisedPnl: 1 },
            },
        });
        expect(r.success).toBe(false);
        expect(r.nakedLeg).toBe('binance');
    });
});
