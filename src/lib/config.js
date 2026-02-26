import { browser } from '$app/environment';

const isDev = browser && window.location.hostname === 'localhost';

// Bybit: direct in prod (no IP whitelist needed), proxy in dev (CORS)
// Binance: always proxy (IP whitelist required)
export const BYBIT_BASE = isDev ? '/bybit' : '/proxy/bybit';
export const BINANCE_BASE = isDev ? '/binance' : '/proxy/binance';
export const API_BASE = isDev ? '/api' : null;