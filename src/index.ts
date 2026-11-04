// Cloudflare Worker: Solana Whale Tracker (D1 + Helius + Telegram)
// Optimized: JSON-RPC Batching, Zero-Allocation Base64 bitwise reader, Zero-Redundant-Write In-Memory Diffing, In-Memory Whale Caching

import type { Env, WhaleRow, WhaleEvent, ChildWalletCandidate } from "./types";
import { HeliusClient } from "./helius";
import { extractTokenAmount, extractSlicedAmountFast, decodeOwnerFromBase64Slice } from "./spl";
import { classifyWhaleTransaction, isKnownDexOrPool } from "./classifier";
import { getTokenPriceUsd, getSolPriceUsd, getKnownPoolAddresses } from "./price";
import {
  formatTelegramAlert,
  sendTelegramAlert,
  sendTelegramAlertsQueue,
  formatChannelRulesMessage,
  pinTelegramMessage,
} from "./telegram";
import {
  loadTrackedWhales,
  updateWhaleBalancesBatch,
  recordWhaleEventsBatch,
  registerChildWalletsBatch,
  upsertTopWhalesRoster,
  setWalletTag,
  cleanupPoolArtifacts,
  pruneOldEvents,
  type RosterItem,
} from "./db";

const DEFAULT_MINT = "FjPKUGnF5zBpdEv18gT8FJCtxh3MKrFkoeYekgYr1win";
const DEFAULT_SYMBOL = "1WIN";
const DEFAULT_DECIMALS = 9;
const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";

// Edge & In-Memory Worker Caches (Two-Tier Cache: L1 Isolate Memory + L2 Cloudflare Cache API)
const WHALES_EDGE_CACHE_URL = "https://internal.whale-tracker.local/cache/whales-v1";
const EVENTS_EDGE_CACHE_URL = "https://internal.whale-tracker.local/cache/events-v1";

let cachedWhales: WhaleRow[] | null = null;
let lastWhalesCacheTime = 0;
const WHALES_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

let cachedRecentEvents: any[] = [];
let lastEventsCacheTime = 0;

/**
 * Saves tracked whales to both L1 memory cache and L2 Cloudflare Edge Cache.
 */
async function setTrackedWhalesCache(whales: WhaleRow[]): Promise<void> {
  cachedWhales = whales;
  lastWhalesCacheTime = Date.now();
  try {
    if (typeof caches !== "undefined" && caches.default) {
      const res = new Response(JSON.stringify(whales), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=1800", // 30 minutes
        },
      });
      await caches.default.put(WHALES_EDGE_CACHE_URL, res);
    }
  } catch (err) {
    console.warn("[Cache] Failed to write whales to Edge Cache:", err);
  }
}

/**
 * Invalidates L1 and L2 whales cache
 */
async function invalidateWhalesCache(): Promise<void> {
  cachedWhales = null;
  lastWhalesCacheTime = 0;
  try {
    if (typeof caches !== "undefined" && caches.default) {
      await caches.default.delete(WHALES_EDGE_CACHE_URL);
    }
  } catch (err) {
    console.warn("[Cache] Failed to delete whales from Edge Cache:", err);
  }
}

/**
 * Invalidates L1 and L2 events cache
 */
async function invalidateEventsCache(): Promise<void> {
  cachedRecentEvents = [];
  lastEventsCacheTime = 0;
  try {
    if (typeof caches !== "undefined" && caches.default) {
      await caches.default.delete(EVENTS_EDGE_CACHE_URL);
    }
  } catch (err) {
    console.warn("[Cache] Failed to delete events from Edge Cache:", err);
  }
}

/**
 * Returns tracked whales from L1 memory or L2 Edge Cache (caches.default).
 * Falls back to D1 database only when both cache tiers are cold or forceRefresh is true.
 * Note: Does not filter LP_POOL rows so syncHoldersRoster can detect and purge them.
 */
async function getTrackedWhalesCached(db: D1Database, forceRefresh = false): Promise<WhaleRow[]> {
  const now = Date.now();

  // 1. L1 Memory Cache Check
  if (!forceRefresh && cachedWhales !== null && now - lastWhalesCacheTime < WHALES_CACHE_TTL_MS) {
    return cachedWhales;
  }

  // 2. L2 Cloudflare Edge Cache Check (survives V8 isolate restarts across crons)
  if (!forceRefresh) {
    try {
      if (typeof caches !== "undefined" && caches.default) {
        const match = await caches.default.match(WHALES_EDGE_CACHE_URL);
        if (match) {
          const loaded = (await match.json()) as WhaleRow[];
          if (Array.isArray(loaded)) {
            cachedWhales = loaded;
            lastWhalesCacheTime = now;
            return cachedWhales;
          }
        }
      }
    } catch (err) {
      console.warn("[Cache] Failed to read whales from Edge Cache:", err);
    }
  }

  // 3. D1 Database Fallback
  const loaded = await loadTrackedWhales(db);
  await setTrackedWhalesCache(loaded);
  return loaded;
}

/**
 * Retrieves recent whale events using L1 memory and L2 Edge Cache
 */
async function getRecentEventsCached(db: D1Database): Promise<any[]> {
  const now = Date.now();
  if (cachedRecentEvents.length > 0 && now - lastEventsCacheTime < 60_000) {
    return cachedRecentEvents;
  }

  try {
    if (typeof caches !== "undefined" && caches.default) {
      const match = await caches.default.match(EVENTS_EDGE_CACHE_URL);
      if (match) {
        const data = (await match.json()) as any[];
        if (Array.isArray(data)) {
          cachedRecentEvents = data;
          lastEventsCacheTime = now;
          return cachedRecentEvents;
        }
      }
    }
  } catch (err) {
    console.warn("[Cache] Failed to read events from Edge Cache:", err);
  }

  const res = await db
    .prepare(`SELECT * FROM whale_events ORDER BY block_time DESC LIMIT 10`)
    .all();
  cachedRecentEvents = res.results || [];
  lastEventsCacheTime = now;

  try {
    if (typeof caches !== "undefined" && caches.default) {
      const response = new Response(JSON.stringify(cachedRecentEvents), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=60",
        },
      });
      await caches.default.put(EVENTS_EDGE_CACHE_URL, response);
    }
  } catch (err) {
    console.warn("[Cache] Failed to write events to Edge Cache:", err);
  }

  return cachedRecentEvents;
}

/**
 * Phase C: Ultra-fast Top Roster Sync using getProgramAccounts (dataSlice: 40 bytes)
 * Optimized: Zero-allocation Base64 balance reader (2-3ms CPU time).
 * Automatically filters Smart Contract PDAs & Liquidity Pools.
 * Performs In-Memory Diffing against D1: Zero writes if ranks/tags did not change!
 */
async function syncHoldersRoster(env: Env): Promise<{
  totalSynced: number;
  poolsDetected: number;
  inserted: number;
  updated: number;
  deleted: number;
}> {
  const mint = env.TOKEN_MINT || DEFAULT_MINT;
  const decimals = parseInt(env.TOKEN_DECIMALS || `${DEFAULT_DECIMALS}`, 10) || DEFAULT_DECIMALS;
  const helius = new HeliusClient(env.HELIUS_API_KEY);

  console.log(`[Roster Sync] Fetching token accounts for mint ${mint}...`);
  const accounts = await helius.getProgramAccountsSlice(mint);

  const rawList: Array<{ pubkey: string; b64: string; raw_balance: bigint }> = [];

  // Zero-allocation balance extraction directly from Base64 string for 50k+ accounts (saves 90% CPU!)
  for (const item of accounts) {
    const raw_balance = extractSlicedAmountFast(item.account.data[0]);
    if (raw_balance > 0n) {
      rawList.push({
        pubkey: item.pubkey,
        b64: item.account.data[0],
        raw_balance,
      });
    }
  }

  // Sort descending by raw_balance (BigInt)
  rawList.sort((a, b) =>
    b.raw_balance > a.raw_balance ? 1 : b.raw_balance < a.raw_balance ? -1 : 0
  );

  const topCount = parseInt(env.TRACKED_TOP_COUNT || "100", 10) || 100;

  // Take candidate accounts (up to 2x topCount to ensure we fill topCount real whales after filtering pools)
  const candidateAccounts = rawList.slice(0, Math.min(rawList.length, topCount * 2));

  // Decode Base58 ONLY for the top candidates after sorting
  const decodedCandidates = candidateAccounts.map((w) => ({
    ata_address: w.pubkey,
    owner_address: decodeOwnerFromBase64Slice(w.b64),
    raw_balance: w.raw_balance.toString(),
    ui_balance: Number(w.raw_balance) / Math.pow(10, decimals),
  }));

  // Fetch known DEX pool addresses from DexScreener
  const dexPoolAddresses = await getKnownPoolAddresses(mint);

  // Check on-chain program owners via getMultipleAccounts in chunks of 100
  const uniqueOwners = Array.from(new Set(decodedCandidates.map((c) => c.owner_address)));
  const ownerProgramMap = new Map<string, string>();

  for (let i = 0; i < uniqueOwners.length; i += 100) {
    const chunk = uniqueOwners.slice(i, i + 100);
    const accs = await helius.getMultipleAccounts(chunk);
    chunk.forEach((owner, idx) => {
      const acc = accs[idx];
      if (acc?.owner) {
        ownerProgramMap.set(owner, acc.owner);
      }
    });
  }

  const rosterItems: RosterItem[] = [];
  const detectedPoolSet = new Set<string>(dexPoolAddresses);
  let currentRank = 1;
  let poolsDetected = 0;

  for (const item of decodedCandidates) {
    const programOwner = ownerProgramMap.get(item.owner_address);
    // Any owner not belonging to the System Program is a smart contract / PDA (pool, vault, router)
    const isPool =
      isKnownDexOrPool(item.owner_address, dexPoolAddresses) ||
      isKnownDexOrPool(item.ata_address, dexPoolAddresses) ||
      (programOwner !== undefined && programOwner !== SYSTEM_PROGRAM_ID);

    if (isPool) {
      poolsDetected++;
      detectedPoolSet.add(item.owner_address);
      detectedPoolSet.add(item.ata_address);
      // DO NOT push LP_POOL to rosterItems to avoid writing pools to DB!
    } else if (currentRank <= topCount) {
      rosterItems.push({
        ...item,
        rank: currentRank++,
        tag: "WHALE",
      });
    }
  }

  // Calculate minimum viable child balance (threshold for tracking child wallets)
  const tokenPriceUsd = await getTokenPriceUsd(mint);
  const whale100 = rosterItems[rosterItems.length - 1];
  const whale100Raw = whale100 ? BigInt(whale100.raw_balance) : 0n;
  const minChildFromRank = whale100Raw / 4n; // 25% of #100 whale
  const minAlertUsd = parseFloat(env.MIN_ALERT_USD_VALUE || "1000") || 1000;
  const minChildUsd = minAlertUsd * 0.5; // e.g. $500
  const minChildFromUsd =
    tokenPriceUsd > 0
      ? BigInt(Math.floor((minChildUsd / tokenPriceUsd) * Math.pow(10, decimals)))
      : 0n;
  const minChildRawBalance =
    minChildFromUsd > 0n && minChildFromRank > 0n
      ? minChildFromUsd < minChildFromRank
        ? minChildFromUsd
        : minChildFromRank
      : minChildFromUsd || minChildFromRank || 0n;

  // Load existing whales for in-memory diffing (Zero-write if unchanged!)
  const existingWhales = await getTrackedWhalesCached(env.DB, false);
  const diffResult = await upsertTopWhalesRoster(
    env.DB,
    rosterItems,
    existingWhales,
    detectedPoolSet,
    minChildRawBalance
  );

  // Update in-memory and Edge Cache directly without redundant D1 SELECT
  await setTrackedWhalesCache(diffResult.updatedWhales);

  // Automatic daily pruning: clean up events older than 7 days (runs once per day around 00:xx UTC)
  const now = new Date();
  if (now.getUTCHours() === 0 && now.getUTCMinutes() < 30) {
    await pruneOldEvents(env.DB, 7);
  }

  console.log(
    `[Roster Sync] Synced ${rosterItems.length} whales (${poolsDetected} pools filtered). DB writes: +${diffResult.inserted} ins, ~${diffResult.updated} upd, -${diffResult.deleted} del.`
  );
  return { totalSynced: rosterItems.length, poolsDetected, ...diffResult };
}

/**
 * Core Pipeline: Phase A (Balance Diffing) + Phase B (Deep Tx Parsing for changed whales)
 * Optimized: JSON-RPC Batching, D1 committed BEFORE Telegram, Telegram Digest Queue, In-Memory Cache
 */
async function runWhaleCheckPipeline(env: Env): Promise<{
  activeWhalesCount: number;
  eventsCount: number;
  newChildrenCount: number;
}> {
  const mint = env.TOKEN_MINT || DEFAULT_MINT;
  const symbol = env.TOKEN_SYMBOL || DEFAULT_SYMBOL;
  const decimals = parseInt(env.TOKEN_DECIMALS || `${DEFAULT_DECIMALS}`, 10) || DEFAULT_DECIMALS;
  const helius = new HeliusClient(env.HELIUS_API_KEY);

  const minUsd = parseFloat(env.MIN_ALERT_USD_VALUE || "1000") || 1000;
  const minTokens = parseFloat(env.MIN_ALERT_TOKEN_AMOUNT || "0") || 0;

  // 1. Fetch token and SOL prices and pool addresses ONCE per run (Cached in-memory, NO N+1)
  const tokenPriceUsd = await getTokenPriceUsd(mint);
  const solPriceUsd = await getSolPriceUsd(mint);
  const knownPoolAddresses = await getKnownPoolAddresses(mint);

  // 2. Load tracked whales from cache (Zero D1 SELECT calls!)
  let rawWhales = await getTrackedWhalesCached(env.DB);
  if (rawWhales.length === 0) {
    console.log("[Pipeline] In-memory whales cache is empty. Running sync...");
    await syncHoldersRoster(env);
    rawWhales = await getTrackedWhalesCached(env.DB);
  }

  // Filter LP_POOL only for active pipeline checks
  const whales = rawWhales.filter((w) => w.tag !== "LP_POOL");

  if (whales.length === 0) {
    return { activeWhalesCount: 0, eventsCount: 0, newChildrenCount: 0 };
  }

  // 3. Phase A: Fast Balance Diffing (getMultipleAccounts in batches of 100)
  const chunkSize = 100;
  const changedWhales: Array<{
    whale: WhaleRow;
    newRawBalance: bigint;
    newUiBalance: number;
  }> = [];

  for (let i = 0; i < whales.length; i += chunkSize) {
    const chunk = whales.slice(i, i + chunkSize);
    const pubkeys = chunk.map((w) => w.ata_address);

    const accounts = await helius.getMultipleAccounts(pubkeys);

    chunk.forEach((whale, idx) => {
      const acc = accounts[idx];
      let currentRawBalance = 0n;

      if (acc && acc.data && acc.data[0]) {
        currentRawBalance = extractTokenAmount(acc.data[0]);
      } else {
        // Account closed / null -> balance is 0n (100% transfer or dump)
        currentRawBalance = 0n;
      }

      const prevRawBalance = BigInt(whale.raw_balance);

      if (currentRawBalance !== prevRawBalance) {
        const rawDelta =
          currentRawBalance > prevRawBalance
            ? currentRawBalance - prevRawBalance
            : prevRawBalance - currentRawBalance;
        const uiDelta = Number(rawDelta) / Math.pow(10, decimals);
        const estimatedDeltaUsd = tokenPriceUsd > 0 ? uiDelta * tokenPriceUsd : Infinity;

        // Ignore micro balance changes under $10 USD (unless account was completely emptied to 0n)
        const isSignificantChange =
          currentRawBalance === 0n ||
          estimatedDeltaUsd >= Math.min(10, minUsd * 0.05) ||
          (minTokens > 0 && uiDelta >= minTokens * 0.05);

        if (isSignificantChange) {
          changedWhales.push({
            whale,
            newRawBalance: currentRawBalance,
            newUiBalance: Number(currentRawBalance) / Math.pow(10, decimals),
          });
        }
      }
    });
  }

  if (changedWhales.length === 0) {
    return { activeWhalesCount: 0, eventsCount: 0, newChildrenCount: 0 };
  }

  console.log(`[Pipeline] Detected ${changedWhales.length} active wallets with balance changes.`);

  // 4. Phase B: Deep Tx Parsing
  const sigRequests = changedWhales.map((c) => ({
    ataAddress: c.whale.ata_address,
    untilSignature: c.whale.last_signature,
  }));
  const whaleSigsMap = await helius.getSignaturesForAddressesBatch(sigRequests);

  const allUniqueSignatures = new Set<string>();
  for (const sigs of whaleSigsMap.values()) {
    for (const s of sigs) {
      allUniqueSignatures.add(s);
    }
  }

  // Batch decode all unique signatures across active whales (1 call to Enhanced API for <= 100 sigs)
  const parsedTxs = await helius.parseTransactionsBatch(Array.from(allUniqueSignatures));

  const allKnownOwners = new Set(whales.map((w) => w.owner_address));
  const detectedEvents: WhaleEvent[] = [];
  const newChildren: ChildWalletCandidate[] = [];
  const whaleUpdates: Array<{
    ata_address: string;
    raw_balance: string;
    ui_balance: number;
    last_signature: string | null;
  }> = [];
  const alertsToSend: string[] = [];

  // Classify transactions per whale
  for (const item of changedWhales) {
    const { whale, newRawBalance, newUiBalance } = item;

    const sigs = whaleSigsMap.get(whale.ata_address) || [];
    const latestSig: string | null = sigs[0] || null;

    // Process signatures in chronological order (oldest to newest)
    const reversedSigs = [...sigs].reverse();

    for (const sig of reversedSigs) {
      const tx = parsedTxs.get(sig);
      if (!tx) continue;

      const classification = classifyWhaleTransaction(
        tx,
        whale,
        mint,
        allKnownOwners,
        tokenPriceUsd,
        decimals,
        solPriceUsd,
        knownPoolAddresses,
        minUsd,
        minTokens
      );
      if (classification) {
        // Filter volume strictly.
        // CRITICAL OPTIMIZATION: Only record events and spawn children if volume meets threshold!
        const tokenAmount = Math.abs(classification.event.token_delta);
        const tradeUsd = classification.actualUsdValue;

        const meetsVolume =
          tradeUsd >= minUsd ||
          (minTokens > 0 && tokenAmount >= minTokens) ||
          classification.isHighPriorityCex;

        if (meetsVolume) {
          detectedEvents.push(classification.event);

          let addedChildCandidate: ChildWalletCandidate | null = null;
          if (classification.childCandidate) {
            const candidate = classification.childCandidate;
            const currentWhales = cachedWhales || whales;
            const allChildBalances: bigint[] = [];

            for (const w of currentWhales) {
              if (
                w.tag.startsWith("CHILD_OF_") &&
                !newChildren.some((c) => c.destAta === w.ata_address)
              ) {
                allChildBalances.push(BigInt(w.raw_balance));
              }
            }
            for (const c of newChildren) {
              allChildBalances.push(BigInt(c.initialRawBalance));
            }

            // Sort child wallet balances descending
            allChildBalances.sort((a, b) => (b > a ? 1 : b < a ? -1 : 0));

            const candidateRaw = BigInt(candidate.initialRawBalance);
            const cutoffBalance = allChildBalances[24]; // 25th largest balance

            if (
              allChildBalances.length < 25 ||
              (cutoffBalance !== undefined && candidateRaw > cutoffBalance)
            ) {
              newChildren.push(candidate);
              allKnownOwners.add(candidate.destOwner);
              addedChildCandidate = candidate;
            }
          }

          // Internal transfer deduplication: If Whale A transfers to Whale B (both tracked),
          // avoid sending duplicate TRANSFER_IN alert
          const isInternalTransferIn =
            classification.event.event_type === "TRANSFER_IN" &&
            classification.event.counterparty &&
            allKnownOwners.has(classification.event.counterparty);

          if (!isInternalTransferIn) {
            const alertHtml = formatTelegramAlert(
              classification.event,
              symbol,
              classification.isHighPriorityCex,
              addedChildCandidate
            );
            alertsToSend.push(alertHtml);
          }
        }
      }
    }

    whaleUpdates.push({
      ata_address: whale.ata_address,
      raw_balance: newRawBalance.toString(),
      ui_balance: newUiBalance,
      last_signature: latestSig || whale.last_signature,
    });
  }

  // 5. Commit state changes to D1 atomically BEFORE Telegram
  if (whaleUpdates.length > 0) {
    await updateWhaleBalancesBatch(env.DB, whaleUpdates);
  }

  if (detectedEvents.length > 0) {
    await recordWhaleEventsBatch(env.DB, detectedEvents);
    await invalidateEventsCache();
  }

  if (newChildren.length > 0) {
    await registerChildWalletsBatch(env.DB, newChildren);
    console.log(`[Anti-Sybil] Auto-registered ${newChildren.length} child recipient wallets.`);
  }

  // 6. Update in-memory cachedWhales directly (ZERO D1 reads on next minute!)
  if (cachedWhales !== null) {
    const updateMap = new Map(whaleUpdates.map((u) => [u.ata_address, u]));
    for (const cw of cachedWhales) {
      const u = updateMap.get(cw.ata_address);
      if (u) {
        cw.raw_balance = u.raw_balance;
        cw.ui_balance = u.ui_balance;
        if (u.last_signature) cw.last_signature = u.last_signature;
        cw.updated_at = Math.floor(Date.now() / 1000);
      }
    }
    for (const child of newChildren) {
      if (!cachedWhales.some((w) => w.ata_address === child.destAta)) {
        cachedWhales.push({
          ata_address: child.destAta,
          owner_address: child.destOwner,
          rank: null,
          tag: child.tag,
          raw_balance: child.initialRawBalance,
          ui_balance: child.initialUiBalance,
          last_signature: child.lastSignature,
          updated_at: Math.floor(Date.now() / 1000),
        });
      }
    }
    await setTrackedWhalesCache(cachedWhales);
  }

  // 7. Send Telegram alerts via rate-limiting queue / digest
  if (alertsToSend.length > 0) {
    await sendTelegramAlertsQueue(
      env.TELEGRAM_BOT_TOKEN,
      env.TELEGRAM_CHAT_ID,
      alertsToSend,
      symbol
    );
  }

  return {
    activeWhalesCount: changedWhales.length,
    eventsCount: detectedEvents.length,
    newChildrenCount: newChildren.length,
  };
}

export default {
  /**
   * Cron Trigger: Wakes up every 1 minute ('* * * * *')
   * Fixes race condition: ALWAYS runs balance diff FIRST, then roster sync.
   */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const minutes = new Date().getMinutes();

    ctx.waitUntil(
      (async () => {
        try {
          // 1. ALWAYS run balance diffing first so on-chain movements are never missed
          await runWhaleCheckPipeline(env);

          // 2. Only after balance checking completes, sync top roster once every 30 minutes
          if (minutes % 30 === 0) {
            await syncHoldersRoster(env);
          }
        } catch (err) {
          console.error("[Cron] Pipeline error:", err);
        }
      })()
    );
  },

  /**
   * HTTP API: Monitoring Dashboard & Administration
   */
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    const authHeader = request.headers.get("Authorization");
    const isAuthorized =
      !env.ADMIN_SECRET ||
      authHeader === `Bearer ${env.ADMIN_SECRET}` ||
      url.searchParams.get("key") === env.ADMIN_SECRET;

    // 1. Health & Statistics Dashboard (Public, in-memory + Edge Cache)
    if (path === "/" || path === "/status") {
      const whales = await getTrackedWhalesCached(env.DB);
      const recentEvents = await getRecentEventsCached(env.DB);

      const mint = env.TOKEN_MINT || DEFAULT_MINT;
      const currentPriceUsd = await getTokenPriceUsd(mint);
      const solPriceUsd = await getSolPriceUsd(mint);
      const knownPools = await getKnownPoolAddresses(mint);

      const stats = {
        status: "online",
        tokenMint: mint,
        tokenSymbol: env.TOKEN_SYMBOL || DEFAULT_SYMBOL,
        currentPriceUsd,
        solPriceUsd,
        knownPoolsCount: knownPools.size,
        totalTrackedWallets: whales.length,
        specialTags: {
          rankedWhales: whales.filter((w) => w.rank !== null).length,
          treasury: whales.filter((w) => w.tag === "TREASURY").length,
          cexMm: whales.filter((w) => w.tag === "CEX_MM").length,
          binanceCluster: whales.filter((w) => w.tag === "BINANCE_CLUSTER").length,
          children: whales.filter((w) => w.tag.startsWith("CHILD_OF_")).length,
        },
        recentEvents,
      };

      return new Response(JSON.stringify(stats, null, 2), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=30",
        },
      });
    }

    // 2. Manually trigger Top Roster Sync & Pool Detection (Protected)
    if (path === "/sync-holders" && (request.method === "POST" || request.method === "GET")) {
      if (!isAuthorized) {
        return new Response("Unauthorized", { status: 401 });
      }
      const res = await syncHoldersRoster(env);
      return new Response(JSON.stringify({ success: true, ...res }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // 3. One-Time Live DB Migration & Roster Purge (Protected)
    if (path === "/migrate-db" && (request.method === "POST" || request.method === "GET")) {
      if (!isAuthorized) {
        return new Response("Unauthorized", { status: 401 });
      }

      // Drop redundant index if still present
      try {
        await env.DB.prepare(`DROP INDEX IF EXISTS idx_whales_rank`).run();
      } catch (err: any) {
        console.warn("[Migrate] Index drop:", err?.message);
      }

      // Purge all LP_POOL entries
      try {
        await env.DB.prepare(`DELETE FROM whales WHERE tag = 'LP_POOL'`).run();
      } catch (err: any) {
        console.warn("[Migrate] Pool purge:", err?.message);
      }

      // Force refresh cache and run roster sync with dust/child pruning
      await invalidateWhalesCache();
      const syncRes = await syncHoldersRoster(env);

      return new Response(
        JSON.stringify({
          success: true,
          message:
            "Migration completed successfully. Old indexes dropped and dust child wallets purged.",
          ...syncRes,
        }),
        {
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    // 4. Clean up Pools & Rogue Child Wallets (Protected)
    if (path === "/cleanup-pools" && (request.method === "POST" || request.method === "GET")) {
      if (!isAuthorized) {
        return new Response("Unauthorized", { status: 401 });
      }
      const mint = env.TOKEN_MINT || DEFAULT_MINT;
      const dexPoolAddresses = await getKnownPoolAddresses(mint);
      await cleanupPoolArtifacts(env.DB, Array.from(dexPoolAddresses));
      await invalidateWhalesCache();
      const syncRes = await syncHoldersRoster(env);
      return new Response(
        JSON.stringify({
          success: true,
          cleanedPools: dexPoolAddresses.size,
          ...syncRes,
        }),
        {
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    // 5. Manually trigger Whale Balance Check (Protected)
    if (path === "/check-now" && (request.method === "POST" || request.method === "GET")) {
      if (!isAuthorized) {
        return new Response("Unauthorized", { status: 401 });
      }
      const res = await runWhaleCheckPipeline(env);
      return new Response(JSON.stringify({ success: true, ...res }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // 6. Tag a specific wallet (Protected)
    if (path === "/tag-wallet" && request.method === "POST") {
      if (!isAuthorized) {
        return new Response("Unauthorized", { status: 401 });
      }

      try {
        const body: any = await request.json();
        const { owner_address, ata_address, rank, tag } = body;
        if (!tag || (!owner_address && !ata_address && !rank)) {
          return new Response(
            JSON.stringify({
              error: "Missing tag or target identifier (owner_address, ata_address, rank)",
            }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }

        const changes = await setWalletTag(env.DB, { owner_address, ata_address, rank }, tag);
        await invalidateWhalesCache(); // invalidate L1 and L2 cache
        return new Response(JSON.stringify({ success: true, rowsUpdated: changes }), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err: any) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    // 7. Test Telegram Alert (Protected if secret configured)
    if (path === "/test-alert" && (request.method === "POST" || request.method === "GET")) {
      if (!isAuthorized) {
        return new Response("Unauthorized", { status: 401 });
      }

      const testEvent: WhaleEvent = {
        signature: "5K2XyTestSignatureSolanaWhaleWorkerValidation111111111111",
        block_time: Math.floor(Date.now() / 1000),
        owner_address: "3rcvMtbwCXm1SPjWcan5gvhc6YaMuWbNYGskxpZTyY6t",
        rank: 1,
        tag: "TREASURY",
        event_type: "DEX_BUY",
        token_delta: 500000,
        usd_or_sol_value: "$34,435.00 (~142.5 SOL)",
        counterparty: "EUDyzS75TDsPqV9uTjwSFRqzeRMCFHWbDR1eSPCtnrzv",
      };

      const testBanner =
        "🧪 ⚠️ <b>ТЕСТОВОЕ ОПОВЕЩЕНИЕ / TEST ALERT</b> ⚠️ 🧪\n<i>(Проверка доставки уведомлений в Telegram)</i>\n\n";
      const html =
        testBanner +
        formatTelegramAlert(testEvent, env.TOKEN_SYMBOL || DEFAULT_SYMBOL, false, null);
      const sent = await sendTelegramAlert(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, html);

      return new Response(
        JSON.stringify(
          {
            success: sent.success,
            status: sent.status,
            telegramResponse: sent.responseText || sent.error,
            configuredChatId: env.TELEGRAM_CHAT_ID,
            hasBotToken: Boolean(env.TELEGRAM_BOT_TOKEN),
            botTokenLength: env.TELEGRAM_BOT_TOKEN?.length || 0,
            messageHtml: html,
          },
          null,
          2
        ),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    // 8. Post Rules Announcement & Pin in Channel (Protected if secret configured)
    if (path === "/post-rules" && (request.method === "POST" || request.method === "GET")) {
      if (!isAuthorized) {
        return new Response("Unauthorized", { status: 401 });
      }

      const rulesHtml = formatChannelRulesMessage(env);
      const sent = await sendTelegramAlert(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, rulesHtml);
      let pinned = false;
      let pinResponse: string | undefined;

      if (sent.success && sent.messageId) {
        const pinRes = await pinTelegramMessage(
          env.TELEGRAM_BOT_TOKEN,
          env.TELEGRAM_CHAT_ID,
          sent.messageId
        );
        pinned = pinRes.success;
        pinResponse = pinRes.responseText;
      }

      return new Response(
        JSON.stringify(
          {
            success: sent.success,
            pinned,
            messageId: sent.messageId,
            pinResponse,
            messageHtml: rulesHtml,
          },
          null,
          2
        ),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    // 9. Whales list (Read-Only, in-memory + Edge Cache)
    if (path === "/whales" && request.method === "GET") {
      const whales = await getTrackedWhalesCached(env.DB);
      return new Response(JSON.stringify(whales, null, 2), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=30",
        },
      });
    }

    // 10. Events list (Read-Only, clamped limit)
    if (path === "/events" && request.method === "GET") {
      const rawLimit = parseInt(url.searchParams.get("limit") || "50", 10);
      const limit = Math.min(Math.max(1, isNaN(rawLimit) ? 50 : rawLimit), 100);
      const events = await env.DB.prepare(
        `SELECT * FROM whale_events ORDER BY block_time DESC LIMIT ?`
      )
        .bind(limit)
        .all();

      return new Response(JSON.stringify(events.results, null, 2), {
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
};
