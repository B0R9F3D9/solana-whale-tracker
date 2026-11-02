-- Cloudflare D1 Database Schema for Solana Whale Tracker

CREATE TABLE IF NOT EXISTS whales (
  ata_address TEXT PRIMARY KEY,
  owner_address TEXT NOT NULL,
  rank INTEGER,
  tag TEXT DEFAULT 'WHALE', -- 'WHALE', 'TREASURY', 'LP_POOL', 'CEX_MM', 'BINANCE_CLUSTER', 'CHILD_OF_RANK_X'
  raw_balance TEXT NOT NULL, -- BigInt as string to preserve precision
  ui_balance REAL NOT NULL,
  last_signature TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS whale_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  signature TEXT NOT NULL,
  block_time INTEGER NOT NULL,
  owner_address TEXT NOT NULL,
  rank INTEGER,
  tag TEXT,
  event_type TEXT NOT NULL, -- 'DEX_BUY', 'DEX_SELL', 'TRANSFER_OUT', 'TRANSFER_IN', 'WHALE_SPLIT'
  token_delta REAL NOT NULL,
  usd_or_sol_value TEXT,
  counterparty TEXT,
  UNIQUE(signature, owner_address)
);

CREATE INDEX IF NOT EXISTS idx_events_time ON whale_events(block_time DESC);
CREATE INDEX IF NOT EXISTS idx_whales_owner ON whales(owner_address);
CREATE INDEX IF NOT EXISTS idx_whales_rank ON whales(rank);
