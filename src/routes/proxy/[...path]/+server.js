import { env } from '$env/dynamic/private';
import { ProxyAgent, fetch as undiciFetch } from 'undici';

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

    // Forward ALL headers except host-related
    const headers = {};
    const skipHeaders = ['host', 'connection', 'transfer-encoding', 'content-length', 'accept-encoding'];

    for (const [key, value] of event.request.headers) {
        if (!skipHeaders.includes(key.toLowerCase())) {
            headers[key] = value;
        }
    }

    // Body for non-GET
    let body = null;
    if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
        body = await event.request.text();
        if (body) {
            headers['content-length'] = Buffer.byteLength(body).toString();
        }
    }

    const fetchOptions = {
        method: event.request.method,
        headers,
        body,
    };

    if (FIXIE_URL) {
        fetchOptions.dispatcher = new ProxyAgent(FIXIE_URL);
    }

    try {
        const response = await undiciFetch(targetUrl, fetchOptions);
        const data = await response.text();

        // Forward response headers
        const responseHeaders = {
            'Content-Type': response.headers.get('content-type') || 'application/json',
            'Access-Control-Allow-Origin': '*',
        };

        return new Response(data, {
            status: response.status,
            headers: responseHeaders,
        });
    } catch (err) {
        console.error(`Proxy error [${exchange}]:`, err.message);
        return new Response(JSON.stringify({ error: err.message, target: targetUrl }), { status: 502 });
    }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;