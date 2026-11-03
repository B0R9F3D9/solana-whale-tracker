// Forensic Transaction Classifier for Solana Whales

import type { HeliusTransaction, WhaleRow, WhaleEvent, ChildWalletCandidate } from "./types";

const KNOWN_DEX_SOURCES = new Set([
  "RAYDIUM",
  "JUPITER",
  "ORCA",
  "METEORA",
  "PUMP_FUN",
  "LIFINITY",
  "PHOENIX",
  "OPENBOOK",
]);

const KNOWN_DEX_PROGRAM_IDS = new Set([
  // Meteora
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", // Meteora DLMM
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB", // Meteora Dynamic AMM
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", // Meteora DAMM v2
  "24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi", // Meteora Vault
  // Raydium
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", // Raydium AMM V4
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaWDAerKGRQK3", // Raydium CLMM
  "CPMMoo8Lqvt82RcqRdBxwsvxmBN9TNXbiNuP3L89N88P", // Raydium CPMM
  "routeUGWgMr8bvFaJudtiKiRieTXQ5AKDYmmwgURjM7", // Raydium Router
  "5quBtoiQq8rwRtTbmStgnvi9iqydqBa9Gy8qtHyNDuKZ", // Raydium Authority V4
  // Orca
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", // Orca Whirlpool
  "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP", // Orca Legacy
  // OpenBook & Phoenix
  "srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX", // OpenBook V1
  "opnb2axmLSspHG2guagZHeGmzsYgBkQW9DYTjDgpmn", // OpenBook V2
  "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY", // Phoenix
  // Pump.fun & Moonshot & Lifinity
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", // Pump.fun
  "MoonCVVNZFSYkqNXP6bxHLPL6QQJiMagDL3qcqUQTrG", // Moonshot
  "EewxydAPCCVuNEyrVN68PuSYdQ7wKn27V9Gjeoi8dy3S", // Lifinity V1
  "2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c", // Lifinity V2
]);

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const WSOL_MINT = "So11111111111111111111111111111111111111112";

export interface ClassificationResult {
  event: WhaleEvent;
  childCandidate: ChildWalletCandidate | null;
  isHighPriorityCex: boolean;
  actualUsdValue: number;
}

/**
 * Checks if an address is a known DEX contract, pool, or program account
 */
export function isKnownDexOrPool(address: string | undefined, knownPools?: Set<string>): boolean {
  if (!address) return false;
  if (KNOWN_DEX_PROGRAM_IDS.has(address)) return true;
  if (knownPools && knownPools.has(address)) return true;
  return false;
}

/**
 * Classifies a transaction from the perspective of a specific whale
 */
export function classifyWhaleTransaction(
  tx: HeliusTransaction,
  whale: WhaleRow,
  targetMint: string,
  allKnownOwners: Set<string>,
  tokenPriceUsd: number,
  decimals = 9,
  solPriceUsd = 0,
  knownPoolAddresses?: Set<string>,
  minAlertUsd = 1000,
  minAlertTokens = 0
): ClassificationResult | null {
  // Pools are not whales: never generate whale alerts for LP_POOL
  if (whale.tag === "LP_POOL") {
    return null;
  }

  // 1. Calculate net token movement for this whale
  let tokenIn = 0;
  let tokenOut = 0;
  let counterparty: string | undefined;
  let candidateDestAta: string | undefined;
  let candidateDestOwner: string | undefined;

  for (const transfer of tx.tokenTransfers || []) {
    if (transfer.mint !== targetMint) continue;

    const isWhaleReceiver =
      transfer.toUserAccount === whale.owner_address ||
      transfer.toTokenAccount === whale.ata_address;
    const isWhaleSender =
      transfer.fromUserAccount === whale.owner_address ||
      transfer.fromTokenAccount === whale.ata_address;

    if (isWhaleReceiver) {
      tokenIn += transfer.tokenAmount;
      if (!counterparty && transfer.fromUserAccount) {
        counterparty = transfer.fromUserAccount;
      }
    }

    if (isWhaleSender) {
      tokenOut += transfer.tokenAmount;
      if (transfer.toUserAccount) {
        counterparty = transfer.toUserAccount;
        candidateDestOwner = transfer.toUserAccount;
      }
      if (transfer.toTokenAccount) {
        candidateDestAta = transfer.toTokenAccount;
      }
    }
  }

  const netTokenDelta = +(tokenIn - tokenOut).toFixed(4);
  if (netTokenDelta === 0) {
    // No net change for this whale in this transaction
    return null;
  }

  // 2. Calculate net SOL & Stablecoin movement for the whale (quote value)
  let netSolLamports = 0;
  for (const nt of tx.nativeTransfers || []) {
    if (nt.toUserAccount === whale.owner_address) {
      netSolLamports += nt.amount;
    }
    if (nt.fromUserAccount === whale.owner_address) {
      netSolLamports -= nt.amount;
    }
  }

  let netWsolAmount = 0;
  let netStableAmount = 0;
  let stableSymbol = "USDC";

  for (const transfer of tx.tokenTransfers || []) {
    if (transfer.mint === USDC_MINT || transfer.mint === USDT_MINT) {
      stableSymbol = transfer.mint === USDT_MINT ? "USDT" : "USDC";
      if (transfer.toUserAccount === whale.owner_address) {
        netStableAmount += transfer.tokenAmount;
      }
      if (transfer.fromUserAccount === whale.owner_address) {
        netStableAmount -= transfer.tokenAmount;
      }
    } else if (transfer.mint === WSOL_MINT) {
      if (transfer.toUserAccount === whale.owner_address) {
        netWsolAmount += transfer.tokenAmount;
      }
      if (transfer.fromUserAccount === whale.owner_address) {
        netWsolAmount -= transfer.tokenAmount;
      }
    }
  }

  // Determine quote value
  const directSol =
    Math.abs(netSolLamports) >= 10_000_000
      ? +(Math.abs(netSolLamports) / 1e9).toFixed(3)
      : Math.abs(netWsolAmount) >= 0.01
        ? +Math.abs(netWsolAmount).toFixed(3)
        : null;

  const directStable =
    Math.abs(netStableAmount) >= 1 ? +Math.abs(netStableAmount).toFixed(2) : null;

  // Determine whether this transaction is an exchange of tokens for quote currency (Swap)
  const hasQuoteExchange =
    (directStable !== null && directStable > 0) || (directSol !== null && directSol > 0);

  const isSwap =
    tx.type === "SWAP" ||
    (tx.source && KNOWN_DEX_SOURCES.has(tx.source.toUpperCase())) ||
    hasQuoteExchange;

  // 3. Compute accurate USD value
  // If direct stablecoin was used, use the exact stable amount!
  // If SOL was used and SOL price is known, use directSol * solPrice.
  // Otherwise estimate with token price.
  const estimatedTokenUsd = +(Math.abs(netTokenDelta) * tokenPriceUsd).toFixed(2);

  let actualUsdValue: number;
  if (directStable !== null) {
    actualUsdValue = directStable;
  } else if (directSol !== null && solPriceUsd > 0) {
    actualUsdValue = +(directSol * solPriceUsd).toFixed(2);
  } else {
    actualUsdValue = estimatedTokenUsd;
  }

  let usdOrSolValue: string;
  if (directStable !== null) {
    usdOrSolValue = `$${directStable.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} ${stableSymbol}`;
  } else if (directSol !== null) {
    const formattedSolUsd = `$${actualUsdValue.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
    usdOrSolValue = `${formattedSolUsd} (~${directSol} SOL)`;
  } else {
    usdOrSolValue = `$${actualUsdValue.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }

  // 4. Determine Event Type & Anti-Sybil Child Candidate
  let eventType: WhaleEvent["event_type"] = "TRANSFER_OUT";
  let childCandidate: ChildWalletCandidate | null = null;

  if (isSwap) {
    eventType = netTokenDelta > 0 ? "DEX_BUY" : "DEX_SELL";
  } else {
    if (netTokenDelta > 0) {
      eventType = "TRANSFER_IN";
    } else {
      eventType = "TRANSFER_OUT";

      // Anti-Sybil / Whale Split: If whale transfers tokens to an address not already in tracked whales
      const isDestPoolOrProgram =
        isKnownDexOrPool(candidateDestOwner, knownPoolAddresses) ||
        isKnownDexOrPool(candidateDestAta, knownPoolAddresses);

      // Only qualify as WHALE_SPLIT if the volume meets the minimum threshold
      const meetsVolumeThreshold =
        actualUsdValue >= minAlertUsd ||
        (minAlertTokens > 0 && Math.abs(netTokenDelta) >= minAlertTokens);

      if (
        candidateDestOwner &&
        candidateDestAta &&
        !isDestPoolOrProgram &&
        !allKnownOwners.has(candidateDestOwner) &&
        whale.rank !== null &&
        whale.tag !== "LP_POOL" &&
        meetsVolumeThreshold
      ) {
        eventType = "WHALE_SPLIT";
        const initialUiBalance = Math.abs(netTokenDelta);
        const initialRawBalance = BigInt(
          Math.round(initialUiBalance * Math.pow(10, decimals))
        ).toString();

        childCandidate = {
          destAta: candidateDestAta,
          destOwner: candidateDestOwner,
          tag: `CHILD_OF_RANK_${whale.rank}`,
          initialRawBalance,
          initialUiBalance,
          lastSignature: tx.signature,
        };
      }
    }
  }

  // 5. Check for high priority alerts (CEX MM, Binance cluster, Treasury)
  const isHighPriorityCex =
    whale.tag === "CEX_MM" || whale.tag === "BINANCE_CLUSTER" || whale.tag === "TREASURY";

  const event: WhaleEvent = {
    signature: tx.signature,
    block_time: tx.timestamp || Math.floor(Date.now() / 1000),
    owner_address: whale.owner_address,
    rank: whale.rank,
    tag: whale.tag,
    event_type: eventType,
    token_delta: netTokenDelta,
    usd_or_sol_value: usdOrSolValue,
    counterparty,
  };

  return {
    event,
    childCandidate,
    isHighPriorityCex,
    actualUsdValue,
  };
}
