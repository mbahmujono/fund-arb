import { test, expect, describe, beforeEach } from 'bun:test';
import { makeFetchMock, bybitIpError, binanceIpError, bybitOk, timeSyncRoutes } from '../../helpers/mocks.js';
import { testKeys } from '../../helpers/setup.js';

import { smartClose, executeArbitrage, timing } from '../../../server/services/executor.js';
import { instrumentInfo } from '../../../server/services/exchange.js';

// Make retries and fill polling instant in tests.
Object.assign(timing, { verifyAttempts: 2, verifyDelayMs: 0, closeAttempts: 3, closeRetryDelayMs: 0 });

// Both exchanges list BTCUSDT as a tradable perpetual.
instrumentInfo['BTCUSDT'] = {
    bybitQtyStep: 0.001, bybitMinQty: 0.001, bybitMaxMktQty: 100, bybitMinNotional: 5, bybitTickSize: 0.1,
    bybitStatus: 'Trading', bybitContractType: 'LinearPerpetual',
    binanceQtyStep: 0.001, binanceMinQty: 0.001, binanceMaxMktQty: 120, binanceMinNotional: 5, binanceTickSize: 0.1,
    binanceStatus: 'TRADING', binanceContractType: 'PERPETUAL',
};

// ── Shared position objects ────────────────────────────────────────────────

/** bybit is losing (PnL -5.23 < binance 7.45) → losingExchange = bybit */
const bybitLosingPos = {
    symbol: 'BTCUSDT',
    pair: 'BTC/USDT',
    combinedPnl: 2.22,
    totalFunding: 0,
    bybit: { side: 'LONG', size: 0.001, markPrice: 50000, unrealisedPnl: -5.23 },
    binance: { side: 'SHORT', size: 0.001, markPrice: 50000, unrealisedPnl: 7.45 },
};

/** binance is losing (PnL -5.23 < bybit 7.45) → losingExchange = binance */
const binanceLosingPos = {
    symbol: 'BTCUSDT',
    pair: 'BTC/USDT',
    combinedPnl: 2.22,
    totalFunding: 0,
    bybit: { side: 'SHORT', size: 0.001, markPrice: 50000, unrealisedPnl: 7.45 },
    binance: { side: 'LONG', size: 0.001, markPrice: 50000, unrealisedPnl: -5.23 },
};

// Shared mock helpers
const bybitSuccess = bybitOk({ orderId: 'bb-123' });
const binanceOrderSuccess = { orderId: 'bn-123' };

/** Fetch mock where all Bybit exchange calls succeed, Binance calls succeed too. */
function successFetchMock() {
    return makeFetchMock({
        ...timeSyncRoutes,
        '/v5/position/set-leverage': bybitOk({}),
        '/v5/order/create': bybitSuccess,
        '/v5/order/cancel': bybitOk({}),
        // Binance: distinguish POST vs DELETE by including method in handler
        '/fapi/v1/leverage': {},
        '/fapi/v1/order': (url, opts) => {
            if (opts?.method === 'DELETE') return {}; // cancel
            return binanceOrderSuccess; // place order
        },
    });
}

// ── smartClose tests ───────────────────────────────────────────────────────

describe('smartClose — IP whitelist error handling', () => {
    beforeEach(() => {
        global.fetch = makeFetchMock(timeSyncRoutes);
    });

    test('returns { success: false, error } when bybit (losing leg) throws IP error — does NOT throw', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/order/create': bybitIpError(), // closeBybitPosition will throw
        });

        const result = await smartClose({ keys: testKeys, pos: bybitLosingPos });

        expect(result.success).toBe(false);
        expect(result.error).toBe('Bybit: IP Mismatch');
        expect(Array.isArray(result.logs)).toBe(true);
    });

    test('logs array contains pre-error entries when bybit close fails', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/order/create': bybitIpError(),
        });

        const result = await smartClose({ keys: testKeys, pos: bybitLosingPos });

        // Should have at least: "Closing pair...", "Bybit PnL:", "Losing: BYBIT", "Bybit close FAILED:"
        expect(result.logs.length).toBeGreaterThanOrEqual(3);
        const msgs = result.logs.map(l => l.msg);
        expect(msgs.some(m => m.includes('Closing'))).toBe(true);
        expect(msgs.some(m => m.includes('Bybit PnL'))).toBe(true);
        expect(msgs.some(m => m.includes('Bybit close FAILED'))).toBe(true);
    });

    test('returns { success: false, error } when binance (losing leg) throws IP error', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/fapi/v1/order': binanceIpError(), // closeBinancePosition will throw
        });

        const result = await smartClose({ keys: testKeys, pos: binanceLosingPos });

        expect(result.success).toBe(false);
        expect(result.error).toContain('Binance');
        expect(Array.isArray(result.logs)).toBe(true);
        const msgs = result.logs.map(l => l.msg);
        expect(msgs.some(m => m.includes('Binance close FAILED'))).toBe(true);
    });

    test('returns { success: true } when both legs close successfully (limit times out → market fallback)', async () => {
        // With limitTimeout: 0 the while loop is skipped, goes straight to cancel+market
        global.fetch = successFetchMock();

        const result = await smartClose({
            keys: testKeys,
            pos: bybitLosingPos,
            closeSettings: { limitTimeout: 0, limitOffset: 0.01 },
        });

        expect(result.success).toBe(true);
        expect(result.limitFilled).toBe(false); // timed out → market fallback
        expect(Array.isArray(result.logs)).toBe(true);
    });

    test('result does not throw — is always a plain object', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/order/create': bybitIpError(),
        });

        let threw = false;
        let result;
        try {
            result = await smartClose({ keys: testKeys, pos: bybitLosingPos });
        } catch {
            threw = true;
        }

        expect(threw).toBe(false);
        expect(typeof result).toBe('object');
        expect('success' in result).toBe(true);
        expect('logs' in result).toBe(true);
    });
});

// ── executeArbitrage tests ─────────────────────────────────────────────────

describe('executeArbitrage — exchange error handling', () => {
    beforeEach(() => {
        global.fetch = makeFetchMock(timeSyncRoutes);
    });

    const arbParams = {
        keys: testKeys,
        symbol: 'BTCUSDT',
        pair: 'BTC/USDT',
        price: 50000,
        bybitSide: 'SHORT',
        binanceSide: 'LONG',
        qty: 0.001,
        leverage: 10,
        size: 50,
    };

    test('returns { success: false, logs } when both exchanges throw — does NOT throw', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/position/set-leverage': bybitOk({}),
            '/v5/order/create': bybitIpError(),
            '/fapi/v1/leverage': {},
            '/fapi/v1/order': binanceIpError(),
        });

        const result = await executeArbitrage(arbParams);

        expect(result.success).toBe(false);
        const msgs = result.logs.map(l => l.msg);
        expect(msgs.some(m => m.includes('Bybit FAILED'))).toBe(true);
        expect(msgs.some(m => m.includes('Binance FAILED'))).toBe(true);
        expect(msgs.some(m => m.includes('Both legs failed'))).toBe(true);
    });

    test('triggers emergency close log when bybit throws but binance fills', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/position/set-leverage': bybitOk({}),
            '/v5/order/create': bybitIpError(), // bybit order fails
            '/v5/order/cancel': bybitOk({}),
            '/fapi/v1/leverage': {},
            '/fapi/v1/order': (url, opts) => {
                if (opts?.method === 'DELETE') return {}; // cancel succeeds
                return binanceOrderSuccess; // place order succeeds
            },
        });

        const result = await executeArbitrage(arbParams);

        expect(result.success).toBe(false);
        const msgs = result.logs.map(l => l.msg);
        expect(msgs.some(m => m.includes('emergency closing Binance'))).toBe(true);
    });
});
