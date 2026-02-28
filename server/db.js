import { Database } from 'bun:sqlite';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.DB_PATH || join(__dirname, '..', 'funding-arb.db');

const db = new Database(dbPath, { create: true });

// Enable WAL mode
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

// Run migrations
db.exec(`
  CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    arb_id TEXT NOT NULL,
    exchange TEXT NOT NULL CHECK(exchange IN ('bybit', 'binance')),
    symbol TEXT NOT NULL,
    side TEXT NOT NULL CHECK(side IN ('LONG', 'SHORT')),
    qty REAL NOT NULL,
    price REAL,
    notional REAL,
    leverage INTEGER DEFAULT 1,
    fee REAL DEFAULT 0,
    order_id TEXT,
    action TEXT NOT NULL CHECK(action IN ('open', 'close')),
    created_at DATETIME DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS positions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    arb_id TEXT NOT NULL UNIQUE,
    symbol TEXT NOT NULL,
    pair TEXT NOT NULL,
    bybit_side TEXT NOT NULL,
    binance_side TEXT NOT NULL,
    bybit_entry_price REAL,
    binance_entry_price REAL,
    qty REAL NOT NULL,
    notional REAL,
    leverage INTEGER DEFAULT 1,
    opened_at DATETIME DEFAULT (datetime('now')),
    closed_at DATETIME,
    status TEXT DEFAULT 'open' CHECK(status IN ('open', 'closed')),
    close_pnl REAL DEFAULT 0,
    total_funding REAL DEFAULT 0,
    total_fees REAL DEFAULT 0,
    net_pnl REAL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS funding_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    arb_id TEXT NOT NULL,
    exchange TEXT NOT NULL CHECK(exchange IN ('bybit', 'binance')),
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    funding_rate REAL,
    amount REAL NOT NULL,
    interval_h REAL,
    settled_at DATETIME NOT NULL,
    UNIQUE(exchange, symbol, settled_at)
  );

  CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bybit_balance REAL DEFAULT 0,
    binance_balance REAL DEFAULT 0,
    total_balance REAL DEFAULT 0,
    total_deployed REAL DEFAULT 0,
    unrealized_pnl REAL DEFAULT 0,
    open_positions INTEGER DEFAULT 0,
    captured_at DATETIME DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_trades_arb_id ON trades(arb_id);
  CREATE INDEX IF NOT EXISTS idx_trades_symbol ON trades(symbol);
  CREATE INDEX IF NOT EXISTS idx_positions_status ON positions(status);
  CREATE INDEX IF NOT EXISTS idx_positions_symbol ON positions(symbol);
  CREATE INDEX IF NOT EXISTS idx_funding_arb_id ON funding_history(arb_id);
  CREATE INDEX IF NOT EXISTS idx_funding_settled ON funding_history(settled_at);
  CREATE INDEX IF NOT EXISTS idx_snapshots_captured ON snapshots(captured_at);

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

export default db;