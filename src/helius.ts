// Helius RPC & Enhanced API Client (Optimized JSON-RPC Batching)

import type { HeliusTransaction } from "./types";

const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

export class HeliusClient {
  private rpcUrl: string;
  private enhancedTxUrl: string;

  constructor(apiKey: string) {
    this.rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
    this.enhancedTxUrl = `https://api.helius.xyz/v0/transactions?api-key=${apiKey}`;
  }

  private async rpcCall<T>(method: string, params: any): Promise<T> {
    const res = await fetch(this.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "whale-worker",
        method,
        params,
      }),
    });

    if (!res.ok) {
      throw new Error(`Helius RPC Error HTTP ${res.status}: ${await res.text()}`);
    }

    const data: any = await res.json();
    if (data.error) {
      throw new Error(`Helius RPC Error (${method}): ${JSON.stringify(data.error)}`);
    }

    return data.result as T;
  }

  /**
   * Phase A: Fetch multiple accounts in a single RPC call (up to 100 accounts per call).
   * Returns an array of account objects or null (if account was closed/does not exist).
   */
  async getMultipleAccounts(
    pubkeys: string[]
  ): Promise<Array<{ data: [string, string]; owner: string; lamports: number } | null>> {
    if (pubkeys.length === 0) return [];

    const res = await this.rpcCall<{
      value: Array<{
        data: [string, string];
        owner: string;
        lamports: number;
      } | null>;
    }>("getMultipleAccounts", [pubkeys, { encoding: "base64" }]);

    return res.value || [];
  }

  /**
   * Phase B: JSON-RPC Batching for getSignaturesForAddress.
   * Sends multiple JSON-RPC calls in a SINGLE HTTP POST request.
   * Eliminates N+1 subrequests in Cloudflare Workers!
   */
  async getSignaturesForAddressesBatch(
    requests: Array<{ ataAddress: string; untilSignature: string | null }>
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (requests.length === 0) return result;

    const chunkSize = 25; // Safe JSON-RPC batch size
    for (let i = 0; i < requests.length; i += chunkSize) {
      const chunk = requests.slice(i, i + chunkSize);
      const payload = chunk.map((req, idx) => ({
        jsonrpc: "2.0",
        id: idx,
        method: "getSignaturesForAddress",
        params: [
          req.ataAddress,
          // CRITICAL FIX: If untilSignature is null, limit = 1 to prevent pulling ancient history!
          req.untilSignature ? { limit: 15, until: req.untilSignature } : { limit: 1 },
        ],
      }));

      try {
        const res = await fetch(this.rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        if (!res.ok) {
          console.warn(`[Helius Batch] HTTP ${res.status}: ${await res.text()}`);
          continue;
        }

        const batchData = await res.json();
        if (Array.isArray(batchData)) {
          for (const item of batchData) {
            const req = chunk[item.id];
            if (req && Array.isArray(item.result)) {
              const validSigs = item.result.filter((s: any) => !s.err).map((s: any) => s.signature);
              result.set(req.ataAddress, validSigs);
            }
          }
        }
      } catch (err) {
        console.warn("[Helius Batch] Failed to execute JSON-RPC batch:", err);
      }
    }

    return result;
  }

  /**
   * Phase B: Batch decode transactions via Helius Enhanced API (/v0/transactions)
   * Up to 100 signatures per request.
   */
  async parseTransactionsBatch(signatures: string[]): Promise<Map<string, HeliusTransaction>> {
    const map = new Map<string, HeliusTransaction>();
    if (signatures.length === 0) return map;

    // Enhanced API accepts up to 100 transactions per call
    const chunkSize = 100;
    for (let i = 0; i < signatures.length; i += chunkSize) {
      const chunk = signatures.slice(i, i + chunkSize);
      try {
        const res = await fetch(this.enhancedTxUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ transactions: chunk }),
        });

        if (!res.ok) {
          console.warn(`[Enhanced API] Failed batch HTTP ${res.status}: ${await res.text()}`);
          continue;
        }

        const data: any = await res.json();
        if (Array.isArray(data)) {
          for (const tx of data) {
            if (tx?.signature) {
              map.set(tx.signature, tx);
            }
          }
        }
      } catch (err) {
        console.warn(`[Enhanced API] Error fetching batch:`, err);
      }
    }

    return map;
  }

  /**
   * Phase C: Fast Top Roster Sync via getProgramAccounts with dataSlice.
   * Fetches only:
   * - owner pubkey (32 bytes at offset 32)
   * - amount u64 (8 bytes at offset 64) -> total 40 bytes slice!
   */
  async getProgramAccountsSlice(
    mintAddress: string
  ): Promise<Array<{ pubkey: string; account: { data: [string, string] } }>> {
    const res = await this.rpcCall<Array<{ pubkey: string; account: { data: [string, string] } }>>(
      "getProgramAccounts",
      [
        TOKEN_PROGRAM_ID,
        {
          encoding: "base64",
          dataSlice: {
            offset: 32,
            length: 40,
          },
          filters: [
            { dataSize: 165 },
            {
              memcmp: {
                offset: 0,
                bytes: mintAddress,
              },
            },
          ],
        },
      ]
    );

    return res || [];
  }

  /**
   * Fetches token supply and decimals
   */
  async getTokenSupply(mint: string): Promise<{ decimals: number; uiAmount: number } | null> {
    try {
      const res = await this.rpcCall<{ value: { decimals: number; uiAmount: number } }>(
        "getTokenSupply",
        [mint]
      );
      return res.value;
    } catch {
      return null;
    }
  }
}
