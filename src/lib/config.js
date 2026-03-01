import { browser } from '$app/environment';

export const BYBIT_BASE = browser ? '/bybit' : 'https://api.bybit.com';
export const BINANCE_BASE = browser ? '/binance' : 'https://fapi.binance.com';
export const API_BASE = '/api';