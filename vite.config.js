import tailwindcss from '@tailwindcss/vite';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({ 
    plugins: [tailwindcss(), sveltekit()],
    server: {
        proxy: {
            '/bybit': {
                target: 'https://api.bybit.com',
                changeOrigin: true,
                rewrite: (path) => path.replace(/^\/bybit/, ''),
            },
            '/binance': {
                target: 'https://fapi.binance.com',
                changeOrigin: true,
                rewrite: (path) => path.replace(/^\/binance/, ''),
            },
            '/api': {
                target: 'http://localhost:3001',
                changeOrigin: true,
            },
        },
      },
 });
