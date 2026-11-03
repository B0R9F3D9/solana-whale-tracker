// Real-time Token & SOL Price Fetcher + DEX Pool Discovery (Cached, 1 request per cycle, NO N+1)

const WSOL_MINT = "So11111111111111111111111111111111111111112";

interface PriceCache {
  tokenPrice: number;
  solPrice: number;
  poolAddresses: Set<string>;
  lastFetchTimestamp: number;
}

const cache: PriceCache = {
  tokenPrice: 0,
  solPrice: 0,
  poolAddresses: new Set(),
  lastFetchTimestamp: 0,
};

/**
 * Fetches token data, liquidity pairs, and derived SOL price from DexScreener.
 * Uses an in-memory 30-second cache to ensure at most 1 network call per batch (NO N+1).
 */
async function refreshDexScreenerData(mint: string): Promise<void> {
  const now = Date.now();

  // In-memory cache for 30 seconds
  if (now - cache.lastFetchTimestamp < 30_000 && cache.tokenPrice > 0) {
    return;
  }

  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": "SolanaWhaleTracker/1.0",
      },
    });

    if (res.ok) {
      const data: any = await res.json();
      const pairs: any[] = data.pairs || [];

      if (pairs.length > 0) {
        // 1. Extract all pool/pair addresses
        const newPoolSet = new Set<string>();
        for (const p of pairs) {
          if (p.pairAddress) {
            newPoolSet.add(p.pairAddress);
          }
        }
        if (newPoolSet.size > 0) {
          cache.poolAddresses = newPoolSet;
        }

        // 2. Sort pairs by liquidity to determine best token price
        const sortedPairs = [...pairs].sort(
          (a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0)
        );
        const topPair = sortedPairs[0];
        if (topPair?.priceUsd) {
          const parsed = parseFloat(topPair.priceUsd);
          if (!isNaN(parsed) && parsed > 0) {
            cache.tokenPrice = parsed;
          }
        }

        // 3. Derive SOL price in USD from any SOL quote pair
        const solPair = pairs.find(
          (p) =>
            p.quoteToken?.address === WSOL_MINT ||
            p.quoteToken?.symbol?.toUpperCase() === "SOL" ||
            p.quoteToken?.symbol?.toUpperCase() === "WSOL"
        );
        if (solPair && solPair.priceUsd && solPair.priceNative) {
          const pUsd = parseFloat(solPair.priceUsd);
          const pNative = parseFloat(solPair.priceNative);
          if (!isNaN(pUsd) && !isNaN(pNative) && pNative > 0) {
            const derivedSolPrice = +(pUsd / pNative).toFixed(2);
            if (derivedSolPrice > 0) {
              cache.solPrice = derivedSolPrice;
            }
          }
        }

        cache.lastFetchTimestamp = now;
        return;
      }
    }
  } catch (err) {
    console.warn("[Price] Failed to fetch data from DexScreener:", err);
  }

  // Fallback: If SOL price not yet known, fetch SOL directly
  if (cache.solPrice === 0) {
    try {
      const solRes = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${WSOL_MINT}`, {
        headers: { Accept: "application/json", "User-Agent": "SolanaWhaleTracker/1.0" },
      });
      if (solRes.ok) {
        const solData: any = await solRes.json();
        const topSolPair = solData.pairs?.[0];
        if (topSolPair?.priceUsd) {
          const p = parseFloat(topSolPair.priceUsd);
          if (!isNaN(p) && p > 0) cache.solPrice = p;
        }
      }
    } catch {
      // Ignore fallback error
    }
  }
}

/**
 * Returns current token USD price.
 */
export async function getTokenPriceUsd(mint: string): Promise<number> {
  await refreshDexScreenerData(mint);
  return cache.tokenPrice;
}

/**
 * Returns current SOL USD price.
 */
export async function getSolPriceUsd(mint?: string): Promise<number> {
  if (mint) {
    await refreshDexScreenerData(mint);
  }
  return cache.solPrice;
}

/**
 * Returns all known DEX pool / pair addresses for this token mint.
 */
export async function getKnownPoolAddresses(mint: string): Promise<Set<string>> {
  await refreshDexScreenerData(mint);
  return cache.poolAddresses;
}
