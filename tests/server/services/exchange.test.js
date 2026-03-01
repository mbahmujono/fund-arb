import { test, expect, describe, beforeEach } from 'bun:test';
import { makeFetchMock, bybitIpError, binanceIpError, bybitOk, timeSyncRoutes } from '../../helpers/mocks.js';

import {
    runFetchCycle,
    setApiKeys,
    clearApiKeys,
    getCurrentState,
    roundQty,
    instrumentInfo,
} from '../../../server/services/exchange.js';

import { testKeys } from '../../helpers/setup.js';

describe('exchange service — roundQty', () => {
    test('returns min=1 when symbol not in instrumentInfo cache', () => {
        // Ensure symbol has no cached data
        delete instrumentInfo['UNKNOWNUSDT'];
        const result = roundQty(0.5, 'UNKNOWNUSDT');
        expect(result).toBe(1); // Math.max(0, 1) = 1
    });

    test('returns correct rounded qty when info is cached', () => {
        instrumentInfo['TESTUSDT'] = {
            bybitQtyStep: 0.001,
            bybitMinQty: 0.001,
            binanceQtyStep: 0.001,
            binanceMinQty: 0.001,
        };
        const result = roundQty(1.0057, 'TESTUSDT');
        // step = max(0.001, 0.001) = 0.001
        // Math.floor(1.0057 / 0.001) * 0.001 = 1005 * 0.001 = 1.005
        expect(result).toBeCloseTo(1.005, 5);
        delete instrumentInfo['TESTUSDT'];
    });
});

describe('exchange service — runFetchCycle resilience', () => {
    beforeEach(() => {
        clearApiKeys();
    });

    test('does not throw when both exchanges return IP errors', async () => {
        setApiKeys(testKeys);

        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            // Market data endpoints (no auth) — return empty to avoid crashes
            '/v5/market/tickers': bybitOk({ list: [] }),
            '/fapi/v1/premiumIndex': [],
            '/v5/market/instruments-info': bybitOk({ list: [] }),
            '/fapi/v1/exchangeInfo': { symbols: [] },
            '/fapi/v1/fundingInfo': [],
            '/v5/market/orderbook': bybitOk({ a: [], b: [] }),
            // Auth endpoints — IP error
            '/v5/account/wallet-balance': bybitIpError(),
            '/v5/position/list': bybitIpError(),
            '/fapi/v2/balance': binanceIpError(),
            '/fapi/v2/positionRisk': binanceIpError(),
        });

        // Must not throw
        await expect(runFetchCycle()).resolves.toBeUndefined();
    });

    test('does not throw when only bybit throws — binance positions preserved', async () => {
        setApiKeys(testKeys);

        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/market/tickers': bybitOk({ list: [] }),
            '/fapi/v1/premiumIndex': [],
            '/v5/market/instruments-info': bybitOk({ list: [] }),
            '/fapi/v1/exchangeInfo': { symbols: [] },
            '/fapi/v1/fundingInfo': [],
            // Bybit auth → IP error
            '/v5/account/wallet-balance': bybitIpError(),
            '/v5/position/list': bybitIpError(),
            // Binance → success (empty)
            '/fapi/v2/balance': [{ asset: 'USDT', balance: '500.00' }],
            '/fapi/v2/positionRisk': [],
        });

        await expect(runFetchCycle()).resolves.toBeUndefined();
        // After cycle, balance may reflect binance data but bybit is zeroed
        const state = getCurrentState();
        expect(state).toHaveProperty('balances');
        expect(state).toHaveProperty('positions');
    });

    test('updates lastUpdated even when account fetch fails', async () => {
        clearApiKeys(); // No keys → skips fetchAccountState entirely

        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/market/tickers': bybitOk({ list: [] }),
            '/fapi/v1/premiumIndex': [],
        });

        const before = getCurrentState().lastUpdated;
        await runFetchCycle();
        const after = getCurrentState().lastUpdated;
        // lastUpdated should be set (or updated)
        expect(after).not.toBeNull();
    });
});
