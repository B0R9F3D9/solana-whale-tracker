// Helius RPC & Enhanced API Client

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
   * Phase B: Fetch recent transaction signatures for a specific ATA.
   * If `untilSignature` is provided, fetches only new signatures since that tx.
   */
  async getSignaturesForAddress(
    ataAddress: string,
    untilSignature: string | null,
    limit = 15
  ): Promise<Array<{ signature: string; blockTime: number | null; err: any }>> {
    const config: Record<string, any> = { limit };
    if (untilSignature) {
      config.until = untilSignature;
    }

    const res = await this.rpcCall<
      Array<{ signature: string; blockTime: number | null; err: any }>
    >("getSignaturesForAddress", [ataAddress, config]).catch((err) => {
      console.warn(`[Helius] getSignaturesForAddress failed for ${ataAddress}:`, err);
      return [];
    });

    return (res || []).filter((s) => !s.err);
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
   * Phase C: Fast Top-250 Roster Sync via getProgramAccounts with dataSlice.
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
