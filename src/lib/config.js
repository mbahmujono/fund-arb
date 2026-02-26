import { browser } from '$app/environment';

const isDev = browser && window.location.hostname === 'localhost';

// In dev: use Vite proxy. In prod: use SvelteKit proxy route
export const BYBIT_BASE = isDev ? '/bybit' : '/proxy/bybit';
export const BINANCE_BASE = isDev ? '/binance' : '/proxy/binance';
export const API_BASE = isDev ? '/api' : null;