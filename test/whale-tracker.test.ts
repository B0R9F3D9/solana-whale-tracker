import { describe, it, expect } from "bun:test";
import { classifyWhaleTransaction, isKnownDexOrPool } from "../src/classifier";
import type { HeliusTransaction, WhaleRow } from "../src/types";

const TARGET_MINT = "FjPKUGnF5zBpdEv18gT8FJCtxh3MKrFkoeYekgYr1win";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const METEORA_POOL_OWNER = "E8eQ1j7r1EaknRfkfkTrtUaeFBrw5rzcJGL7Kzj3WNf3";

describe("Liquidity Pool Detection", () => {
  it("recognizes known DEX programs", () => {
    // Meteora DLMM program
    expect(isKnownDexOrPool("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo")).toBe(true);
    // Raydium AMM V4
    expect(isKnownDexOrPool("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8")).toBe(true);
    // Orca Whirlpool
    expect(isKnownDexOrPool("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc")).toBe(true);
    // Meteora Dynamic AMM
    expect(isKnownDexOrPool("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG")).toBe(true);
    // Normal user wallet
    expect(isKnownDexOrPool("HLnp4cW4F1n9yXUu4eXN2p7Wp6Gj7qU5K8dY3Z1aTLcC")).toBe(false);
  });

  it("recognizes pools dynamically discovered from DexScreener", () => {
    const knownPools = new Set([METEORA_POOL_OWNER]);
    expect(isKnownDexOrPool(METEORA_POOL_OWNER, knownPools)).toBe(true);
    expect(isKnownDexOrPool("SomeOtherWallet111111111111111111111111111", knownPools)).toBe(false);
  });

  it("never classifies transactions for a wallet tagged as LP_POOL", () => {
    const poolWhale: WhaleRow = {
      ata_address: "3mBxoXqkJxJHmMsByjhmLCsRB7Yq8G78tr7EBDzD2T2W",
      owner_address: METEORA_POOL_OWNER,
      rank: null,
      tag: "LP_POOL",
      raw_balance: "3000000000000",
      ui_balance: 3000000,
      last_signature: null,
      updated_at: Date.now(),
    };

    const dummyTx: HeliusTransaction = {
      signature: "sig123",
      timestamp: Math.floor(Date.now() / 1000),
      tokenTransfers: [
        {
          fromUserAccount: poolWhale.owner_address,
          toUserAccount: "RetailBuyer1111111111111111111111111111111",
          tokenAmount: 14827.5,
          mint: TARGET_MINT,
        },
      ],
    };

    const res = classifyWhaleTransaction(
      dummyTx,
      poolWhale,
      TARGET_MINT,
      new Set(),
      0.057,
      9,
      93.2,
      new Set([METEORA_POOL_OWNER]),
      1000
    );

    expect(res).toBeNull();
  });

  it("never creates a child candidate if the transfer destination is an LP pool", () => {
    const rankedWhale: WhaleRow = {
      ata_address: "WhaleAta1111111111111111111111111111111111",
      owner_address: "WhaleOwner1111111111111111111111111111111",
      rank: 5,
      tag: "WHALE",
      raw_balance: "5000000000000",
      ui_balance: 5000000,
      last_signature: null,
      updated_at: Date.now(),
    };

    const dummyTx: HeliusTransaction = {
      signature: "sig456",
      timestamp: Math.floor(Date.now() / 1000),
      tokenTransfers: [
        {
          fromUserAccount: rankedWhale.owner_address,
          toUserAccount: METEORA_POOL_OWNER,
          toTokenAccount: "PoolAta11111111111111111111111111111111111",
          tokenAmount: 50000,
          mint: TARGET_MINT,
        },
      ],
    };

    const res = classifyWhaleTransaction(
      dummyTx,
      rankedWhale,
      TARGET_MINT,
      new Set([rankedWhale.owner_address]),
      0.057,
      9,
      93.2,
      new Set([METEORA_POOL_OWNER]),
      1000
    );

    expect(res).not.toBeNull();
    // Destination is a pool, so childCandidate MUST be null
    expect(res?.childCandidate).toBeNull();
    expect(res?.event.event_type).not.toBe("WHALE_SPLIT");
  });
});

describe("Volume Threshold & Accurate USD Value Filtering", () => {
  const rankedWhale: WhaleRow = {
    ata_address: "WhaleAta1111111111111111111111111111111111",
    owner_address: "WhaleOwner1111111111111111111111111111111",
    rank: 7,
    tag: "WHALE",
    raw_balance: "10000000000000",
    ui_balance: 10000000,
    last_signature: null,
    updated_at: Date.now(),
  };

  it("correctly identifies a swap with direct USDC and uses exact stable amount as actualUsdValue", () => {
    // 14,827.5 1WIN sold for 850.00 USDC
    const tx: HeliusTransaction = {
      signature: "sigSell850",
      timestamp: Math.floor(Date.now() / 1000),
      tokenTransfers: [
        {
          fromUserAccount: rankedWhale.owner_address,
          toUserAccount: METEORA_POOL_OWNER,
          tokenAmount: 14827.5,
          mint: TARGET_MINT,
        },
        {
          fromUserAccount: METEORA_POOL_OWNER,
          toUserAccount: rankedWhale.owner_address,
          tokenAmount: 850.0,
          mint: USDC_MINT,
        },
      ],
    };

    const res = classifyWhaleTransaction(
      tx,
      rankedWhale,
      TARGET_MINT,
      new Set([rankedWhale.owner_address]),
      0.0688, // Stale token price that would overestimate to $1020
      9,
      93.2,
      new Set([METEORA_POOL_OWNER]),
      1000
    );

    expect(res).not.toBeNull();
    expect(res?.event.event_type).toBe("DEX_SELL");
    // Crucial: actualUsdValue must be 850.00 (the exact USDC amount received), NOT 1020.13
    expect(res?.actualUsdValue).toBe(850.0);
    expect(res?.event.usd_or_sol_value).toBe("$850.00 USDC");

    // Volume check logic: 850 is strictly below 1000 minUsd
    const minUsd = 1000;
    const meetsVolume = res!.actualUsdValue >= minUsd || res!.isHighPriorityCex;
    expect(meetsVolume).toBe(false);
  });

  it("correctly accepts a swap with direct USDC above $1000", () => {
    // 25,000 1WIN sold for 1425.00 USDC
    const tx: HeliusTransaction = {
      signature: "sigSell1425",
      timestamp: Math.floor(Date.now() / 1000),
      tokenTransfers: [
        {
          fromUserAccount: rankedWhale.owner_address,
          toUserAccount: METEORA_POOL_OWNER,
          tokenAmount: 25000,
          mint: TARGET_MINT,
        },
        {
          fromUserAccount: METEORA_POOL_OWNER,
          toUserAccount: rankedWhale.owner_address,
          tokenAmount: 1425.0,
          mint: USDC_MINT,
        },
      ],
    };

    const res = classifyWhaleTransaction(
      tx,
      rankedWhale,
      TARGET_MINT,
      new Set([rankedWhale.owner_address]),
      0.057,
      9,
      93.2,
      new Set([METEORA_POOL_OWNER]),
      1000
    );

    expect(res).not.toBeNull();
    expect(res?.actualUsdValue).toBe(1425.0);
    const minUsd = 1000;
    const meetsVolume = res!.actualUsdValue >= minUsd || res!.isHighPriorityCex;
    expect(meetsVolume).toBe(true);
  });

  it("does not qualify a micro transfer ($35.85) as WHALE_SPLIT or pass volume filter", () => {
    const tx: HeliusTransaction = {
      signature: "sigSplit35",
      timestamp: Math.floor(Date.now() / 1000),
      tokenTransfers: [
        {
          fromUserAccount: rankedWhale.owner_address,
          toUserAccount: "RandomRecipient11111111111111111111111111",
          toTokenAccount: "RandomAta1111111111111111111111111111111111",
          tokenAmount: 625.37,
          mint: TARGET_MINT,
        },
      ],
    };

    const res = classifyWhaleTransaction(
      tx,
      rankedWhale,
      TARGET_MINT,
      new Set([rankedWhale.owner_address]),
      0.057, // 625.37 * 0.057 = $35.65
      9,
      93.2,
      new Set(),
      1000 // minAlertUsd = 1000
    );

    expect(res).not.toBeNull();
    // Because 35.65 < 1000, it must NOT create a childCandidate!
    expect(res?.childCandidate).toBeNull();
    expect(res?.event.event_type).toBe("TRANSFER_OUT");
    expect(res?.actualUsdValue).toBeLessThan(100);

    const minUsd = 1000;
    const meetsVolume = res!.actualUsdValue >= minUsd || res!.isHighPriorityCex;
    expect(meetsVolume).toBe(false);
  });

  it("qualifies a genuine whale split (>= $1000) as WHALE_SPLIT and creates childCandidate", () => {
    const tx: HeliusTransaction = {
      signature: "sigSplitLarge",
      timestamp: Math.floor(Date.now() / 1000),
      tokenTransfers: [
        {
          fromUserAccount: rankedWhale.owner_address,
          toUserAccount: "RealChildWallet1111111111111111111111111111",
          toTokenAccount: "RealChildAta111111111111111111111111111111111",
          tokenAmount: 50000, // 50,000 * 0.057 = $2,850
          mint: TARGET_MINT,
        },
      ],
    };

    const res = classifyWhaleTransaction(
      tx,
      rankedWhale,
      TARGET_MINT,
      new Set([rankedWhale.owner_address]),
      0.057,
      9,
      93.2,
      new Set(),
      1000
    );

    expect(res).not.toBeNull();
    expect(res?.event.event_type).toBe("WHALE_SPLIT");
    expect(res?.childCandidate).not.toBeNull();
    expect(res?.childCandidate?.tag).toBe("CHILD_OF_RANK_7");
    expect(res?.actualUsdValue).toBe(2850.0);

    const minUsd = 1000;
    const meetsVolume = res!.actualUsdValue >= minUsd || res!.isHighPriorityCex;
    expect(meetsVolume).toBe(true);
  });
});

describe("In-Memory Diffing Roster Sync (Zero Redundant Writes)", () => {
  function createMockD1(): { db: any; executedQueries: string[] } {
    const executedQueries: string[] = [];
    const db = {
      prepare(query: string) {
        return {
          bind(...args: any[]) {
            return {
              query,
              args,
            };
          },
        };
      },
      async batch(statements: any[]) {
        for (const s of statements) {
          executedQueries.push(s.query);
        }
      },
    };
    return { db, executedQueries };
  }

  it("performs ZERO writes when top roster has not changed", async () => {
    const { db, executedQueries } = createMockD1();

    const existingWhales: WhaleRow[] = [
      {
        ata_address: "ATA1",
        owner_address: "Owner1",
        rank: 1,
        tag: "WHALE",
        raw_balance: "1000000",
        ui_balance: 1000,
        last_signature: null,
        updated_at: 100,
      },
      {
        ata_address: "ATA2",
        owner_address: "Owner2",
        rank: 2,
        tag: "WHALE",
        raw_balance: "500000",
        ui_balance: 500,
        last_signature: null,
        updated_at: 100,
      },
    ];

    const roster = [
      {
        ata_address: "ATA1",
        owner_address: "Owner1",
        rank: 1,
        tag: "WHALE",
        raw_balance: "1000000",
        ui_balance: 1000,
      },
      {
        ata_address: "ATA2",
        owner_address: "Owner2",
        rank: 2,
        tag: "WHALE",
        raw_balance: "500000",
        ui_balance: 500,
      },
    ];

    const { upsertTopWhalesRoster } = await import("../src/db");
    const res = await upsertTopWhalesRoster(db, roster, existingWhales, new Set());
    expect(res.inserted).toBe(0);
    expect(res.updated).toBe(0);
    expect(res.deleted).toBe(0);
    expect(executedQueries.length).toBe(0);
  });

  it("updates only changed ranks and deletes pools from whales table", async () => {
    const { db, executedQueries } = createMockD1();

    const existingWhales: WhaleRow[] = [
      {
        ata_address: "ATA1",
        owner_address: "Owner1",
        rank: 1,
        tag: "WHALE",
        raw_balance: "1000000",
        ui_balance: 1000,
        last_signature: null,
        updated_at: 100,
      },
      {
        ata_address: "PoolATA",
        owner_address: "PoolOwner",
        rank: 22,
        tag: "LP_POOL",
        raw_balance: "500000",
        ui_balance: 500,
        last_signature: null,
        updated_at: 100,
      },
    ];

    const roster = [
      {
        ata_address: "ATA1",
        owner_address: "Owner1",
        rank: 2, // rank changed from 1 to 2
        tag: "WHALE",
        raw_balance: "1000000",
        ui_balance: 1000,
      },
      {
        ata_address: "ATA_NEW",
        owner_address: "Owner_NEW",
        rank: 1, // new rank 1
        tag: "WHALE",
        raw_balance: "2000000",
        ui_balance: 2000,
      },
    ];

    const { upsertTopWhalesRoster } = await import("../src/db");
    const res = await upsertTopWhalesRoster(
      db,
      roster,
      existingWhales,
      new Set(["PoolOwner", "PoolATA"])
    );
    expect(res.inserted).toBe(1); // ATA_NEW inserted
    expect(res.updated).toBe(1); // ATA1 rank updated from 1 to 2
    expect(res.deleted).toBe(1); // PoolATA deleted from whales
    expect(executedQueries.length).toBe(3);
    // updatedWhales returned directly in memory without D1 SELECT
    expect(res.updatedWhales.length).toBe(2);
    expect(res.updatedWhales[0].ata_address).toBe("ATA_NEW");
    expect(res.updatedWhales[0].rank).toBe(1);
    expect(res.updatedWhales[1].ata_address).toBe("ATA1");
    expect(res.updatedWhales[1].rank).toBe(2);
  });

  it("preserves existing.raw_balance and existing.ui_balance for existing whales to prevent race conditions", async () => {
    const { db } = createMockD1();

    const existingWhales: WhaleRow[] = [
      {
        ata_address: "ATA1",
        owner_address: "Owner1",
        rank: 1,
        tag: "WHALE",
        raw_balance: "1000000000",
        ui_balance: 1000,
        last_signature: "sig123",
        updated_at: 100,
      },
    ];

    // Roster scanned 2 seconds later has different balance (e.g. 900000000)
    const roster = [
      {
        ata_address: "ATA1",
        owner_address: "Owner1",
        rank: 2, // rank changed
        tag: "WHALE",
        raw_balance: "900000000", // New on-chain balance
        ui_balance: 900,
      },
    ];

    const { upsertTopWhalesRoster } = await import("../src/db");
    const res = await upsertTopWhalesRoster(db, roster, existingWhales, new Set());

    const updated = res.updatedWhales.find((w) => w.ata_address === "ATA1");
    expect(updated).toBeDefined();
    expect(updated?.rank).toBe(2);
    // Crucial: raw_balance and ui_balance MUST be preserved from existing, NOT overwritten by roster!
    expect(updated?.raw_balance).toBe("1000000000");
    expect(updated?.ui_balance).toBe(1000);
    expect(updated?.last_signature).toBe("sig123");
  });

  it("constructs updatedWhales with surviving children and demoted custom tags", async () => {
    const { db } = createMockD1();

    const existingWhales: WhaleRow[] = [
      {
        ata_address: "ATA_TREASURY",
        owner_address: "OwnerTreasury",
        rank: 99,
        tag: "TREASURY",
        raw_balance: "500000000",
        ui_balance: 500,
        last_signature: "sigTreasury",
        updated_at: 100,
      },
      {
        ata_address: "ATA_CHILD",
        owner_address: "OwnerChild",
        rank: null,
        tag: "CHILD_OF_RANK_1",
        raw_balance: "300000000",
        ui_balance: 300,
        last_signature: "sigChild",
        updated_at: 100,
      },
      {
        ata_address: "ATA_DROPPED_WHALE",
        owner_address: "OwnerDropped",
        rank: 100,
        tag: "WHALE",
        raw_balance: "100000000",
        ui_balance: 100,
        last_signature: null,
        updated_at: 100,
      },
    ];

    // Roster no longer includes ATA_TREASURY or ATA_DROPPED_WHALE
    const roster = [
      {
        ata_address: "ATA_TOP1",
        owner_address: "OwnerTop1",
        rank: 1,
        tag: "WHALE",
        raw_balance: "1000000000",
        ui_balance: 1000,
      },
    ];

    const { upsertTopWhalesRoster } = await import("../src/db");
    const res = await upsertTopWhalesRoster(
      db,
      roster,
      existingWhales,
      new Set(),
      100000000n // minChildRawBalance
    );

    // ATA_DROPPED_WHALE should be deleted
    // ATA_TREASURY should be demoted to rank: null (not deleted)
    // ATA_CHILD should survive (balance >= minChildRawBalance)
    // ATA_TOP1 should be rank 1
    expect(res.deleted).toBe(1);
    expect(res.updatedWhales.length).toBe(3);

    const top1 = res.updatedWhales.find((w) => w.ata_address === "ATA_TOP1");
    expect(top1?.rank).toBe(1);

    const treasury = res.updatedWhales.find((w) => w.ata_address === "ATA_TREASURY");
    expect(treasury?.rank).toBeNull();
    expect(treasury?.tag).toBe("TREASURY");
    expect(treasury?.last_signature).toBe("sigTreasury");

    const child = res.updatedWhales.find((w) => w.ata_address === "ATA_CHILD");
    expect(child?.rank).toBeNull();
    expect(child?.tag).toBe("CHILD_OF_RANK_1");
  });
});

describe("D1 Query Optimization and In-Memory Sorting", () => {
  it("loadTrackedWhales queries without ORDER BY and sorts in memory", async () => {
    let capturedQuery = "";
    const mockDb = {
      prepare(query: string) {
        capturedQuery = query;
        return {
          async all() {
            return {
              results: [
                {
                  ata_address: "UNRANKED_SMALL",
                  owner_address: "O1",
                  rank: null,
                  tag: "CHILD_OF_RANK_1",
                  raw_balance: "100",
                  ui_balance: 10,
                  last_signature: null,
                  updated_at: 1,
                },
                {
                  ata_address: "RANK_2",
                  owner_address: "O2",
                  rank: 2,
                  tag: "WHALE",
                  raw_balance: "2000",
                  ui_balance: 200,
                  last_signature: null,
                  updated_at: 1,
                },
                {
                  ata_address: "UNRANKED_LARGE",
                  owner_address: "O3",
                  rank: null,
                  tag: "TREASURY",
                  raw_balance: "5000",
                  ui_balance: 500,
                  last_signature: null,
                  updated_at: 1,
                },
                {
                  ata_address: "RANK_1",
                  owner_address: "O4",
                  rank: 1,
                  tag: "WHALE",
                  raw_balance: "3000",
                  ui_balance: 300,
                  last_signature: null,
                  updated_at: 1,
                },
              ],
            };
          },
        };
      },
    };

    const { loadTrackedWhales } = await import("../src/db");
    const loaded = await loadTrackedWhales(mockDb as any);

    // SQL must not contain ORDER BY
    expect(capturedQuery.toUpperCase()).not.toContain("ORDER BY");

    // In-memory sorting: ranked first (1, 2), then unranked by ui_balance desc (500, 10)
    expect(loaded.map((w) => w.ata_address)).toEqual([
      "RANK_1",
      "RANK_2",
      "UNRANKED_LARGE",
      "UNRANKED_SMALL",
    ]);
  });
});
