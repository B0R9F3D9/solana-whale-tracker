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

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

export interface ClassificationResult {
  event: WhaleEvent;
  childCandidate: ChildWalletCandidate | null;
  isHighPriorityCex: boolean;
}

/**
 * Classifies a transaction from the perspective of a specific whale
 */
export function classifyWhaleTransaction(
  tx: HeliusTransaction,
  whale: WhaleRow,
  targetMint: string,
  allKnownOwners: Set<string>
): ClassificationResult | null {
  const isSwap =
    tx.type === "SWAP" || (tx.source && KNOWN_DEX_SOURCES.has(tx.source.toUpperCase()));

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
    }
  }

  let usdOrSolValue: string | undefined;
  if (Math.abs(netSolLamports) >= 10_000_000) {
    // More than 0.01 SOL
    const sol = +(Math.abs(netSolLamports) / 1e9).toFixed(3);
    usdOrSolValue = `${sol} SOL`;
  } else if (Math.abs(netStableAmount) >= 1) {
    usdOrSolValue = `$${Math.abs(netStableAmount).toLocaleString()} ${stableSymbol}`;
  }

  // 3. Determine Event Type
  let eventType: WhaleEvent["event_type"] = "TRANSFER_OUT";
  let childCandidate: ChildWalletCandidate | null = null;

  if (isSwap) {
    eventType = netTokenDelta > 0 ? "DEX_BUY" : "DEX_SELL";
  } else {
    if (netTokenDelta > 0) {
      eventType = "TRANSFER_IN";
    } else {
      // Outgoing transfer
      eventType = "TRANSFER_OUT";

      // Anti-Sybil / Whale Split: If whale transfers tokens to an address not already in tracked whales
      if (
        candidateDestOwner &&
        candidateDestAta &&
        !allKnownOwners.has(candidateDestOwner) &&
        whale.rank !== null
      ) {
        eventType = "WHALE_SPLIT";
        childCandidate = {
          destAta: candidateDestAta,
          destOwner: candidateDestOwner,
          tag: `CHILD_OF_RANK_${whale.rank}`,
          initialBalance: BigInt(Math.floor(Math.abs(netTokenDelta))),
          lastSignature: tx.signature,
        };
      }
    }
  }

  // 4. Check for high priority alerts (CEX MM, Binance cluster, Treasury)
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
  };
}
