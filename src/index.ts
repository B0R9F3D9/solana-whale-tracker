// Cloudflare Worker: Solana Whale Tracker (D1 + Helius + Telegram)
// Optimized: JSON-RPC Batching, High-Performance CPU Base58 slicing, Atomic D1 Commits, Digest Queue

import type { Env, WhaleRow, WhaleEvent, ChildWalletCandidate } from "./types";
import { HeliusClient } from "./helius";
import { extractTokenAmount, extractSlicedAmount, decodeOwnerFromSlice } from "./spl";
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
  type RosterItem,
} from "./db";

const DEFAULT_MINT = "FjPKUGnF5zBpdEv18gT8FJCtxh3MKrFkoeYekgYr1win";
const DEFAULT_SYMBOL = "1WIN";
const DEFAULT_DECIMALS = 9;

/**
 * Phase C: Ultra-fast Top Roster Sync using getProgramAccounts (dataSlice: 40 bytes)
 * Optimized: Automatically identifies and filters Liquidity Pools (DEX AMMs, Raydium, Meteora, Orca).
 * Assigns ranks 1..N ONLY to real whale holders. Pools receive tag 'LP_POOL' and rank = NULL.
 */
async function syncHoldersRoster(
  env: Env
): Promise<{ totalSynced: number; poolsDetected: number }> {
  const mint = env.TOKEN_MINT || DEFAULT_MINT;
  const decimals = parseInt(env.TOKEN_DECIMALS || `${DEFAULT_DECIMALS}`, 10) || DEFAULT_DECIMALS;
  const helius = new HeliusClient(env.HELIUS_API_KEY);

  console.log(`[Roster Sync] Fetching all token accounts for mint ${mint}...`);
  const accounts = await helius.getProgramAccountsSlice(mint);

  const rawList: Array<{ pubkey: string; bytes: Uint8Array; raw_balance: bigint }> = [];

  for (const item of accounts) {
    const extracted = extractSlicedAmount(item.account.data[0]);
    if (extracted && extracted.amount > 0n) {
      rawList.push({
        pubkey: item.pubkey,
        bytes: extracted.bytes,
        raw_balance: extracted.amount,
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

  // Decode Base58 for candidates
  const decodedCandidates = candidateAccounts.map((w) => ({
    ata_address: w.pubkey,
    owner_address: decodeOwnerFromSlice(w.bytes),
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
  let currentRank = 1;
  let poolsDetected = 0;

  for (const item of decodedCandidates) {
    const programOwner = ownerProgramMap.get(item.owner_address);
    const isPool =
      isKnownDexOrPool(item.owner_address, dexPoolAddresses) ||
      isKnownDexOrPool(item.ata_address, dexPoolAddresses) ||
      (programOwner && isKnownDexOrPool(programOwner)) ||
      (programOwner &&
        programOwner !== "11111111111111111111111111111111" &&
        programOwner.startsWith("Tokenkeg"));

    if (isPool) {
      poolsDetected++;
      rosterItems.push({
        ...item,
        rank: null,
        tag: "LP_POOL",
      });
    } else if (currentRank <= topCount) {
      rosterItems.push({
        ...item,
        rank: currentRank++,
        tag: "WHALE",
      });
    }
  }

  // Upsert roster into D1 (handles resetting ranks and purging demoted regular whales)
  await upsertTopWhalesRoster(env.DB, rosterItems);

  // Clean up any rogue pool records and child wallets
  await cleanupPoolArtifacts(env.DB, Array.from(dexPoolAddresses));

  console.log(
    `[Roster Sync] Successfully upserted Top ${rosterItems.length} accounts (${currentRank - 1} whales, ${poolsDetected} LP pools) into D1.`
  );
  return { totalSynced: rosterItems.length, poolsDetected };
}

/**
 * Core Pipeline: Phase A (Balance Diffing) + Phase B (Deep Tx Parsing for changed whales)
 * Optimized: JSON-RPC Batching, D1 committed BEFORE Telegram, Telegram Digest Queue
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

  // 2. Load tracked whales from D1
  let whales = await loadTrackedWhales(env.DB);
  if (whales.length === 0) {
    console.log("[Pipeline] D1 whales table is empty. Running initial sync...");
    await syncHoldersRoster(env);
    whales = await loadTrackedWhales(env.DB);
  }

  if (whales.length === 0) {
    return { activeWhalesCount: 0, eventsCount: 0, newChildrenCount: 0 };
  }

  // 3. Phase A: Fast Balance Diffing (getMultipleAccounts in batches of 100)
  // For 100-150 wallets, this consumes only 1-2 RPC calls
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
        changedWhales.push({
          whale,
          newRawBalance: currentRawBalance,
          newUiBalance: Number(currentRawBalance) / Math.pow(10, decimals),
        });
      }
    });
  }

  if (changedWhales.length === 0) {
    return { activeWhalesCount: 0, eventsCount: 0, newChildrenCount: 0 };
  }

  console.log(`[Pipeline] Detected ${changedWhales.length} active wallets with balance changes.`);

  // 4. Phase B: Deep Tx Parsing (Skip LP_POOL from signature polling)
  const nonLpChanged = changedWhales.filter((c) => c.whale.tag !== "LP_POOL");

  // JSON-RPC Batching: Collect all requests and fetch in 1 single HTTP request
  const sigRequests = nonLpChanged.map((c) => ({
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

    // LP Pools: Only update balance quietly, never parse transactions or send alerts
    if (whale.tag === "LP_POOL") {
      whaleUpdates.push({
        ata_address: whale.ata_address,
        raw_balance: newRawBalance.toString(),
        ui_balance: newUiBalance,
        last_signature: whale.last_signature,
      });
      continue;
    }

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
        detectedEvents.push(classification.event);

        if (classification.childCandidate) {
          newChildren.push(classification.childCandidate);
          allKnownOwners.add(classification.childCandidate.destOwner);
        }

        // Filter volume to avoid spamming the channel with micro transactions.
        // Strictly require actualUsdValue >= minUsd (or token amount >= minTokens if set, or high priority CEX).
        const tokenAmount = Math.abs(classification.event.token_delta);
        const tradeUsd = classification.actualUsdValue;

        const meetsVolume =
          tradeUsd >= minUsd ||
          (minTokens > 0 && tokenAmount >= minTokens) ||
          classification.isHighPriorityCex;

        if (meetsVolume) {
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
              classification.childCandidate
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

  // 5. FIRST: Commit all state changes to D1 atomically BEFORE sending Telegram messages!
  // This guarantees that if Telegram times out or errors, duplicate alerts won't be re-sent next minute.
  if (whaleUpdates.length > 0) {
    await updateWhaleBalancesBatch(env.DB, whaleUpdates);
  }

  if (detectedEvents.length > 0) {
    await recordWhaleEventsBatch(env.DB, detectedEvents);
  }

  if (newChildren.length > 0) {
    await registerChildWalletsBatch(env.DB, newChildren);
    console.log(`[Anti-Sybil] Auto-registered ${newChildren.length} child recipient wallets.`);
  }

  // 6. SECOND: Send Telegram alerts via rate-limiting queue / digest (prevents 429)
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

    // 1. Health & Statistics Dashboard (Public)
    if (path === "/" || path === "/status") {
      const whales = await loadTrackedWhales(env.DB);
      const recentEvents = await env.DB.prepare(
        `SELECT * FROM whale_events ORDER BY block_time DESC LIMIT 10`
      ).all();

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
          lpPool: whales.filter((w) => w.tag === "LP_POOL").length,
          cexMm: whales.filter((w) => w.tag === "CEX_MM").length,
          binanceCluster: whales.filter((w) => w.tag === "BINANCE_CLUSTER").length,
          children: whales.filter((w) => w.tag.startsWith("CHILD_OF_")).length,
        },
        recentEvents: recentEvents.results,
      };

      return new Response(JSON.stringify(stats, null, 2), {
        headers: { "Content-Type": "application/json" },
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

    // 3. Clean up Pools & Rogue Child Wallets (Protected)
    if (path === "/cleanup-pools" && (request.method === "POST" || request.method === "GET")) {
      if (!isAuthorized) {
        return new Response("Unauthorized", { status: 401 });
      }
      const mint = env.TOKEN_MINT || DEFAULT_MINT;
      const dexPoolAddresses = await getKnownPoolAddresses(mint);
      await cleanupPoolArtifacts(env.DB, Array.from(dexPoolAddresses));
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

    // 4. Manually trigger Whale Balance Check (Protected)
    if (path === "/check-now" && (request.method === "POST" || request.method === "GET")) {
      if (!isAuthorized) {
        return new Response("Unauthorized", { status: 401 });
      }
      const res = await runWhaleCheckPipeline(env);
      return new Response(JSON.stringify({ success: true, ...res }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // 5. Tag a specific wallet (Protected)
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

    // 6. Test Telegram Alert (Protected if secret configured)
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

    // 7. Post Rules Announcement & Pin in Channel (Protected if secret configured)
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

    // 8. Whales list (Read-Only)
    if (path === "/whales" && request.method === "GET") {
      const whales = await loadTrackedWhales(env.DB);
      return new Response(JSON.stringify(whales, null, 2), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // 9. Events list (Read-Only)
    if (path === "/events" && request.method === "GET") {
      const limit = parseInt(url.searchParams.get("limit") || "50", 10);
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
