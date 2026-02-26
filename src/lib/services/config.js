import { browser } from '$app/environment';

const isDev = browser && window.location.hostname === 'localhost';

export const BYBIT_BASE = isDev ? '/bybit' : 'https://api.bybit.com';
export const BINANCE_BASE = isDev ? '/binance' : 'https://fapi.binance.com';
export const API_BASE = isDev ? '/api' : null; // null = DB disabled in production