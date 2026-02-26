import { env } from '$env/dynamic/private';
import http from 'http';
import https from 'https';
import tls from 'tls';

const FIXIE_URL = env.FIXIE_URL;
const TARGETS = {
    bybit: 'https://api.bybit.com',
    binance: 'https://fapi.binance.com',
};

function connectThroughProxy(targetHost) {
    return new Promise((resolve, reject) => {
        const proxy = new URL(FIXIE_URL);
        const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');

        const req = http.request({
            host: proxy.hostname,
            port: parseInt(proxy.port),
            method: 'CONNECT',
            path: `${targetHost}:443`,
            headers: {
                'Proxy-Authorization': `Basic ${auth}`,
                'Host': `${targetHost}:443`,
            },
        });

        req.on('connect', (res, socket) => {
            if (res.statusCode !== 200) {
                socket.destroy();
                reject(new Error(`Proxy CONNECT failed: ${res.statusCode}`));
                return;
            }

            const tlsSocket = tls.connect({
                host: targetHost,
                socket: socket,
                servername: targetHost,
            }, () => {
                resolve(tlsSocket);
            });

            tlsSocket.on('error', reject);
        });

        req.on('error', reject);
        req.setTimeout(10000, () => {
            req.destroy();
            reject(new Error('Proxy connect timeout'));
        });

        req.end();
    });
}

function makeProxiedRequest(targetUrl, method, headers, body) {
    return new Promise(async (resolve, reject) => {
        const parsed = new URL(targetUrl);

        try {
            const socket = await connectThroughProxy(parsed.hostname);

            const reqOptions = {
                hostname: parsed.hostname,
                path: parsed.pathname + parsed.search,
                method: method,
                headers: {
                    ...headers,
                    'Host': parsed.hostname,
                },
                socket: socket,
                createConnection: () => socket,
            };

            const req = https.request(reqOptions, (res) => {
                let data = '';
                res.on('data', (chunk) => data += chunk);
                res.on('end', () => {
                    resolve({ statusCode: res.statusCode, body: data });
                });
            });

            req.on('error', reject);
            req.setTimeout(15000, () => {
                req.destroy();
                reject(new Error('Request timeout'));
            });

            if (body) req.write(body);
            req.end();
        } catch (err) {
            reject(err);
        }
    });
}

function makeDirectRequest(targetUrl, method, headers, body) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(targetUrl);

        const req = https.request({
            hostname: parsed.hostname,
            port: 443,
            path: parsed.pathname + parsed.search,
            method: method,
            headers: { ...headers, Host: parsed.hostname },
        }, (res) => {
            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => {
                resolve({ statusCode: res.statusCode, body: data });
            });
        });

        req.on('error', reject);
        req.setTimeout(15000, () => {
            req.destroy();
            reject(new Error('Request timeout'));
        });

        if (body) req.write(body);
        req.end();
    });
}

async function proxyRequest(event) {
    const path = event.params.path;
    const url = new URL(event.request.url);

    const [exchange, ...rest] = path.split('/');
    const target = TARGETS[exchange];

    if (!target) {
        return new Response(JSON.stringify({ error: 'Unknown exchange' }), { status: 400 });
    }

    const targetUrl = `${target}/${rest.join('/')}${url.search}`;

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
        const result = FIXIE_URL
            ? await makeProxiedRequest(targetUrl, event.request.method, headers, body)
            : await makeDirectRequest(targetUrl, event.request.method, headers, body);

        return new Response(result.body, {
            status: result.statusCode,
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