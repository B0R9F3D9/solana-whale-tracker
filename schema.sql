-- Cloudflare D1 Database Schema for Solana Whale Tracker (Optimized for D1 Free Tier write budget)

CREATE TABLE IF NOT EXISTS whales (
  ata_address TEXT PRIMARY KEY,
  owner_address TEXT NOT NULL,
  rank INTEGER,
  tag TEXT DEFAULT 'WHALE',
  raw_balance TEXT NOT NULL,
  ui_balance REAL NOT NULL,
  last_signature TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS whale_events (
  id INTEGER PRIMARY KEY,
  signature TEXT NOT NULL,
  block_time INTEGER NOT NULL,
  owner_address TEXT NOT NULL,
  rank INTEGER,
  tag TEXT,
  event_type TEXT NOT NULL,
  token_delta REAL NOT NULL,
  usd_or_sol_value TEXT,
  counterparty TEXT,
  UNIQUE(signature, owner_address)
);

CREATE INDEX IF NOT EXISTS idx_events_time ON whale_events(block_time DESC);
CREATE INDEX IF NOT EXISTS idx_whales_owner ON whales(owner_address);
