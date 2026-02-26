import { env } from '$env/dynamic/private';
import axios from 'axios';

const FIXIE_URL = env.FIXIE_URL;
const TARGETS = {
    bybit: 'https://api.bybit.com',
    binance: 'https://fapi.binance.com',
};

function getProxyConfig() {
    if (!FIXIE_URL) return {};

    const url = new URL(FIXIE_URL);
    return {
        proxy: {
            protocol: 'http',
            host: url.hostname,
            port: parseInt(url.port),
            auth: {
                username: url.username,
                password: url.password,
            },
        },
    };
}

const proxyConfig = getProxyConfig();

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

    let data = undefined;
    if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
        data = await event.request.text();
    }

    try {
        const response = await axios({
            method: event.request.method.toLowerCase(),
            url: targetUrl,
            headers,
            data,
            ...proxyConfig,
            validateStatus: () => true, // don't throw on 4xx/5xx
            timeout: 15000,
        });

        return new Response(JSON.stringify(response.data), {
            status: response.status,
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (err) {
        console.error(`Proxy error [${exchange}]:`, err.message);
        return new Response(JSON.stringify({ error: err.message }), { status: 502 });
    }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const DELETE = proxyRequest;