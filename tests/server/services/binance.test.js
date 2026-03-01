import { test, expect, describe, beforeEach } from 'bun:test';
import { makeFetchMock, binanceIpError, binanceOk, timeSyncRoutes } from '../../helpers/mocks.js';

// Import — module-level syncTime() fires but is caught
import { getBinancePositions, getBinanceBalance, closeBinancePosition } from '../../../server/services/binance.js';

describe('binance service', () => {
    beforeEach(() => {
        global.fetch = makeFetchMock(timeSyncRoutes);
    });

    test('getBinancePositions throws on negative code', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/fapi/v2/positionRisk': binanceIpError(),
        });

        await expect(getBinancePositions('key', 'secret')).rejects.toThrow('Binance: IP banned');
    });

    test('getBinanceBalance returns array on success', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/fapi/v2/balance': binanceOk([
                { asset: 'USDT', balance: '1000.00', availableBalance: '950.00' },
                { asset: 'BTC', balance: '0.01', availableBalance: '0.01' },
            ]),
        });

        const result = await getBinanceBalance('key', 'secret');
        expect(Array.isArray(result)).toBe(true);
        expect(result.find(b => b.asset === 'USDT').balance).toBe('1000.00');
    });

    test('closeBinancePosition throws on negative code with code in message', async () => {
        global.fetch = makeFetchMock({
            ...timeSyncRoutes,
            '/fapi/v1/order': binanceIpError(),
        });

        await expect(
            closeBinancePosition({ apiKey: 'key', apiSecret: 'secret', symbol: 'BTCUSDT', side: 'SELL', qty: 0.001 })
        ).rejects.toThrow('Binance [-1003]: IP banned');
    });
});
