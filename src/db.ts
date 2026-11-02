// Cloudflare D1 Database Helper (Strictly Batching Operations)

import type { WhaleRow, WhaleEvent, ChildWalletCandidate } from "./types";

/**
 * Loads all tracked whales from D1
 */
export async function loadTrackedWhales(db: D1Database): Promise<WhaleRow[]> {
  const result = await db
    .prepare(
      `SELECT ata_address, owner_address, rank, tag, raw_balance, ui_balance, last_signature, updated_at
       FROM whales
       ORDER BY rank ASC, ui_balance DESC`
    )
    .all<WhaleRow>();

  return result.results || [];
}

/**
 * Executes an array of D1 prepared statements in chunks (max 100 per batch)
 */
async function executeBatchChunked(
  db: D1Database,
  statements: D1PreparedStatement[]
): Promise<void> {
  if (statements.length === 0) return;
  const chunkSize = 100;
  for (let i = 0; i < statements.length; i += chunkSize) {
    const chunk = statements.slice(i, i + chunkSize);
    await db.batch(chunk);
  }
}

/**
 * Updates changed whales' balance and latest signature in D1 using batch()
 */
export async function updateWhaleBalancesBatch(
  db: D1Database,
  updates: Array<{
    ata_address: string;
    raw_balance: string; // BigInt as string
    ui_balance: number;
    last_signature: string | null;
  }>
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const statements: D1PreparedStatement[] = [];

  for (const u of updates) {
    statements.push(
      db
        .prepare(
          `UPDATE whales
         SET raw_balance = ?, ui_balance = ?, last_signature = COALESCE(?, last_signature), updated_at = ?
         WHERE ata_address = ?`
        )
        .bind(u.raw_balance, u.ui_balance, u.last_signature, now, u.ata_address)
    );
  }

  await executeBatchChunked(db, statements);
}

/**
 * Inserts detected whale events into D1 whale_events
 */
export async function recordWhaleEventsBatch(db: D1Database, events: WhaleEvent[]): Promise<void> {
  const statements: D1PreparedStatement[] = [];

  for (const e of events) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO whale_events
         (signature, block_time, owner_address, rank, tag, event_type, token_delta, usd_or_sol_value, counterparty)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          e.signature,
          e.block_time,
          e.owner_address,
          e.rank,
          e.tag,
          e.event_type,
          e.token_delta,
          e.usd_or_sol_value || null,
          e.counterparty || null
        )
    );
  }

  await executeBatchChunked(db, statements);
}

/**
 * Inserts newly discovered child wallets (anti-sybil tracking)
 */
export async function registerChildWalletsBatch(
  db: D1Database,
  children: ChildWalletCandidate[]
): Promise<void> {
  if (children.length === 0) return;

  const now = Math.floor(Date.now() / 1000);
  const statements: D1PreparedStatement[] = [];

  for (const c of children) {
    statements.push(
      db
        .prepare(
          `INSERT INTO whales (ata_address, owner_address, rank, tag, raw_balance, ui_balance, last_signature, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?)
         ON CONFLICT(ata_address) DO UPDATE SET
           tag = excluded.tag,
           raw_balance = excluded.raw_balance,
           ui_balance = excluded.ui_balance,
           last_signature = COALESCE(excluded.last_signature, whales.last_signature),
           updated_at = excluded.updated_at`
        )
        .bind(
          c.destAta,
          c.destOwner,
          c.tag,
          c.initialRawBalance,
          c.initialUiBalance,
          c.lastSignature,
          now
        )
    );
  }

  await executeBatchChunked(db, statements);
}

/**
 * Upserts Top roster from on-chain sync:
 * 1. Resets old ranks (prevents duplicate ranks and ghost rank retention).
 * 2. Upserts new top roster.
 * 3. Removes demoted regular whales (preserving custom tagged wallets: TREASURY, CEX_MM, LP_POOL, CHILD_OF_*).
 */
export async function upsertTopWhalesRoster(
  db: D1Database,
  roster: Array<{
    ata_address: string;
    owner_address: string;
    rank: number;
    raw_balance: string; // BigInt as string
    ui_balance: number;
  }>
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const statements: D1PreparedStatement[] = [
    // 1. Reset all old ranks before updating
    db.prepare(`UPDATE whales SET rank = NULL WHERE rank IS NOT NULL`),
  ];

  for (const w of roster) {
    statements.push(
      db
        .prepare(
          `INSERT INTO whales (ata_address, owner_address, rank, tag, raw_balance, ui_balance, last_signature, updated_at)
         VALUES (?, ?, ?, 'WHALE', ?, ?, NULL, ?)
         ON CONFLICT(ata_address) DO UPDATE SET
           owner_address = excluded.owner_address,
           rank = excluded.rank,
           raw_balance = excluded.raw_balance,
           ui_balance = excluded.ui_balance,
           updated_at = excluded.updated_at`
        )
        .bind(w.ata_address, w.owner_address, w.rank, w.raw_balance, w.ui_balance, now)
    );
  }

  // 2. Remove demoted regular whales outside the top list (preserving tagged addresses)
  statements.push(db.prepare(`DELETE FROM whales WHERE rank IS NULL AND tag = 'WHALE'`));

  await executeBatchChunked(db, statements);
}

/**
 * Updates a specific wallet tag (e.g. TREASURY, LP_POOL, CEX_MM, BINANCE_CLUSTER)
 */
export async function setWalletTag(
  db: D1Database,
  target: { owner_address?: string; ata_address?: string; rank?: number },
  tag: string
): Promise<number> {
  let query = "UPDATE whales SET tag = ? WHERE ";
  let param: any;

  if (target.owner_address) {
    query += "owner_address = ?";
    param = target.owner_address;
  } else if (target.ata_address) {
    query += "ata_address = ?";
    param = target.ata_address;
  } else if (target.rank) {
    query += "rank = ?";
    param = target.rank;
  } else {
    return 0;
  }

  const res = await db.prepare(query).bind(tag, param).run();
  return res.meta.changes || 0;
}
