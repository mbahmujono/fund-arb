import { mock } from 'bun:test';

export const bybitIpError = () => ({ retCode: 10003, retMsg: 'IP Mismatch' });
export const bybitAuthError = () => ({ retCode: 10004, retMsg: 'Invalid sign' });
export const bybitOk = (result = {}) => ({ retCode: 0, result });
export const binanceIpError = () => ({ code: -1003, msg: 'IP banned' });
export const binanceOk = (data) => data;

/**
 * Build a fetch mock that routes by URL substring.
 * routes: { [urlPattern]: responseData | (url, options) => responseData }
 * Falls back to an empty object for unmatched URLs.
 */
export function makeFetchMock(routes) {
    return mock((url, options = {}) => {
        for (const [pattern, handler] of Object.entries(routes)) {
            if (url.includes(pattern)) {
                const data = typeof handler === 'function' ? handler(url, options) : handler;
                return Promise.resolve({ json: () => Promise.resolve(data) });
            }
        }
        return Promise.resolve({ json: () => Promise.resolve({}) });
    });
}

/** Standard time-sync responses — include in every mock to silence module-init errors. */
export const timeSyncRoutes = {
    '/v5/market/time': { result: { timeSecond: String(Math.floor(Date.now() / 1000)) } },
    '/fapi/v1/time': { serverTime: Date.now() },
};
