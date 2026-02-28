# Funding Rate Arbitrage Dashboard — Project Documentation

> **Purpose:** This document serves as a complete context reference for AI assistants continuing work on this project. It covers architecture, implementation details, execution logic, deployment, and known bugs.

---

## 1. PROJECT OVERVIEW

A real-time cryptocurrency funding rate arbitrage dashboard that monitors funding rate differentials between Bybit and Binance perpetual futures, executes delta-neutral positions across both exchanges simultaneously, and tracks profitability with a SQLite backend.

**Core Concept:** When Exchange A pays a higher funding rate than Exchange B, go SHORT on Exchange A (collect funding) and LONG on Exchange B (pay less funding). The difference is your profit.

---

## 2. TECH STACK

| Layer | Technology |
|-------|-----------|
| Frontend | Svelte 5 (Runes syntax: `$state`, `$derived`, `$effect`, `$props`) |
| Build | Bun + Vite + SvelteKit |
| Styling | TailwindCSS v4 (`@tailwindcss/vite` plugin) + custom dark theme |
| Fonts | JetBrains Mono (monospace) + Outfit (sans) |
| API Calls | Axios (client-side with HMAC signing via Web Crypto API) |
| Backend API | Express.js on port 3001 |
| Database | bun:sqlite (NOT better-sqlite3 — Bun doesn't support it) |
| Dev Proxy | Vite proxy (CORS bypass for exchange APIs) |
| Prod Proxy | Nginx reverse proxy (self-hosted) or SvelteKit server routes (Vercel) |

---

## 3. FILE STRUCTURE

```
funding-arb/
├── src/
│   ├── lib/
│   │   ├── config.js              — Environment-aware base URLs
│   │   ├── store.js               — Svelte writable/derived stores (global state)
│   │   ├── services/
│   │   │   ├── funding.js         — Rate fetching, instrument info, qty precision
│   │   │   ├── bybit.js           — Bybit v5 API (orders, positions, funding, HMAC)
│   │   │   ├── binance.js         — Binance Futures API (orders, positions, HMAC)
│   │   │   ├── executor.js        — Full execution engine with verification
│   │   │   ├── preflight.js       — Pre-trade profitability checks (5 checks)
│   │   │   └── monitor.js         — Position monitoring (delta, PnL, funding)
│   │   └── components/
│   │       ├── Header.svelte       — Logo, countdown timers (1h + 4h), last update
│   │       ├── MetricsBar.svelte   — 4 cards: opportunities, spread, deployed, balance
│   │       ├── FundingTable.svelte  — Sortable table with filters (all/high/safe)
│   │       ├── ExecutionPanel.svelte — Trade execution with preflight checks
│   │       ├── PreflightPanel.svelte — Visual preflight check results
│   │       ├── PositionsPanel.svelte — Live position monitoring + close
│   │       ├── MonitorPanel.svelte   — Background monitoring with alerts
│   │       ├── ExecutionLog.svelte   — Timestamped action log (newest first)
│   │       └── ApiKeyModal.svelte    — Key entry + connection testing
│   ├── routes/
│   │   ├── +page.svelte            — Main dashboard layout
│   │   ├── analytics/
│   │   │   ├── +page.svelte        — Analytics dashboard
│   │   │   └── +layout.svelte      — Analytics layout wrapper
│   │   └── proxy/
│   │       └── [...path]/
│   │           └── +server.js      — Exchange API proxy (Vercel/Fixie)
│   ├── hooks.server.js             — Password protection middleware
│   └── app.css                     — TailwindCSS + custom theme variables + scrollbar styles
├── server/
│   ├── db.js                       — SQLite setup + migrations (uses bun:sqlite)
│   ├── api.js                      — Express REST API routes
│   └── index.js                    — Express server entry (port 3001)
├── vite.config.js                  — Vite + TailwindCSS + dev proxy config
├── svelte.config.js                — SvelteKit config with adapter
├── .env                            — API keys and secrets
├── Dockerfile                      — Multi-stage Bun build
├── docker-compose.yml              — App + Nginx containers
├── nginx.conf                      — Reverse proxy for exchanges + API + app
└── deploy.sh                       — Git pull + rebuild + restart
```

---

## 4. GLOBAL STATE (store.js)

```javascript
// Core data
fundingData          — writable([])     — Raw funding data from both exchanges
opportunities        — derived           — Sorted by hourly spread, with direction calc
selectedSymbol       — writable(null)   — Selected pair symbol (survives re-sorts)
selectedPair         — derived           — Finds pair by symbol from opportunities
direction            — writable('long') — 'long' or 'short' (Bybit side)
tradeInputs          — writable({size: 1000, leverage: 10})
apiKeys              — writable({bybitKey, bybitSecret, binanceKey, binanceSecret})
logs                 — writable([])     — Execution log entries (newest first)
positions            — writable([])     — Live merged positions from both exchanges
positionsLoading     — writable(false)
balances             — writable({bybitBalance, binanceBalance, totalBalance})
positionOpenTimes    — writable({})     — symbol -> timestamp, persisted in localStorage
feeConfig            — writable({bybitTaker: 0.00055, bybitMaker: 0.0002, binanceTaker: 0.0005, binanceMaker: 0.0002})
closeSettings        — writable({limitTimeout: 30, limitOffset: 0.01})
monitorActive        — writable(false)
monitorAlerts        — writable([])
monitorConfig        — writable({deltaThreshold, maxDeltaUSD, takeProfitPct, stopLossPct})
```

### IMPORTANT: selectedPair uses SYMBOL not INDEX

Previously used `selectedIndex` which broke on re-sort (every 30s). Changed to `selectedSymbol` which finds the pair by symbol from the opportunities array. This is critical — the old index-based approach caused the execution panel to lose its selected pair.

---

## 5. EXCHANGE API INTEGRATION

### 5.1 HMAC Signing (Client-Side)

Both exchanges use HMAC-SHA256 for authentication. Signing happens in the browser using Web Crypto API:

```javascript
async function createSignature(secret, params) {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(params));
    return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}
```

### 5.2 Bybit v5 API

- **Signature:** `timestamp + apiKey + recvWindow + requestBody` (for POST) or `timestamp + apiKey + recvWindow + queryString` (for GET)
- **Headers:** `X-BAPI-API-KEY`, `X-BAPI-TIMESTAMP`, `X-BAPI-RECV-WINDOW`, `X-BAPI-SIGN`
- **Hedge Mode:** `positionIdx: 1` for Buy (long), `positionIdx: 2` for Sell (short)
- **Close Orders:** Must use `reduceOnly: true` to avoid "not enough margin" errors
- **Funding Interval:** From `instruments-info` endpoint `fundingInterval` field (in minutes)

### 5.3 Binance Futures API

- **Signature:** HMAC of query string, appended as `&signature=xxx`
- **Headers:** `X-MBX-APIKEY`
- **Position Mode:** One-way mode (NO `positionSide` parameter — adding it causes error -4061)
- **Close Orders:** Use `reduceOnly=true`
- **Funding Interval:** From `GET /fapi/v1/fundingInfo` endpoint → `fundingIntervalHours` field. Do NOT derive from timestamps (inaccurate, was showing all pairs as 1h)
- **Income History:** `income` field is already signed (positive=received, negative=paid)
- **recvWindow:** Add `recvWindow=10000` to all signed requests when going through proxy (latency compensation)

### 5.4 Funding Rate Normalization

Different pairs have different funding intervals (1h, 4h, 8h). All rates are normalized to hourly:

```javascript
bybitHourly = bybitRate / (bybitIntervalMin / 60)    // e.g., 0.01% / (480/60) = 0.00125%/hr
binanceHourly = binanceRate / binanceIntervalH         // e.g., 0.01% / 8 = 0.00125%/hr
hourlySpread = Math.abs(bybitHourly - binanceHourly)
APR = hourlySpread × 24 × 365
```

### 5.5 Direction Logic

Direction is based on **hourly rate**, not raw rate:

```javascript
direction = bybitHourly > binanceHourly
    ? { bybit: 'SHORT', binance: 'LONG' }   // Short the higher rate
    : { bybit: 'LONG', binance: 'SHORT' }    // Short the higher rate
```

### 5.6 Quantity Precision

Each symbol has different lot size rules. Fetched once on mount from both exchanges:

```javascript
instrumentInfo[symbol] = {
    bybitQtyStep, bybitMinQty, bybitIntervalMin,
    binanceQtyStep, binanceMinQty
}

function roundQty(qty, symbol) {
    const step = Math.max(bybitStep, binanceStep);  // use the larger step
    const rounded = Math.floor(qty / step) * step;   // always floor
    return Math.max(rounded, minQty);
}
```

---

## 6. FEE STRUCTURE

| Exchange | Maker | Taker |
|----------|-------|-------|
| Bybit Futures | 0.020% | 0.055% |
| Binance Futures | 0.020% | 0.050% |

- Market orders = taker fees (used for opening and emergency closing)
- Limit PostOnly orders = maker fees (used for profitable leg closing)
- Fees are on **notional value** (qty × price), not margin
- Break-even calculation: `roundTripFees / hourlySpread` = hours needed

---

## 7. EXECUTION LOGIC

### 7.1 Pre-Trade Profitability Checks (preflight.js)

5 checks run before any execution:

1. **Spread vs Fees** — `hourlySpread > totalFeeRate / 24` (hourly funding must exceed amortized fees)
2. **Funding Yield** — `annualizedAPR >= 15%` minimum threshold
3. **Liquidity Depth** — Checks top-of-book on both exchanges, reduces size if needed (80% of available)
4. **Delta Bound** — Checks if total exposure (existing + new) < 3× total balance
5. **Balance Check** — Ensures margin available on both exchanges for the trade

If any check fails → trade is aborted. If liquidity is low → size is auto-adjusted.

### 7.2 Execution Engine (executor.js)

**Phase A: Setup (0-50ms)**
- Lock UI state, calculate qty with precision rounding

**Phase B: Fire (50-200ms)**
- `Promise.allSettled([bybitOrder, binanceOrder])` — parallel dispatch
- Uses `allSettled` not `all` so one failure doesn't lose the other result

**Phase C: Verification (200-500ms)**
- Fetch actual fill details from both exchanges (qty, avgPrice, fee)
- **Both filled:** Check qty mismatch > 0.1% tolerance → auto-hedge excess
- **One filled, one failed:** Emergency market close the filled leg immediately
- **Both failed:** Log error, nothing to clean up
- Check price divergence between exchanges

**Phase D: Record**
- Generate UUID `arb_id` linking both legs
- Record both trades + position to SQLite
- Store entry fees in position record

### 7.3 Smart Close Logic (PositionsPanel)

When closing a delta-neutral position:

1. **Identify legs:** Check unrealized PnL on each exchange
2. **Losing leg → Market close immediately** (get out fast)
3. **Profitable leg → Limit PostOnly close** (maker fee, no spread crossing)
4. **Poll every 2s** for limit fill (up to `limitTimeout` seconds)
5. **Timeout → Cancel limit → Market close as fallback**
6. Record in DB with correct fee rate (maker if limit filled, taker if fallback)

### 7.4 Position Monitoring (monitor.js)

Runs every 10 seconds when active:

| Check | Trigger | Action |
|-------|---------|--------|
| Delta Drift | Qty mismatch > threshold | Auto-rebalance (close excess) |
| Take Profit | Net PnL % > target | Alert (manual close) |
| Stop Loss | Net PnL % < threshold | Alert (manual close) |
| Funding Adverse | Paying on BOTH exchanges | Alert to review |
| Spread Flip | Optimal direction changed | Alert to review |

---

## 8. FUNDING HISTORY TRACKING

### The Problem
Funding history APIs return ALL historical records, not just current position. After closing and reopening, old funding payments pollute the total.

### The Solution (Priority Order)
1. **localStorage `positionOpenTimes`** — Stored when trade executes, cleared on close, persists across refreshes
2. **Bybit `createdTime`** — From position endpoint
3. **Binance `REALIZED_PNL` income** — Last close timestamp + 1ms = position opened after
4. **Fallback:** 24 hours ago

### Bybit Funding Sign Convention
```javascript
// execFee is always positive (absolute value)
if (side === 'Sell') {
    signedFunding = feeRate >= 0 ? -fee : fee;   // Short: positive rate = receive
} else {
    signedFunding = feeRate >= 0 ? fee : -fee;    // Long: positive rate = pay
}
```

### Binance Funding
`income` field is already signed. Sum directly.

---

## 9. DATABASE SCHEMA (SQLite via bun:sqlite)

### Tables

**trades** — Every order placed
- `arb_id` TEXT (UUID grouping both legs)
- `exchange` TEXT ('bybit'/'binance')
- `symbol`, `side`, `qty`, `price`, `notional`, `leverage`, `fee`, `order_id`
- `action` TEXT ('open'/'close')

**positions** — Delta-neutral positions
- `arb_id` TEXT UNIQUE
- `symbol`, `pair`, `bybit_side`, `binance_side`
- `bybit_entry_price`, `binance_entry_price`, `qty`, `notional`, `leverage`
- `status` TEXT ('open'/'closed')
- `close_pnl`, `total_funding`, `total_fees`, `net_pnl`
- `opened_at`, `closed_at`

**funding_history** — Funding payments
- `arb_id`, `exchange`, `symbol`, `side`, `funding_rate`, `amount`, `interval_h`
- `settled_at` DATETIME
- UNIQUE(exchange, symbol, settled_at) — upsert support

**snapshots** — Portfolio snapshots (every 5 min)
- `bybit_balance`, `binance_balance`, `total_balance`
- `total_deployed`, `unrealized_pnl`, `open_positions`

### API Endpoints (Express on port 3001)
- `POST/GET /api/trades` — Record and query trades
- `POST/GET/PATCH /api/positions` — CRUD positions
- `POST/GET /api/funding` — Record and query funding
- `POST /api/funding/batch` — Batch insert
- `POST/GET /api/snapshots` — Portfolio snapshots
- `GET /api/analytics/pnl` — Daily PnL breakdown
- `GET /api/analytics/best-pairs` — Ranked pair performance
- `GET /api/analytics/overview` — Total stats + win rate
- `GET /api/analytics/equity-curve` — Balance over time

### Important: bun:sqlite NOT better-sqlite3
`better-sqlite3` is NOT supported in Bun. Use `import { Database } from 'bun:sqlite'`. The API is the same (`.prepare().run()`, `.all()`, `.get()`).

---

## 10. DEPLOYMENT

### 10.1 Local Development (WSL/Linux)

```bash
bun install
bun run server          # Terminal 1: Express API on :3001
bun run dev             # Terminal 2: SvelteKit on :5173
```

Vite proxy handles CORS:
```javascript
// vite.config.js
server: {
    proxy: {
        '/bybit': { target: 'https://api.bybit.com', changeOrigin: true, rewrite: path => path.replace(/^\/bybit/, '') },
        '/binance': { target: 'https://fapi.binance.com', changeOrigin: true, rewrite: path => path.replace(/^\/binance/, '') },
        '/api': { target: 'http://localhost:3001', changeOrigin: true },
    }
}
```

### 10.2 Docker (Recommended for Production)

```bash
docker compose up -d --build
```

- **App container:** Bun running SvelteKit (:3000) + Express API (:3001)
- **Nginx container:** Reverse proxy on :80/:443, handles exchange API proxying
- **Volume:** `./data:/app/data` for persistent SQLite DB
- **SSL:** Certbot + Let's Encrypt

Nginx proxies:
- `/bybit/` → `https://api.bybit.com/`
- `/binance/` → `https://fapi.binance.com/`
- `/api/` → `http://app:3001`
- `/` → `http://app:3000`

### 10.3 Vercel (Attempted — Issues)

**Working:**
- Frontend renders
- Password protection via `hooks.server.js`
- SvelteKit adapter: `@sveltejs/adapter-vercel`

**NOT working well:**
- Exchange API proxying via Fixie (HTTP proxy for static IP)
- Multiple approaches tried: `https-proxy-agent`, `node-fetch`, `undici`, raw `net.connect`, axios `proxy` option
- Main issues: `ERR_UNEXPECTED_PROXY_AUTH` (407 forwarded to browser), `Network Error`, serverless runtime limitations with raw sockets

**If retrying Vercel + Fixie:**
- The axios `proxy` option approach was closest to working
- Must use `transformResponse: [(data) => data]` to prevent double-parsing
- Must use `axios.defaults.adapter = 'http'` to force Node adapter
- Must add `recvWindow=10000` to all Binance signed requests
- The server route must NEVER return 407 to browser (catch and convert to 500)

### 10.4 Environment Variables

```env
VITE_BYBIT_API_KEY=xxx          # Client-side (VITE_ prefix)
VITE_BYBIT_API_SECRET=xxx
VITE_BINANCE_API_KEY=xxx
VITE_BINANCE_API_SECRET=xxx
SITE_PASSWORD=xxx                # Server-side (hooks.server.js)
FIXIE_URL=xxx                    # Server-side (Vercel proxy only)
DB_PATH=/app/data/funding-arb.db # Server-side (Docker)
```

### 10.5 IP Whitelisting

- Get server IP: `curl ifconfig.me`
- WSL uses Windows host public IP for outbound traffic
- Add IP to both Bybit and Binance API key settings
- Can use "No IP restriction" for trade-only keys (no withdrawals)

---

## 11. UI/UX DETAILS

### 11.1 Password Protection
`src/hooks.server.js` — blocks all routes, shows a styled login page, sets 30-day cookie. Disabled in `dev` mode via `import { dev } from '$app/environment'`.

### 11.2 Countdown Timers (Header)
- **1h timer:** Countdown to next :00 minute mark
- **4h timer:** Countdown to next 00:00, 04:00, 08:00, 12:00, 16:00, 20:00 UTC

### 11.3 Responsive Design
- MetricsBar: `grid-cols-2 lg:grid-cols-4`
- Main grid: `grid-cols-1 lg:grid-cols-[1fr_380px]`
- Tables: `overflow-x-auto` with `min-w-[700px]`, hide columns on mobile with `hidden md:table-cell`
- Custom scrollbars: `.custom-scroll` class in app.css

### 11.4 Execution Log
- Newest first (prepend, not append)
- Fixed height 250px, scrollable
- Color coded: info=blue, success=green, error=red, warn=amber

### 11.5 Analytics Page (`/analytics`)
- Route: `/analytics` with back navigation
- SVG charts (equity curve, daily PnL bars)
- Overview cards, best pairs table, position history, funding summary
- Time range selector (7d/14d/30d/90d/1y)

---

## 12. KNOWN BUGS & ISSUES

### 12.1 RESOLVED

| Bug | Root Cause | Fix |
|-----|-----------|-----|
| Bybit "position idx not match" | Used `positionIdx: 0` | Changed to `1` (Buy) / `2` (Sell) |
| Binance error -4061 | Added `positionSide` param | Removed it (account in one-way mode) |
| "Qty invalid" on execution | No precision rounding | Implemented `roundQty()` per-symbol step size |
| All Binance pairs show 1h interval | Derived interval from timestamps | Used `/fapi/v1/fundingInfo` endpoint |
| Funding shows historical data | No filter by position open time | Priority: localStorage > createdTime > REALIZED_PNL > 24h fallback |
| Selected pair lost on rate refresh | Used array index | Changed to symbol-based lookup |
| Close fails "not enough margin" | Opening new position instead of closing | Added `reduceOnly: true` |
| `$10-20 loss on close` | Bid-ask spread + taker fees on both legs | Added smart close (limit for profit leg, market for losing leg) |
| `better-sqlite3` not supported | Bun incompatibility | Switched to `bun:sqlite` |
| `execSize` undefined in template | Not reactive, only set in function | Changed to `$derived(adjustedSize \|\| inputs.size)` |
| Preflight stale after pair change | No reset on pair change | Added `$effect` to reset preflight state |

### 12.2 OPEN / PARTIALLY RESOLVED

| Issue | Status | Notes |
|-------|--------|-------|
| Vercel + Fixie proxy | Unresolved | Multiple approaches failed. Docker/VPS recommended instead |
| Funding history across browsers | Workaround | Falls back to exchange timestamps if localStorage empty |
| No automatic rollback on partial fill | Implemented in executor.js | Emergency close fires but no retry logic |
| Limit close may leave naked position | Mitigated | Timeout fallback to market close after 30s |
| Snapshot recording | Partially working | Only records if positions panel is active and refreshing |

---

## 13. SVELTE 5 GOTCHAS

- **No `$store` in template:** Use `let x = $derived($store)` in script, reference `x` in template
- **`{@const}` placement:** Only valid inside `{#each}` or `{#if}` blocks, not at component top level
- **`$effect` for side effects:** Replaces `$:` reactive statements from Svelte 4
- **`$props()` for component props:** `let { prop } = $props()` replaces `export let prop`
- **`$state` for local reactive:** Replaces `let x = value` for reactive local state
- **`$derived` for computed:** Replaces `$:` computed values

---

## 14. CONFIG.JS ENVIRONMENT SWITCHING

```javascript
import { browser } from '$app/environment';
const isDev = browser && window.location.hostname === 'localhost';

// Dev: Vite proxy handles CORS
// Prod (Docker/VPS): Nginx proxy handles CORS
// Prod (Vercel): SvelteKit server routes handle CORS + Fixie proxy
export const BYBIT_BASE = isDev ? '/bybit' : '/proxy/bybit';  // or '/bybit' for Docker
export const BINANCE_BASE = isDev ? '/binance' : '/proxy/binance';  // or '/binance' for Docker
export const API_BASE = isDev ? '/api' : null;  // null disables DB on Vercel
```

For Docker deployment, since Nginx handles proxying, config should be:
```javascript
export const BYBIT_BASE = '/bybit';
export const BINANCE_BASE = '/binance';
export const API_BASE = '/api';
```

---

## 15. QUICK REFERENCE: COMMON OPERATIONS

### Add a new exchange endpoint
1. Add function in `services/bybit.js` or `services/binance.js`
2. Use `${BYBIT_BASE}` or `${BINANCE_BASE}` prefix
3. Sign with `createSignature()` per exchange format
4. Import and use in component

### Add a new store value
1. Add to `store.js` with `writable()` or `derived()`
2. Import in components: `import { myStore } from '$lib/store.js'`
3. Use as `$derived($myStore)` in component script

### Add a new API endpoint
1. Add route in `server/api.js`
2. Use `db.prepare().run/all/get()` for queries
3. Access via `fetch('/api/your-endpoint')`

### Deploy update (Docker)
```bash
ssh root@server
cd ~/funding-arb
git pull && docker compose up -d --build
```
