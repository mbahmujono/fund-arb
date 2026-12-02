# Funding Rate Arbitrage Dashboard — Claude Code Reference

## Project Overview
Real-time crypto funding rate arbitrage dashboard. Monitors rate differentials between Bybit and Binance perpetual futures, executes delta-neutral positions, tracks profitability with SQLite backend.

**Core Concept:** SHORT the exchange paying higher funding rate, LONG the other. Profit = rate differential minus fees.

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | Svelte 5 (Runes: `$state`, `$derived`, `$effect`, `$props`) |
| Build | **Bun** + Vite + SvelteKit |
| Styling | TailwindCSS v4 (`@tailwindcss/vite` plugin) |
| API Calls | Axios + Web Crypto API (HMAC signing) |
| Backend | Express.js on port 3001 |
| Database | `bun:sqlite` — **NOT** `better-sqlite3` (Bun incompatible) |

---

## Commands

```bash
bun install
bun run server    # Terminal 1: Express API on :3001
bun run dev       # Terminal 2: SvelteKit on :5173

# Docker (production)
docker compose up -d --build
```

---

## Key File Paths

```
src/lib/
  config.js          — Environment-aware base URLs
  store.js           — Global state (writable/derived)
  services/
    funding.js       — Rate fetching, instrument info, qty precision
    bybit.js         — Bybit v5 API (orders, positions, HMAC)
    binance.js       — Binance Futures API (orders, positions, HMAC)
    executor.js      — Full execution engine with verification
    preflight.js     — Pre-trade profitability checks (5 checks)
    monitor.js       — Position monitoring (delta, PnL, funding)
  components/
    Header.svelte, MetricsBar.svelte, FundingTable.svelte
    ExecutionPanel.svelte, PreflightPanel.svelte
    PositionsPanel.svelte, MonitorPanel.svelte
    ExecutionLog.svelte, ApiKeyModal.svelte
server/
  db.js              — SQLite setup + migrations
  api.js             — Express REST API routes
  index.js           — Express entry point
```

---

## Critical Rules & Gotchas

### Database
- **Always use `bun:sqlite`**: `import { Database } from 'bun:sqlite'`
- API: `.prepare().run()`, `.all()`, `.get()`

### Svelte 5 Runes
- No `$store` syntax in templates — use `let x = $derived($store)` in script
- `{@const}` only valid inside `{#each}` or `{#if}` blocks
- `$effect` replaces `$:` reactive statements
- `$props()` replaces `export let prop`

### Bybit v5 API
- Hedge mode: `positionIdx: 1` (Buy/Long), `positionIdx: 2` (Sell/Short)
- Close orders: must use `reduceOnly: true`
- Signature: `timestamp + apiKey + recvWindow + body` (POST) or `+ queryString` (GET)

### Binance Futures API
- Account is in **one-way mode** — do NOT add `positionSide` param (causes error -4061)
- Close orders: use `reduceOnly=true`
- Funding interval: use `/fapi/v1/fundingInfo` endpoint — do NOT derive from timestamps
- Add `recvWindow=10000` to all signed requests through proxy

### Global State (`store.js`)
- `selectedSymbol` (NOT index) — survives re-sorts every 30s
- `selectedPair = derived` — finds pair by symbol from opportunities array
- Direction based on **hourly rate**, not raw rate

### Funding Rate Normalization
```javascript
bybitHourly = bybitRate / (bybitIntervalMin / 60)
binanceHourly = binanceRate / binanceIntervalH
hourlySpread = Math.abs(bybitHourly - binanceHourly)
```

### Quantity & Price Precision
- Use `Math.max(bybitStep, binanceStep)` for step size
- Always `Math.floor` (never round up)
- Prices: `roundPrice(price, symbol, exchange, mode)` — each exchange has its own tick size; never `toFixed(4)`
- Symbols not `Trading`/`TRADING` on both sides are dropped from opportunities (instrument info refreshes hourly)

---

## Execution Flow

1. **Preflight (7 checks):** direction, tradable on both exchanges (status, qty step, min/max qty, min notional), spread vs full round-trip cost, APR, liquidity depth (≤30% of 50-level book), delta bound, balance
2. **Validate:** `validateOrder()` again right before sending — an order one exchange would reject is never sent
3. **Fire:** `Promise.allSettled([bybitOrder, binanceOrder])` — parallel
4. **Verify:** poll until both orders reach a final status. Auto-hedge a mismatch only when both fills are confirmed. If one leg failed, emergency-close the filled qty of the other with retries
5. **Record:** UUID `arb_id` linking both legs → SQLite

### Entry cost rule (`server/services/preflight.js` → `DEFAULT_ENTRY_CONFIG`)
Open only when `edge %/h × expectedHoldHours ≥ minEdgeMultiple × round-trip cost`, where round-trip cost = 4 taker fees + 2× entry slippage + cross-exchange price gap (when against you). Defaults: `expectedHoldHours: 24`, `minEdgeMultiple: 1.5`. Override per request with `entryConfig`.

### Exit monitor (`server/services/exitMonitor.js`)
Runs on the server after every fetch cycle (10s). Closes a hedged position with `smartClose` when it pays more than `flipBufferPctPerHour` for `confirmMinutes`; retries failed closes; finishes half-closed positions. Optional take-profit / stop-loss. Config is stored in `settings.exit_config`:
- `GET/PUT /api/exit/config`, `GET /api/exit/status` (also pushed over SSE as `exitMonitor`)
- Defaults: `enabled: true`, `flipBufferPctPerHour: 0.002`, `confirmMinutes: 15`, `scope: 'all_hedged'`, `maxCloseAttempts: 5`, `retryMinutes: 1`
- The browser monitor (`src/lib/services/monitor.js`) only shows alerts; closing is the server's job

### Smart Close Logic
- Losing leg → **Market close** (fast exit)
- Profitable leg → **Limit PostOnly** (maker fee), poll 2s, timeout → market fallback

---

## Fee Reference

| Exchange | Maker | Taker |
|----------|-------|-------|
| Bybit | 0.020% | 0.055% |
| Binance | 0.020% | 0.050% |

Fees on **notional value** (qty × price), not margin.

---

## Config.js Pattern

```javascript
// Dev: Vite proxy handles CORS
// Prod Docker: Nginx handles CORS
export const BYBIT_BASE = isDev ? '/bybit' : '/bybit';   // Nginx proxies /bybit/
export const BINANCE_BASE = isDev ? '/binance' : '/binance';
export const API_BASE = '/api';
```

---

## API Endpoints (Express :3001)

- `POST/GET /api/trades` — trades
- `POST/GET/PATCH /api/positions` — positions
- `POST/GET /api/funding` — funding history
- `POST /api/funding/batch` — batch insert
- `POST/GET /api/snapshots` — portfolio snapshots
- `GET /api/analytics/pnl` — daily PnL
- `GET /api/analytics/best-pairs` — pair performance
- `GET /api/analytics/overview` — totals + win rate
- `GET /api/analytics/equity-curve` — balance over time

---

## Deployment Notes

### Docker (Recommended)
- App container: Bun (SvelteKit :3000 + Express :3001)
- Nginx container: reverse proxy on :80/:443
- Volume: `./data:/app/data` for persistent SQLite
- `DB_PATH=/app/data/funding-arb.db`

### Vercel — NOT recommended
- Exchange API proxying via Fixie is unreliable
- Stick with Docker/VPS

### IP Whitelisting
- Get server IP: `curl ifconfig.me`
- Whitelist on Bybit + Binance API key settings

---

## Known Open Issues

| Issue | Notes |
|-------|-------|
| Vercel + Fixie proxy | Unresolved — use Docker instead |
| Snapshot recording | Only records when positions panel is active |
| Entry is taker on both legs | Maker entry would cut fees but risks legging; not implemented |
