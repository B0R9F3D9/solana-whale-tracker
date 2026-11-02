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
const WSOL_MINT = "So11111111111111111111111111111111111111112";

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
  allKnownOwners: Set<string>,
  tokenPriceUsd: number,
  decimals = 9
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

  // Always compute USD value using real-time price
  const estimatedUsd = +(Math.abs(netTokenDelta) * tokenPriceUsd).toFixed(2);
  const formattedUsd = `$${estimatedUsd.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

  let usdOrSolValue: string;
  if (directStable !== null) {
    usdOrSolValue = `$${directStable.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} ${stableSymbol}`;
  } else if (directSol !== null) {
    usdOrSolValue = `${formattedUsd} (~${directSol} SOL)`;
  } else {
    usdOrSolValue = formattedUsd;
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
