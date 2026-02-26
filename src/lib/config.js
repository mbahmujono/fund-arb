import { browser } from '$app/environment';

const isDev = browser && window.location.hostname === 'localhost';

export const BYBIT_BASE = isDev ? 'proxy/bybit' : '/proxy/bybit';
export const BINANCE_BASE = isDev ? 'proxy/binance' : '/proxy/binance';
export const API_BASE = isDev ? '/api' : null;