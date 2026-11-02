// Real-time Token Price Fetcher (Cached, 1 request per cycle, NO N+1)

let lastKnownPrice = 0.0688;
let lastFetchTimestamp = 0;

/**
 * Fetches current token USD price from DexScreener API.
 * Picks the pair with the deepest liquidity (e.g. Meteora DLMM / Raydium pool).
 * Uses an in-memory 30-second cache to ensure exactly 1 network call per batch (NO N+1).
 */
export async function getTokenPriceUsd(mint: string): Promise<number> {
  const now = Date.now();

  // In-memory cache for 30 seconds
  if (now - lastFetchTimestamp < 30_000 && lastKnownPrice > 0) {
    return lastKnownPrice;
  }

  try {
    const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
      headers: { Accept: "application/json" },
    });

    if (res.ok) {
      const data: any = await res.json();
      const pairs: any[] = data.pairs || [];
      if (pairs.length > 0) {
        // Pick pair with the highest USD liquidity to ensure accurate pricing
        const sortedPairs = [...pairs].sort(
          (a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0)
        );
        const topPair = sortedPairs[0];
        const priceStr = topPair?.priceUsd;
        if (priceStr) {
          const price = parseFloat(priceStr);
          if (!isNaN(price) && price > 0) {
            lastKnownPrice = price;
            lastFetchTimestamp = now;
            return price;
          }
        }
      }
    }
  } catch (err) {
    console.warn("[Price] Failed to fetch price from DexScreener, using cached price:", err);
  }

  return lastKnownPrice;
}
