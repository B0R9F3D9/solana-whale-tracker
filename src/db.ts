// Cloudflare D1 Database Helper (Strictly Batching Operations & Zero-Redundant-Write In-Memory Diffing)

import type { WhaleRow, WhaleEvent, ChildWalletCandidate } from "./types";

export interface RosterItem {
  ata_address: string;
  owner_address: string;
  rank: number | null;
  tag: string;
  raw_balance: string; // BigInt as string
  ui_balance: number;
}

/**
 * Sorts whale rows in JS memory:
 * 1. Ranked whales (rank !== null) ascending by rank
 * 2. Unranked whales (rank === null) descending by ui_balance
 */
function sortWhaleRows(rows: WhaleRow[]): WhaleRow[] {
  return rows.sort((a, b) => {
    if (a.rank !== null && b.rank !== null) {
      return a.rank - b.rank;
    }
    if (a.rank !== null && b.rank === null) {
      return -1;
    }
    if (a.rank === null && b.rank !== null) {
      return 1;
    }
    return b.ui_balance - a.ui_balance;
  });
}

/**
 * Loads all tracked whales from D1
 */
export async function loadTrackedWhales(db: D1Database): Promise<WhaleRow[]> {
  const result = await db
    .prepare(
      `SELECT ata_address, owner_address, rank, tag, raw_balance, ui_balance, last_signature, updated_at
       FROM whales`
    )
    .all<WhaleRow>();

  return sortWhaleRows(result.results || []);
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
 * Inserts detected whale events into D1 whale_events.
 * Note: Only genuine events meeting volume criteria should ever be passed here.
 */
export async function recordWhaleEventsBatch(db: D1Database, events: WhaleEvent[]): Promise<void> {
  if (events.length === 0) return;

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
           tag = CASE
             WHEN whales.tag = 'LP_POOL' THEN 'LP_POOL'
             ELSE excluded.tag
           END,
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

export interface UpsertRosterResult {
  inserted: number;
  updated: number;
  deleted: number;
  updatedWhales: WhaleRow[];
}

/**
 * Optimized In-Memory Diffing Roster Sync:
 * Calculates exact diff between memory and database.
 * If rank & tag have not changed, ZERO writes are performed to Cloudflare D1!
 * Also prunes dust/rogue CHILD_OF_ wallets: keeps max 25 significant child wallets holding >= minChildRawBalance.
 * Returns updatedWhales array to completely eliminate secondary SELECT from D1.
 */
export async function upsertTopWhalesRoster(
  db: D1Database,
  roster: RosterItem[],
  existingWhales: WhaleRow[],
  detectedPoolAddresses: Set<string>,
  minChildRawBalance: bigint = 0n
): Promise<UpsertRosterResult> {
  const now = Math.floor(Date.now() / 1000);
  const statements: D1PreparedStatement[] = [];

  const existingMap = new Map<string, WhaleRow>();
  for (const w of existingWhales) {
    existingMap.set(w.ata_address, w);
  }

  const newRosterAtas = new Set(roster.map((r) => r.ata_address));

  let inserted = 0;
  let updated = 0;
  let deleted = 0;

  const updatedWhales: WhaleRow[] = [];

  // 1. Loop through new roster: Insert new or Update changed ranks/tags ONLY
  for (const w of roster) {
    const existing = existingMap.get(w.ata_address);
    if (!existing) {
      inserted++;
      statements.push(
        db
          .prepare(
            `INSERT INTO whales (ata_address, owner_address, rank, tag, raw_balance, ui_balance, last_signature, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`
          )
          .bind(w.ata_address, w.owner_address, w.rank, w.tag, w.raw_balance, w.ui_balance, now)
      );
      updatedWhales.push({
        ata_address: w.ata_address,
        owner_address: w.owner_address,
        rank: w.rank,
        tag: w.tag,
        raw_balance: w.raw_balance,
        ui_balance: w.ui_balance,
        last_signature: null,
        updated_at: now,
      });
    } else {
      // Preserve custom tags
      const effectiveTag =
        existing.tag === "TREASURY" ||
        existing.tag === "CEX_MM" ||
        existing.tag === "BINANCE_CLUSTER"
          ? existing.tag
          : w.tag;

      const isChanged = existing.rank !== w.rank || existing.tag !== effectiveTag;

      // ONLY generate UPDATE if rank or tag actually changed!
      if (isChanged) {
        updated++;
        statements.push(
          db
            .prepare(`UPDATE whales SET rank = ?, tag = ?, updated_at = ? WHERE ata_address = ?`)
            .bind(w.rank, effectiveTag, now, w.ata_address)
        );
      }

      updatedWhales.push({
        ata_address: w.ata_address,
        owner_address: w.owner_address,
        rank: w.rank,
        tag: effectiveTag,
        raw_balance: existing.raw_balance,
        ui_balance: existing.ui_balance,
        last_signature: existing.last_signature,
        updated_at: isChanged ? now : existing.updated_at,
      });
    }
  }

  // 2. Prune and cap child wallets (max 25 significant children holding >= minChildRawBalance)
  const existingChildren = existingWhales.filter((w) => w.tag.startsWith("CHILD_OF_"));
  existingChildren.sort((a, b) => {
    const ba = BigInt(a.raw_balance);
    const bb = BigInt(b.raw_balance);
    return bb > ba ? 1 : bb < ba ? -1 : 0;
  });

  const allowedChildAtas = new Set<string>();
  for (let i = 0; i < Math.min(existingChildren.length, 25); i++) {
    const child = existingChildren[i]!;
    if (BigInt(child.raw_balance) >= minChildRawBalance && BigInt(child.raw_balance) > 0n) {
      allowedChildAtas.add(child.ata_address);
    }
  }

  // 3. Loop through existing whales: Handle demotions, pool cleanup, and child pruning
  for (const existing of existingWhales) {
    if (newRosterAtas.has(existing.ata_address)) {
      continue;
    }

    const isPool =
      detectedPoolAddresses.has(existing.owner_address) ||
      detectedPoolAddresses.has(existing.ata_address) ||
      existing.tag === "LP_POOL";

    if (isPool) {
      deleted++;
      statements.push(
        db.prepare(`DELETE FROM whales WHERE ata_address = ?`).bind(existing.ata_address)
      );
    } else if (existing.tag.startsWith("CHILD_OF_")) {
      // Delete if not in allowed top 25 children or under min balance, unless it entered the top 100 roster
      if (!allowedChildAtas.has(existing.ata_address)) {
        deleted++;
        statements.push(
          db.prepare(`DELETE FROM whales WHERE ata_address = ?`).bind(existing.ata_address)
        );
      } else {
        updatedWhales.push(existing);
      }
    } else if (existing.tag === "WHALE") {
      deleted++;
      statements.push(
        db.prepare(`DELETE FROM whales WHERE ata_address = ?`).bind(existing.ata_address)
      );
    } else {
      // Custom tagged wallet (e.g. TREASURY or CEX_MM dropped out of top 100)
      if (existing.rank !== null) {
        updated++;
        statements.push(
          db
            .prepare(`UPDATE whales SET rank = NULL, updated_at = ? WHERE ata_address = ?`)
            .bind(now, existing.ata_address)
        );
        updatedWhales.push({
          ...existing,
          rank: null,
          updated_at: now,
        });
      } else {
        updatedWhales.push(existing);
      }
    }
  }

  if (statements.length > 0) {
    await executeBatchChunked(db, statements);
  }

  sortWhaleRows(updatedWhales);

  return { inserted, updated, deleted, updatedWhales };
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

/**
 * One-off or on-demand cleanup of known pool addresses and rogue child wallets
 */
export async function cleanupPoolArtifacts(
  db: D1Database,
  poolAddresses: string[]
): Promise<number> {
  const statements: D1PreparedStatement[] = [];

  // 1. Delete child wallets created for pools or whose owner is a pool
  statements.push(
    db.prepare(`
      DELETE FROM whales 
      WHERE tag LIKE 'CHILD_OF_RANK_%'
        AND (
          owner_address IN (SELECT owner_address FROM whales WHERE tag = 'LP_POOL')
          OR tag IN (SELECT 'CHILD_OF_RANK_' || rank FROM whales WHERE tag = 'LP_POOL' AND rank IS NOT NULL)
        )
    `)
  );

  // 2. Delete all LP_POOL rows ONCE outside the loop
  statements.push(db.prepare(`DELETE FROM whales WHERE tag = 'LP_POOL'`));

  // 3. Delete matching poolAddresses
  for (const pool of poolAddresses) {
    statements.push(
      db.prepare(`DELETE FROM whales WHERE owner_address = ? OR ata_address = ?`).bind(pool, pool)
    );
  }

  await executeBatchChunked(db, statements);
  return statements.length;
}

/**
 * Prunes events older than N days to prevent table bloat and stay within free tier storage
 */
export async function pruneOldEvents(db: D1Database, days = 7): Promise<number> {
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  const res = await db.prepare(`DELETE FROM whale_events WHERE block_time < ?`).bind(cutoff).run();
  return res.meta.changes || 0;
}
