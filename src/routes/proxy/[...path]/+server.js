import { env } from '$env/dynamic/private';

const FIXIE_URL = env.FIXIE_URL;
const TARGETS = {
    bybit: 'https://api.bybit.com',
    binance: 'https://fapi.binance.com',
};

async function proxyRequest(event) {
    const path = event.params.path;
    const url = new URL(event.request.url);

    const [exchange, ...rest] = path.split('/');
    const target = TARGETS[exchange];

    if (!target) {
        return new Response(JSON.stringify({ error: 'Unknown exchange' }), { status: 400 });
    }

    const targetUrl = `${target}/${rest.join('/')}${url.search}`;

    // Collect headers to forward
    const headers = {};
    for (const [key, value] of event.request.headers) {
        const k = key.toLowerCase();
        if (k === 'content-type' || k === 'x-bapi-api-key' || k === 'x-bapi-timestamp' ||
            k === 'x-bapi-recv-window' || k === 'x-bapi-sign' || k === 'x-mbx-apikey') {
            headers[key] = value;
        }
    }

    let body = undefined;
    if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
        body = await event.request.text();
    }

    try {
        const nodeFetch = (await import('node-fetch')).default;

        const fetchOptions = {
            method: event.request.method,
            headers,
            body,
        };

        // Route through Fixie proxy
        if (FIXIE_URL) {
            const { HttpsProxyAgent } = await import('https-proxy-agent');
            fetchOptions.agent = new HttpsProxyAgent(FIXIE_URL);
        }

        const response = await nodeFetch(targetUrl, fetchOptions);
        const data = await response.text();

        return new Response(data, {
            status: response.status,
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (err) {
        console.error(`Proxy error [${exchange}]:`, err.message);
        return new Response(JSON.stringify({ error: err.message }), { status: 500 });
    }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;