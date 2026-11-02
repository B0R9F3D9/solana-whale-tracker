// Cloudflare Worker: Solana Whale Tracker (D1 + Helius + Telegram)

import type { Env, WhaleRow, WhaleEvent, ChildWalletCandidate } from "./types";
import { HeliusClient } from "./helius";
import { extractTokenAmount, parseSlicedTokenAccount } from "./spl";
import { classifyWhaleTransaction } from "./classifier";
import { getTokenPriceUsd } from "./price";
import {
  formatTelegramAlert,
  sendTelegramAlert,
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
} from "./db";

const DEFAULT_MINT = "FjPKUGnF5zBpdEv18gT8FJCtxh3MKrFkoeYekgYr1win";
const DEFAULT_SYMBOL = "1WIN";
const DEFAULT_DECIMALS = 9;

/**
 * Phase C: Sync Top-250 Roster using getProgramAccounts (dataSlice: 40 bytes)
 */
async function syncHoldersRoster(env: Env): Promise<{ totalSynced: number }> {
  const mint = env.TOKEN_MINT || DEFAULT_MINT;
  const decimals = parseInt(env.TOKEN_DECIMALS || `${DEFAULT_DECIMALS}`, 10) || DEFAULT_DECIMALS;
  const helius = new HeliusClient(env.HELIUS_API_KEY);

  console.log(`[Roster Sync] Fetching all token accounts for mint ${mint}...`);
  const accounts = await helius.getProgramAccountsSlice(mint);

  const parsedList: Array<{
    ata_address: string;
    owner_address: string;
    raw_balance: bigint;
  }> = [];

  for (const item of accounts) {
    const parsed = parseSlicedTokenAccount(item.account.data[0]);
    if (parsed && parsed.amount > 0n) {
      parsedList.push({
        ata_address: item.pubkey,
        owner_address: parsed.owner,
        raw_balance: parsed.amount,
      });
    }
  }

  // Sort descending by raw_balance
  parsedList.sort((a, b) =>
    b.raw_balance > a.raw_balance ? 1 : b.raw_balance < a.raw_balance ? -1 : 0
  );

  const topCount = parseInt(env.TRACKED_TOP_COUNT || "100", 10) || 100;

  // Take Top N (default 100)
  const topWhales = parsedList.slice(0, topCount).map((w, idx) => ({
    ata_address: w.ata_address,
    owner_address: w.owner_address,
    rank: idx + 1,
    raw_balance: w.raw_balance.toString(),
    ui_balance: Number(w.raw_balance) / Math.pow(10, decimals),
  }));

  await upsertTopWhalesRoster(env.DB, topWhales);

  // Clean up any old ranks exceeding topCount (e.g. if reduced from 250 to 100)
  await env.DB.prepare("DELETE FROM whales WHERE rank > ?").bind(topCount).run();

  console.log(`[Roster Sync] Successfully upserted Top ${topWhales.length} whales into D1.`);
  return { totalSynced: topWhales.length };
}

/**
 * Core Pipeline: Phase A (Balance Diffing) + Phase B (Deep Tx Parsing for changed whales)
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

  // Fetch token price ONCE per run (Cached, no N+1)
  const tokenPriceUsd = await getTokenPriceUsd(mint);

  // 1. Load tracked whales from D1
  let whales = await loadTrackedWhales(env.DB);
  if (whales.length === 0) {
    console.log("[Pipeline] D1 whales table is empty. Running initial sync...");
    await syncHoldersRoster(env);
    whales = await loadTrackedWhales(env.DB);
  }

  if (whales.length === 0) {
    return { activeWhalesCount: 0, eventsCount: 0, newChildrenCount: 0 };
  }

  // 2. Phase A: Fast Balance Diffing (getMultipleAccounts in batches of 100)
  // For 250 wallets, this consumes exactly 3 RPC calls!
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

  console.log(`[Pipeline] Detected ${changedWhales.length} active whales with balance changes.`);

  // 3. Phase B: Deep Tx Parsing (Skip LP_POOL from signature polling)
  // LP pool balance changes on every retail trade, so we only track pool balance, not spam its signatures
  const nonLpChanged = changedWhales.filter((c) => c.whale.tag !== "LP_POOL");

  // Collect signatures for each active non-LP whale
  const whaleSigsMap = new Map<string, string[]>();
  const allUniqueSignatures = new Set<string>();

  for (const item of nonLpChanged) {
    const sigInfos = await helius.getSignaturesForAddress(
      item.whale.ata_address,
      item.whale.last_signature,
      15
    );

    const sigs = sigInfos.map((s) => s.signature);
    whaleSigsMap.set(item.whale.ata_address, sigs);
    sigs.forEach((s) => allUniqueSignatures.add(s));
  }

  // Batch decode all unique signatures across all active whales (1 call to Enhanced API for <= 100 sigs)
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

  // Classify transactions per whale
  for (const item of changedWhales) {
    const { whale, newRawBalance, newUiBalance } = item;
    const sigs = whaleSigsMap.get(whale.ata_address) || [];

    let latestSig: string | null = sigs[0] || null;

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
        tokenPriceUsd
      );
      if (classification) {
        detectedEvents.push(classification.event);

        if (classification.childCandidate) {
          newChildren.push(classification.childCandidate);
          allKnownOwners.add(classification.childCandidate.destOwner);
        }

        // Filter volume to avoid spamming the channel with micro transactions
        const tokenAmount = Math.abs(classification.event.token_delta);
        const estimatedUsd = tokenAmount * tokenPriceUsd;

        const meetsVolume =
          estimatedUsd >= minUsd ||
          (minTokens > 0 && tokenAmount >= minTokens) ||
          classification.isHighPriorityCex ||
          Boolean(classification.childCandidate);

        if (meetsVolume) {
          // Send Telegram alert
          const alertHtml = formatTelegramAlert(
            classification.event,
            symbol,
            classification.isHighPriorityCex,
            classification.childCandidate
          );
          await sendTelegramAlert(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, alertHtml);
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

  // 4. Update D1 via batch operations
  if (whaleUpdates.length > 0) {
    await updateWhaleBalancesBatch(env.DB, whaleUpdates);
  }

  if (detectedEvents.length > 0) {
    await recordWhaleEventsBatch(env.DB, detectedEvents);
  }

  if (newChildren.length > 0) {
    await registerChildWalletsBatch(env.DB, newChildren, decimals);
    console.log(`[Anti-Sybil] Auto-registered ${newChildren.length} child recipient wallets.`);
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
   */
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const minutes = new Date().getMinutes();

    // Run roster sync every 30 minutes
    if (minutes % 30 === 0) {
      ctx.waitUntil(
        syncHoldersRoster(env).catch((err) => console.error("[Cron] Error syncing roster:", err))
      );
    }

    // Run 1-minute fast balance diff & event classification
    await runWhaleCheckPipeline(env).catch((err) =>
      console.error("[Cron] Error running whale check pipeline:", err)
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

    // 1. Health & Statistics Dashboard
    if (path === "/" || path === "/status") {
      const whales = await loadTrackedWhales(env.DB);
      const recentEvents = await env.DB.prepare(
        `SELECT * FROM whale_events ORDER BY block_time DESC LIMIT 10`
      ).all();

      const currentPriceUsd = await getTokenPriceUsd(env.TOKEN_MINT || DEFAULT_MINT);

      const stats = {
        status: "online",
        tokenMint: env.TOKEN_MINT || DEFAULT_MINT,
        tokenSymbol: env.TOKEN_SYMBOL || DEFAULT_SYMBOL,
        currentPriceUsd,
        totalTrackedWhales: whales.length,
        specialTags: {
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

    // 2. Manually trigger Top-100 roster sync
    if (path === "/sync-holders" && (request.method === "POST" || request.method === "GET")) {
      const res = await syncHoldersRoster(env);
      return new Response(JSON.stringify({ success: true, ...res }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // 3. Manually trigger Whale Balance Check
    if (path === "/check-now" && (request.method === "POST" || request.method === "GET")) {
      const res = await runWhaleCheckPipeline(env);
      return new Response(JSON.stringify({ success: true, ...res }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // 4. Tag a specific wallet (e.g. TREASURY, LP_POOL, CEX_MM, BINANCE_CLUSTER)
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

    // 5. Test Telegram Alert
    if (path === "/test-alert" && (request.method === "POST" || request.method === "GET")) {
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

    // 6. Post Rules Announcement & Pin in Channel
    if (path === "/post-rules" && (request.method === "POST" || request.method === "GET")) {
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

    // 7. Whales list
    if (path === "/whales" && request.method === "GET") {
      const whales = await loadTrackedWhales(env.DB);
      return new Response(JSON.stringify(whales, null, 2), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // 7. Events list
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
