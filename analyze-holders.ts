import { parseArgs } from "util";

// Known token addresses for deposit tracking
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

interface CliOptions {
  mint: string;
  apiKey: string;
  top: number;
  maxPages: number;
  outDir: string;
}

function parseCli(): CliOptions {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      "api-key": { type: "string", short: "k" },
      top: { type: "string", short: "t", default: "100" },
      pages: { type: "string", short: "p", default: "15" },
      out: { type: "string", short: "o", default: "." },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const mint = positionals[0] || "";
  const apiKey = values["api-key"] || Bun.env.HELIUS_API_KEY || "";
  const top = parseInt(values.top || "100", 10) || 100;
  const maxPages = parseInt(values.pages || "15", 10) || 15;
  const outDir = values.out || ".";

  if (!mint) {
    console.error("❌ Ошибка: Не указан mint-адрес токена.");
    printHelp();
    process.exit(1);
  }

  if (!apiKey) {
    console.error(
      "❌ Ошибка: Не указан Helius API ключ. Задайте HELIUS_API_KEY в .env или передайте через --api-key."
    );
    printHelp();
    process.exit(1);
  }

  return { mint, apiKey, top, maxPages, outDir };
}

function printHelp() {
  console.log(`
Solana Top Holders & Sybil/Cabal Forensics Analyzer (Bun + TypeScript)

Использование:
  bun run analyze-holders.ts <MINT_ADDRESS> [опции]

Опции:
  -k, --api-key <KEY>   Ключ Helius API (или через HELIUS_API_KEY в .env)
  -t, --top <N>         Количество анализируемых топ-холдеров (по умолчанию: 100)
  -p, --pages <N>       Максимальное число страниц DAS API для поиска (по 1000 на стр, по умолчанию: 15)
  -o, --out <DIR>       Папка для сохранения отчетов (по умолчанию: текущая)
  -h, --help            Показать эту справку

Пример:
  HELIUS_API_KEY=your_key bun run analyze-holders.ts DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class SolanaForensics {
  private rpcUrl: string;
  private enhancedTxUrl: string;

  constructor(private apiKey: string) {
    this.rpcUrl = `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
    this.enhancedTxUrl = `https://api.helius.xyz/v0/transactions?api-key=${apiKey}`;
  }

  async rpcCall<T>(method: string, params: any, retries = 4): Promise<T> {
    for (let i = 0; i < retries; i++) {
      try {
        const res = await fetch(this.rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "forensics", method, params }),
        });

        if (res.status === 429) {
          const waitTime = 1200 * (i + 1);
          console.warn(`\n[RPC 429] Rate limit hit on ${method}. Waiting ${waitTime}ms...`);
          await sleep(waitTime);
          continue;
        }

        if (!res.ok) {
          throw new Error(`HTTP error ${res.status}: ${await res.text()}`);
        }

        const data: any = await res.json();
        if (data.error) {
          if (data.error.code === 429 || data.error.message?.includes("rate limit")) {
            await sleep(1200 * (i + 1));
            continue;
          }
          throw new Error(`RPC Error (${method}): ${JSON.stringify(data.error)}`);
        }

        return data.result as T;
      } catch (err: any) {
        if (i === retries - 1) throw err;
        await sleep(1000 * (i + 1));
      }
    }
    throw new Error(`Max retries reached for RPC call: ${method}`);
  }

  // 1. Получаем decimals и supply токена
  async getTokenSupplyInfo(mint: string) {
    const res = await this.rpcCall<{
      value: { amount: string; decimals: number; uiAmount: number };
    }>("getTokenSupply", [mint]);
    return res.value;
  }

  // 2. Получаем аккаунты холдеров через DAS API getTokenAccounts
  async getTopHolders(
    mint: string,
    decimals: number,
    totalSupplyUi: number,
    topN: number,
    maxPages: number
  ) {
    console.log(
      `[1/5] Сбор токен-аккаунтов через Helius DAS API (до ${maxPages} страниц по 1000 аккаунтов)...`
    );
    let page = 1;
    const ownerMap = new Map<string, { owner: string; ata: string; rawAmount: bigint }>();

    while (page <= maxPages) {
      process.stdout.write(`\r   -> Чтение страницы ${page}/${maxPages}... `);
      const res = await this.rpcCall<{
        total?: number;
        token_accounts: Array<{ address: string; owner: string; amount: number | string }>;
      }>("getTokenAccounts", {
        mint,
        page,
        limit: 1000,
      });

      if (!res.token_accounts || res.token_accounts.length === 0) {
        process.stdout.write(`(пустая страница, сбор завершен)\n`);
        break;
      }

      for (const acc of res.token_accounts) {
        const amt = BigInt(acc.amount);
        if (amt === 0n) continue;
        const existing = ownerMap.get(acc.owner);
        if (existing) {
          existing.rawAmount += amt;
        } else {
          ownerMap.set(acc.owner, { owner: acc.owner, ata: acc.address, rawAmount: amt });
        }
      }

      if (res.token_accounts.length < 1000) {
        process.stdout.write(
          `(достигнут конец списка, всего найдено уникальных владельцев: ${ownerMap.size})\n`
        );
        break;
      }
      page++;
      await sleep(350); // Уважение DAS rate-limits
    }

    if (page > maxPages) {
      console.log(
        `\n   -> Достигнут лимит страниц (${maxPages}). Всего уникальных владельцев собрано: ${ownerMap.size}`
      );
    }

    const sorted = Array.from(ownerMap.values())
      .sort((a, b) => (b.rawAmount > a.rawAmount ? 1 : b.rawAmount < a.rawAmount ? -1 : 0))
      .slice(0, topN);

    return sorted.map((h, idx) => {
      const uiAmount = Number(h.rawAmount) / Math.pow(10, decimals);
      return {
        rank: idx + 1,
        owner: h.owner,
        ata: h.ata,
        rawAmount: h.rawAmount.toString(),
        uiAmount,
        supplyPct: totalSupplyUi > 0 ? +((uiAmount / totalSupplyUi) * 100).toFixed(4) : 0,
      };
    });
  }

  // 3. Баланс SOL (чанками до 100 за 1 RPC-вызов)
  async getSolBalances(owners: string[]): Promise<Map<string, number>> {
    console.log(`[2/5] Проверка нативных балансов SOL у топ-${owners.length} кошельков...`);
    const map = new Map<string, number>();
    const chunkSize = 100;

    for (let i = 0; i < owners.length; i += chunkSize) {
      const chunk = owners.slice(i, i + chunkSize);
      const res = await this.rpcCall<{ value: Array<{ lamports: number } | null> }>(
        "getMultipleAccounts",
        [chunk, { encoding: "base64" }]
      );
      chunk.forEach((owner, idx) => {
        const lamports = res.value[idx]?.lamports ?? 0;
        map.set(owner, +(lamports / 1e9).toFixed(4));
      });
    }
    return map;
  }

  // 4. Двойной сбор сигнатур: по Owner и по ATA
  async getWalletSignatures(owner: string, ata: string) {
    const [ownerSigsRes, ataSigsRes] = await Promise.all([
      this.rpcCall<Array<{ signature: string; blockTime: number | null; err: any }>>(
        "getSignaturesForAddress",
        [owner, { limit: 1000 }]
      ).catch(() => []),
      this.rpcCall<Array<{ signature: string; blockTime: number | null; err: any }>>(
        "getSignaturesForAddress",
        [ata, { limit: 100 }]
      ).catch(() => []),
    ]);

    const validOwnerSigs = (ownerSigsRes || []).filter((s) => !s.err);
    const validAtaSigs = (ataSigsRes || []).filter((s) => !s.err);

    // В Solana getSignaturesForAddress возвращает от новых к старым.
    // Поэтому последний элемент - это самый старый (генезис).
    const oldestOwnerTx =
      validOwnerSigs.length > 0 ? validOwnerSigs[validOwnerSigs.length - 1] : null;
    const oldestAtaTx = validAtaSigs.length > 0 ? validAtaSigs[validAtaSigs.length - 1] : null;

    const sigsToParse = new Set<string>();
    if (oldestOwnerTx) sigsToParse.add(oldestOwnerTx.signature);
    if (oldestAtaTx) sigsToParse.add(oldestAtaTx.signature);

    // Первые (самые свежие) транзакции
    validOwnerSigs.slice(0, 10).forEach((s) => sigsToParse.add(s.signature));
    validAtaSigs.slice(0, 20).forEach((s) => sigsToParse.add(s.signature));

    // Определение времени первого появления
    const timestamps = [oldestOwnerTx?.blockTime, oldestAtaTx?.blockTime].filter(
      (t): t is number => typeof t === "number" && t > 0
    );
    const firstEverTimestamp = timestamps.length > 0 ? Math.min(...timestamps) : null;

    return {
      ownerTxCount: validOwnerSigs.length,
      ataTxCount: validAtaSigs.length,
      hasMoreOwnerTxs: validOwnerSigs.length >= 1000,
      firstEverTimestamp,
      firstOwnerSig: oldestOwnerTx?.signature ?? null,
      firstAtaSig: oldestAtaTx?.signature ?? null,
      sigsToParse: Array.from(sigsToParse),
    };
  }

  // 5. Декодирование транзакций через Helius Enhanced API (с авто-повторами при 429)
  async parseTransactionsBatch(signatures: string[]): Promise<Map<string, any>> {
    console.log(
      `[4/5] Декодирование ${signatures.length} уникальных транзакций через Enhanced API...`
    );
    const parsedMap = new Map<string, any>();
    const chunkSize = 100;

    for (let i = 0; i < signatures.length; i += chunkSize) {
      const chunk = signatures.slice(i, i + chunkSize);
      let retries = 4;
      let success = false;

      while (retries > 0 && !success) {
        try {
          const res = await fetch(this.enhancedTxUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ transactions: chunk }),
          });

          if (res.status === 429) {
            console.warn(`\n[Enhanced API 429] Лимит запросов. Ожидание 1.5 сек...`);
            await sleep(1500);
            retries--;
            continue;
          }

          if (!res.ok) {
            console.warn(`[Enhanced API] Ошибка батча ${i}: HTTP ${res.status}`);
            break;
          }

          const data: any = await res.json();
          if (Array.isArray(data)) {
            for (const tx of data) {
              if (tx?.signature) parsedMap.set(tx.signature, tx);
            }
          }
          success = true;
        } catch {
          retries--;
          await sleep(1000);
        }
      }

      process.stdout.write(
        `\r   -> Обработано транзакций: ${Math.min(i + chunkSize, signatures.length)}/${signatures.length}`
      );
      await sleep(550); // Соблюдаем лимит 2 RPS Enhanced API
    }
    console.log("");
    return parsedMap;
  }
}

async function main() {
  const options = parseCli();
  console.log(`================================================================`);
  console.log(`🔍 SOLANA TOP-HOLDERS & SYBIL FORENSICS ANALYZER`);
  console.log(`Токен (Mint): ${options.mint}`);
  console.log(`Глубина топа: ${options.top} холдеров | Макс. страниц DAS: ${options.maxPages}`);
  console.log(`================================================================\n`);

  const forensics = new SolanaForensics(options.apiKey);

  const supplyInfo = await forensics.getTokenSupplyInfo(options.mint);
  console.log(
    `Параметры токена: Decimals: ${supplyInfo.decimals} | Общий Supply: ${supplyInfo.uiAmount.toLocaleString()}\n`
  );

  const topHolders = await forensics.getTopHolders(
    options.mint,
    supplyInfo.decimals,
    supplyInfo.uiAmount,
    options.top,
    options.maxPages
  );

  const solBalances = await forensics.getSolBalances(topHolders.map((h) => h.owner));

  console.log(`[3/5] Сбор истории транзакций (Owner + ATA) для ${topHolders.length} холдеров...`);
  const walletSigData = new Map<
    string,
    Awaited<ReturnType<typeof forensics.getWalletSignatures>>
  >();
  const allSigsToParse = new Set<string>();

  // Батчи по 3 кошелька (6 RPC запросов в параллели)
  const batchSize = 3;
  for (let i = 0; i < topHolders.length; i += batchSize) {
    const chunk = topHolders.slice(i, i + batchSize);
    const results = await Promise.all(
      chunk.map((h) => forensics.getWalletSignatures(h.owner, h.ata))
    );
    chunk.forEach((h, idx) => {
      const sigData = results[idx]!;
      walletSigData.set(h.owner, sigData);
      sigData.sigsToParse.forEach((s) => allSigsToParse.add(s));
    });
    process.stdout.write(
      `\r   -> Просканировано кошельков: ${Math.min(i + batchSize, topHolders.length)}/${topHolders.length}`
    );
    await sleep(350);
  }
  console.log("");

  const parsedTxs = await forensics.parseTransactionsBatch(Array.from(allSigsToParse));

  console.log(`[5/5] Форензика, кластеризация и выявление связей...`);
  const funderClusters = new Map<string, number>();
  const tokenSenderClusters = new Map<string, number>();
  const feePayerClusters = new Map<string, number>();

  const analyzedHolders = topHolders.map((h) => {
    const sigInfo = walletSigData.get(h.owner)!;
    const solBalance = solBalances.get(h.owner) ?? 0;

    // 1. Определение первоначального спонсора газа (Initial SOL Funder)
    let initialFunder = "NONE_ZERO_TX";
    let initialFundingSol = 0;

    if (sigInfo.firstOwnerSig && parsedTxs.has(sigInfo.firstOwnerSig)) {
      const firstTx = parsedTxs.get(sigInfo.firstOwnerSig);
      const inboundSol = (firstTx.nativeTransfers || []).find(
        (t: any) => t.toUserAccount === h.owner && t.amount > 0
      );
      if (inboundSol) {
        initialFunder = inboundSol.fromUserAccount;
        initialFundingSol = +(inboundSol.amount / 1e9).toFixed(4);
      } else {
        initialFunder = firstTx.feePayer || "UNKNOWN";
      }
    } else if (sigInfo.firstAtaSig && parsedTxs.has(sigInfo.firstAtaSig)) {
      const firstAtaTx = parsedTxs.get(sigInfo.firstAtaSig);
      // Если у владельца 0 транзакций, спонсором создания ATA выступил feePayer этой транзакции
      initialFunder = `ATA_PUSHER:${firstAtaTx.feePayer || "UNKNOWN"}`;
    }

    // 2. Анализ входящих и исходящих потоков
    let dexBuyCount = 0;
    let dexSellCount = 0;
    const tokenInflowFrom = new Set<string>();
    const externalFeePayers = new Set<string>();
    let totalSolSpentOrDeposited = 0;
    let totalStableSpentOrDeposited = 0;

    for (const sig of sigInfo.sigsToParse) {
      const tx = parsedTxs.get(sig);
      if (!tx) continue;

      // Анализ движения токена mint
      const tokenMoves = (tx.tokenTransfers || []).filter((t: any) => t.mint === options.mint);
      for (const tm of tokenMoves) {
        const isReceiver = tm.toUserAccount === h.owner || tm.toTokenAccount === h.ata;
        const isSender = tm.fromUserAccount === h.owner || tm.fromTokenAccount === h.ata;

        if (isReceiver) {
          if (tx.type === "SWAP") {
            dexBuyCount++;
          } else {
            const sender = tm.fromUserAccount || tx.feePayer || "MINT_OR_AUTHORITY";
            tokenInflowFrom.add(sender);
          }
          if (tx.feePayer && tx.feePayer !== h.owner) {
            externalFeePayers.add(tx.feePayer);
          }
        } else if (isSender && tx.type === "SWAP") {
          dexSellCount++;
        }
      }

      // Анализ исходящих SOL перечислений (> 0.01 SOL) - возможный пресейл депозит или оплата
      for (const nt of tx.nativeTransfers || []) {
        if (nt.fromUserAccount === h.owner && nt.amount > 10_000_000) {
          totalSolSpentOrDeposited += nt.amount / 1e9;
        }
      }

      // Анализ стейблкоин переводов (USDC / USDT)
      const stableMoves = (tx.tokenTransfers || []).filter(
        (t: any) => t.mint === USDC_MINT || t.mint === USDT_MINT
      );
      for (const sm of stableMoves) {
        if (sm.fromUserAccount === h.owner) {
          totalStableSpentOrDeposited += Number(sm.tokenAmount || 0);
        }
      }
    }

    // 3. Классификация поведения кошелька
    const isFresh = sigInfo.ownerTxCount <= 5;
    let walletPattern = "ORGANIC_OR_MIXED";

    if (sigInfo.ownerTxCount === 0 && sigInfo.ataTxCount > 0) {
      walletPattern = "GHOST_PUSHED_ATA (0 транзакций у Owner, залит напрямую на ATA)";
    } else if (sigInfo.ownerTxCount === 0 && sigInfo.ataTxCount === 0) {
      walletPattern = "UNRESOLVED_INACTIVE";
    } else if (isFresh && dexBuyCount === 0) {
      walletPattern = "FRESH_ALLOCATION_HOLDER (свежий кошелек, получил без DEX)";
    } else if (isFresh && dexBuyCount > 0) {
      walletPattern = "FRESH_SNIPER_OR_BUYER (свежий кошелек, покупка с DEX)";
    }

    if (initialFunder !== "NONE_ZERO_TX") {
      funderClusters.set(initialFunder, (funderClusters.get(initialFunder) || 0) + 1);
    }
    tokenInflowFrom.forEach((sender) =>
      tokenSenderClusters.set(sender, (tokenSenderClusters.get(sender) || 0) + 1)
    );
    externalFeePayers.forEach((fp) =>
      feePayerClusters.set(fp, (feePayerClusters.get(fp) || 0) + 1)
    );

    return {
      rank: h.rank,
      owner: h.owner,
      ata: h.ata,
      uiAmount: +h.uiAmount.toFixed(2),
      supplyPct: h.supplyPct,
      solBalance,
      ownerTxCount: sigInfo.ownerTxCount,
      ataTxCount: sigInfo.ataTxCount,
      hasMoreOwnerTxs: sigInfo.hasMoreOwnerTxs,
      isFresh,
      walletPattern,
      firstSeenUtc: sigInfo.firstEverTimestamp
        ? new Date(sigInfo.firstEverTimestamp * 1000).toISOString()
        : null,
      initialFunder,
      initialFundingSol,
      tokenSenders: Array.from(tokenInflowFrom),
      externalFeePayers: Array.from(externalFeePayers),
      dexBuyCount,
      dexSellCount,
      totalSolOutflow: +totalSolSpentOrDeposited.toFixed(3),
      totalStableOutflow: +totalStableSpentOrDeposited.toFixed(2),
    };
  });

  const sortClusters = (m: Map<string, number>) =>
    Array.from(m.entries())
      .filter(([, count]) => count > 1)
      .sort((a, b) => b[1] - a[1])
      .map(([address, walletsCount]) => ({ address, walletsCount }));

  const summary = {
    mint: options.mint,
    analyzedAt: new Date().toISOString(),
    totalHoldersAnalyzed: analyzedHolders.length,
    topTotalSupplyPct: +analyzedHolders.reduce((s, h) => s + h.supplyPct, 0).toFixed(2),
    freshWalletsCount: analyzedHolders.filter((h) => h.isFresh).length,
    zeroOwnerTxGhostWallets: analyzedHolders.filter((h) => h.ownerTxCount === 0).length,
    sharedSolFunderClusters: sortClusters(funderClusters),
    sharedTokenSenderClusters: sortClusters(tokenSenderClusters),
    sharedExternalFeePayerClusters: sortClusters(feePayerClusters),
    holders: analyzedHolders,
  };

  const jsonPath = `${options.outDir}/holders_report.json`;
  const csvPath = `${options.outDir}/holders_summary.csv`;

  await Bun.write(jsonPath, JSON.stringify(summary, null, 2));

  // CSV
  const csvHeader =
    [
      "Rank",
      "Owner",
      "SupplyPct",
      "UI_Amount",
      "SOL_Bal",
      "OwnerTxCount",
      "ATA_TxCount",
      "IsFresh",
      "Pattern",
      "FirstSeenUTC",
      "InitialFunder",
      "TokenSenders",
      "ExternalFeePayers",
      "DEX_Buys",
      "SOL_Outflow",
      "Stable_Outflow",
    ].join(",") + "\n";

  const csvRows = analyzedHolders
    .map((h) =>
      [
        h.rank,
        h.owner,
        h.supplyPct,
        h.uiAmount,
        h.solBalance,
        h.ownerTxCount,
        h.ataTxCount,
        h.isFresh,
        `"${h.walletPattern.replace(/"/g, '""')}"`,
        h.firstSeenUtc || "",
        h.initialFunder,
        `"${h.tokenSenders.join("|")}"`,
        `"${h.externalFeePayers.join("|")}"`,
        h.dexBuyCount,
        h.totalSolOutflow,
        h.totalStableOutflow,
      ].join(",")
    )
    .join("\n");

  await Bun.write(csvPath, csvHeader + csvRows);

  // Итоговый вывод в терминал
  console.log(`\n================================================================`);
  console.log(`📊 ИТОГИ АНАЛИЗА:`);
  console.log(`Проанализировано холдеров: ${summary.totalHoldersAnalyzed}`);
  console.log(`Суммарная доля предложения у топа: ${summary.topTotalSupplyPct}%`);
  console.log(
    `Свежих кошельков (<= 5 транзакций): ${summary.freshWalletsCount} / ${summary.totalHoldersAnalyzed}`
  );
  console.log(`Кошельков-призраков (0 транзакций у Owner): ${summary.zeroOwnerTxGhostWallets}`);
  console.log(`================================================================`);

  if (summary.sharedSolFunderClusters.length > 0) {
    console.log(`\n⚠️  КЛАСТЕРЫ ОБЩИХ ДОНОРОВ ГАЗА (Shared SOL Funders):`);
    summary.sharedSolFunderClusters.slice(0, 5).forEach((c, idx) => {
      console.log(`   ${idx + 1}. ${c.address} -> запитал ${c.walletsCount} кошельков из топа`);
    });
  }

  if (summary.sharedTokenSenderClusters.length > 0) {
    console.log(`\n📦 КЛАСТЕРЫ РАЗДАТЧИКОВ ТОКЕНОВ (Shared Token Senders / Dispensers):`);
    summary.sharedTokenSenderClusters.slice(0, 5).forEach((c, idx) => {
      console.log(
        `   ${idx + 1}. ${c.address} -> отправил токен на ${c.walletsCount} кошельков из топа`
      );
    });
  }

  if (summary.sharedExternalFeePayerClusters.length > 0) {
    console.log(`\n⛽ КЛАСТЕРЫ ОПЛАТЫ КОМИССИЙ ИЗВНЕ (Centralized Fee Payers):`);
    summary.sharedExternalFeePayerClusters.slice(0, 5).forEach((c, idx) => {
      console.log(`   ${idx + 1}. ${c.address} -> оплатил комиссии за ${c.walletsCount} кошельков`);
    });
  }

  console.log(`\n✅ Отчеты успешно сохранены:`);
  console.log(`   📄 JSON: ${jsonPath}`);
  console.log(`   📊 CSV:  ${csvPath}\n`);
}

main().catch((err) => {
  console.error("\n❌ Фатальная ошибка при выполнении скрипта:", err);
  process.exit(1);
});
