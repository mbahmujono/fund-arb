import { Database } from 'bun:sqlite';

export function createTestDb() {
    const db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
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

        CREATE TABLE IF NOT EXISTS settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
    `);
    return db;
}

export const testKeys = {
    bybitKey: 'test-bb',
    bybitSecret: 'test-bbs',
    binanceKey: 'test-bn',
    binanceSecret: 'test-bns',
};
