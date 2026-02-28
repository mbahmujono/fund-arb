import { dev } from '$app/environment';

// Dev: Vite proxy → /bybit, /binance, /api
// Prod (Docker/VPS): Express or Nginx → same paths
export const BYBIT_BASE = '/bybit';
export const BINANCE_BASE = '/binance';
export const API_BASE = dev ? '/api' : '/api';
