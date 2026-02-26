import { env } from '$env/dynamic/private';
import { HttpsProxyAgent } from 'https-proxy-agent';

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

    // Forward relevant headers
    const headers = {};
    const forwardHeaders = [
        'content-type',
        'x-bapi-api-key',
        'x-bapi-timestamp',
        'x-bapi-recv-window',
        'x-bapi-sign',
        'x-mbx-apikey',
    ];

    for (const [key, value] of event.request.headers) {
        if (forwardHeaders.includes(key.toLowerCase())) {
            headers[key] = value;
        }
    }

    let body = null;
    if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
        body = await event.request.text();
    }

    try {
        const fetchOptions = {
            method: event.request.method,
            headers,
            body,
        };

        // Use Fixie proxy agent in production
        if (FIXIE_URL) {
            const agent = new HttpsProxyAgent(FIXIE_URL);
            fetchOptions.agent = agent;
        }

        // Use node-fetch which supports agent option
        const nodeFetch = (await import('node-fetch')).default;
        const response = await nodeFetch(targetUrl, fetchOptions);
        const data = await response.text();

        return new Response(data, {
            status: response.status,
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (err) {
        console.error(`Proxy error [${exchange}]:`, err);
        return new Response(JSON.stringify({ error: err.message }), { status: 502 });
    }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;