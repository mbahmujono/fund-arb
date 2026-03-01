import { test, expect, describe, beforeEach } from 'bun:test';
import { mock } from 'bun:test';
import { makeFetchMock, bybitIpError, bybitAuthError, bybitOk, timeSyncRoutes } from '../../helpers/mocks.js';

// Import bybit functions — module-level syncTime() will fire but is caught
import { getBybitPositions, getBybitBalance, closeBybitPosition } from '../../../server/services/bybit.js';

describe('bybit service', () => {
    beforeEach(() => {
        // Reset fetch mock before each test
        global.fetch = makeFetchMock(timeSyncRoutes);
    });

    test('getBybitPositions throws "Bybit: IP Mismatch" on retCode 10003', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/position/list': bybitIpError(),
        });

        await expect(getBybitPositions('key', 'secret')).rejects.toThrow('Bybit: IP Mismatch');
    });

    test('getBybitBalance throws on retCode 10004 (Invalid sign)', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/account/wallet-balance': bybitAuthError(),
        });

        await expect(getBybitBalance('key', 'secret')).rejects.toThrow('Bybit: Invalid sign');
    });

    test('getBybitPositions returns filtered position list on retCode 0', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/position/list': bybitOk({
                list: [
                    { symbol: 'BTCUSDT', side: 'Buy', size: '0.001', avgPrice: '50000', markPrice: '50100', unrealisedPnl: '0.1', leverage: '10', createdTime: '1700000000000' },
                    { symbol: 'ETHUSDT', side: 'Sell', size: '0', avgPrice: '3000', markPrice: '3001', unrealisedPnl: '0', leverage: '5', createdTime: '0' },
                ],
            }),
        });

        const positions = await getBybitPositions('key', 'secret');
        expect(positions).toHaveLength(1);
        expect(positions[0].symbol).toBe('BTCUSDT');
    });

    test('closeBybitPosition throws on non-zero retCode', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/v5/order/create': bybitIpError(),
        });

        await expect(
            closeBybitPosition({ apiKey: 'key', apiSecret: 'secret', symbol: 'BTCUSDT', side: 'Sell', qty: 0.001 })
        ).rejects.toThrow('Bybit: IP Mismatch');
    });
});
