import crypto from 'crypto';

const BYBIT_BASE = 'https://api.bybit.com';

let timeOffset = 0;

async function syncTime() {
    const res = await fetch(`${BYBIT_BASE}/v5/market/time`);
    const data = await res.json();
    timeOffset = parseInt(data.result.timeSecond) * 1000 - Date.now();
}

syncTime().catch(() => {});

function now() {
    return (Date.now() + timeOffset).toString();
}

function sign(secret, payload) {
    return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function authHeaders(apiKey, apiSecret, recvWindow, signPayload) {
    const timestamp = now();
    return {
        'Content-Type': 'application/json',
        'X-BAPI-API-KEY': apiKey,
        'X-BAPI-TIMESTAMP': timestamp,
        'X-BAPI-RECV-WINDOW': recvWindow,
        'X-BAPI-SIGN': sign(apiSecret, timestamp + apiKey + recvWindow + signPayload),
    };
}

export async function placeBybitOrder({ apiKey, apiSecret, symbol, side, qty, leverage }) {
    const recvWindow = '5000';

    // Set leverage first (ignore if already set)
    try {
        const levBody = JSON.stringify({
            category: 'linear', symbol,
            buyLeverage: leverage.toString(),
            sellLeverage: leverage.toString(),
        });
        await fetch(`${BYBIT_BASE}/v5/position/set-leverage`, {
            method: 'POST',
            headers: authHeaders(apiKey, apiSecret, recvWindow, levBody),
            body: levBody,
        });
    } catch { /* leverage not modified is fine */ }

    const orderBody = JSON.stringify({
        category: 'linear', symbol, side,
        orderType: 'Market',
        qty: qty.toString(),
        timeInForce: 'IOC',
        positionIdx: side === 'Buy' ? 1 : 2,
    });

    const res = await fetch(`${BYBIT_BASE}/v5/order/create`, {
        method: 'POST',
        headers: authHeaders(apiKey, apiSecret, recvWindow, orderBody),
        body: orderBody,
    });
    const data = await res.json();
    if (data.retCode !== 0) throw new Error(`Bybit: ${data.retMsg}`);
    return data.result;
}

export async function getBybitBalance(apiKey, apiSecret) {
    const recvWindow = '5000';
    const qs = 'accountType=UNIFIED';
    const res = await fetch(`${BYBIT_BASE}/v5/account/wallet-balance?${qs}`, {
        headers: authHeaders(apiKey, apiSecret, recvWindow, qs),
    });
    const data = await res.json();
    if (data.retCode !== 0) throw new Error(`Bybit: ${data.retMsg}`);
    return data.result;
}

export async function getBybitPositions(apiKey, apiSecret) {
    const recvWindow = '5000';
    const qs = 'category=linear&settleCoin=USDT';
    const res = await fetch(`${BYBIT_BASE}/v5/position/list?${qs}`, {
        headers: authHeaders(apiKey, apiSecret, recvWindow, qs),
    });
    const data = await res.json();
    if (data.retCode !== 0) throw new Error(`Bybit: ${data.retMsg}`);
    return data.result.list.filter(p => parseFloat(p.size) > 0);
}

export async function getBybitFundingIncome(apiKey, apiSecret, symbol) {
    const recvWindow = '5000';
    const qs = `category=linear&symbol=${symbol}&execType=Funding&limit=50`;
    const res = await fetch(`${BYBIT_BASE}/v5/execution/list?${qs}`, {
        headers: authHeaders(apiKey, apiSecret, recvWindow, qs),
    });
    const data = await res.json();
    if (data.retCode !== 0) throw new Error(`Bybit: ${data.retMsg}`);

    return data.result.list.map(f => {
        const fee = parseFloat(f.execFee || 0);
        const feeRate = parseFloat(f.feeRate || 0);
        // Positive feeRate: longs pay shorts. execFee is always absolute.
        const signedFunding = f.side === 'Sell'
            ? (feeRate >= 0 ? -fee : fee)
            : (feeRate >= 0 ? fee : -fee);
        return { time: f.execTime, symbol: f.symbol, side: f.side, feeRate, amount: signedFunding };
    });
}

export async function closeBybitPosition({ apiKey, apiSecret, symbol, side, qty }) {
    const recvWindow = '5000';
    const orderBody = JSON.stringify({
        category: 'linear', symbol, side,
        orderType: 'Market',
        qty: qty.toString(),
        timeInForce: 'IOC',
        positionIdx: side === 'Buy' ? 2 : 1,
        reduceOnly: true,
    });
    const res = await fetch(`${BYBIT_BASE}/v5/order/create`, {
        method: 'POST',
        headers: authHeaders(apiKey, apiSecret, recvWindow, orderBody),
        body: orderBody,
    });
    const data = await res.json();
    if (data.retCode !== 0) throw new Error(`Bybit: ${data.retMsg}`);
    return data.result;
}

export async function placeBybitLimitOrder({ apiKey, apiSecret, symbol, side, qty, price }) {
    const recvWindow = '5000';
    const orderBody = JSON.stringify({
        category: 'linear', symbol, side,
        orderType: 'Limit',
        qty: qty.toString(),
        price: price.toString(),
        timeInForce: 'PostOnly',
        positionIdx: side === 'Buy' ? 2 : 1,
        reduceOnly: true,
    });
    const res = await fetch(`${BYBIT_BASE}/v5/order/create`, {
        method: 'POST',
        headers: authHeaders(apiKey, apiSecret, recvWindow, orderBody),
        body: orderBody,
    });
    const data = await res.json();
    if (data.retCode !== 0) throw new Error(`Bybit: ${data.retMsg}`);
    return data.result;
}

export async function cancelBybitOrder({ apiKey, apiSecret, symbol, orderId }) {
    const recvWindow = '5000';
    const body = JSON.stringify({ category: 'linear', symbol, orderId });
    const res = await fetch(`${BYBIT_BASE}/v5/order/cancel`, {
        method: 'POST',
        headers: authHeaders(apiKey, apiSecret, recvWindow, body),
        body,
    });
    return await res.json();
}

export async function getBybitAllClosedPnl(apiKey, apiSecret, limit = 200) {
    const recvWindow = '5000';
    const qs = `category=linear&limit=${limit}`;
    const res = await fetch(`${BYBIT_BASE}/v5/position/closed-pnl?${qs}`, {
        headers: authHeaders(apiKey, apiSecret, recvWindow, qs),
    });
    const data = await res.json();
    if (data.retCode !== 0) throw new Error(`Bybit: ${data.retMsg}`);
    return data.result.list;
}

export async function getBybitOrderStatus({ apiKey, apiSecret, symbol, orderId }) {
    const recvWindow = '5000';
    const qs = `category=linear&symbol=${symbol}&orderId=${orderId}`;
    const res = await fetch(`${BYBIT_BASE}/v5/order/realtime?${qs}`, {
        headers: authHeaders(apiKey, apiSecret, recvWindow, qs),
    });
    const data = await res.json();
    if (data.retCode !== 0) throw new Error(`Bybit: ${data.retMsg}`);
    return data.result.list[0];
}
