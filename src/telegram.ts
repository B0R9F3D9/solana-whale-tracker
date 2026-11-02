// Telegram Alert Sender & Formatter

import type { WhaleEvent, ChildWalletCandidate } from "./types";

function shortAddr(addr: string): string {
  if (!addr || addr.length < 10) return addr;
  return `${addr.slice(0, 4)}...${addr.slice(-4)}`;
}

export function formatTelegramAlert(
  event: WhaleEvent,
  tokenSymbol: string,
  isHighPriorityCex: boolean,
  childCandidate: ChildWalletCandidate | null
): string {
  let title = "";
  switch (event.event_type) {
    case "DEX_BUY":
      title = `🟢 📈 <b>${tokenSymbol} WHALE DEX BUY</b>`;
      break;
    case "DEX_SELL":
      title = `🔴 📉 <b>${tokenSymbol} WHALE DEX SELL</b>`;
      break;
    case "WHALE_SPLIT":
      title = `⚠️ 🔀 <b>${tokenSymbol} WHALE SPLIT / PRE-DUMP TRANSFER</b>`;
      break;
    case "TRANSFER_OUT":
      title = `📤 <b>${tokenSymbol} WHALE TRANSFER OUT</b>`;
      break;
    case "TRANSFER_IN":
      title = `📥 <b>${tokenSymbol} WHALE TRANSFER IN</b>`;
      break;
  }

  if (isHighPriorityCex) {
    title = `🚨 🏦 <b>HIGH PRIORITY: CEX / TREASURY MOVEMENT</b>\n${title}`;
  }

  const rankStr = event.rank ? `#${event.rank}` : "UNRANKED";
  const tagStr = event.tag ? `[${event.tag}]` : "[WHALE]";
  const amountStr = Math.abs(event.token_delta).toLocaleString(undefined, {
    maximumFractionDigits: 2,
  });

  const lines = [
    title,
    "",
    `👤 <b>Whale:</b> Rank <b>${rankStr}</b> <code>${tagStr}</code>`,
    `👛 <b>Address:</b> <a href="https://solscan.io/account/${event.owner_address}">${shortAddr(event.owner_address)}</a>`,
    `💎 <b>Amount:</b> <b>${amountStr} ${tokenSymbol}</b>`,
  ];

  if (event.usd_or_sol_value) {
    lines.push(`💰 <b>Trade Value:</b> ~${event.usd_or_sol_value}`);
  }

  if (event.counterparty) {
    lines.push(
      `🎯 <b>Counterparty:</b> <a href="https://solscan.io/account/${event.counterparty}">${shortAddr(event.counterparty)}</a>`
    );
  }

  if (childCandidate) {
    lines.push(
      `⚡ <b>Anti-Sybil Notice:</b> Recipient auto-tracked as <code>${childCandidate.tag}</code>`
    );
  }

  lines.push(
    "",
    `🔗 <a href="https://solscan.io/tx/${event.signature}">View Transaction on Solscan</a>`
  );

  return lines.join("\n");
}

export function formatChannelRulesMessage(env: {
  TOKEN_MINT?: string;
  TOKEN_SYMBOL?: string;
  TRACKED_TOP_COUNT?: string;
  MIN_ALERT_TOKEN_AMOUNT?: string;
  MIN_ALERT_USD_VALUE?: string;
}): string {
  const symbol = env.TOKEN_SYMBOL || "1WIN";
  const mint = env.TOKEN_MINT || "FjPKUGnF5zBpdEv18gT8FJCtxh3MKrFkoeYekgYr1win";
  const topCount = env.TRACKED_TOP_COUNT || "100";
  const minTokens = Number(env.MIN_ALERT_TOKEN_AMOUNT || "2000").toLocaleString();
  const minUsd = env.MIN_ALERT_USD_VALUE || "50";

  return [
    `📌 <b>${symbol} WHALE TRACKER | НАСТРОЙКИ И ПРАВИЛА МОНИТОРИНГА</b>`,
    "",
    `🤖 Бот ведет непрерывный ончейн-мониторинг действий крупнейших держателей монеты <b>${symbol}</b> на блокчейне Solana в режиме реального времени.`,
    "",
    `📋 <b>Параметры и фильтры бота:</b>`,
    `• 🪙 <b>Токен:</b> <code>${symbol}</code>`,
    `• 📜 <b>Минт:</b> <code>${mint}</code>`,
    `• 🎯 <b>Выборка:</b> <b>Топ-${topCount} крупнейших холдеров</b> по балансу`,
    `• ⚡ <b>Anti-Sybil трекинг:</b> Автоматический захват и отслеживание дочерних кошельков при сплитах (переводах на новые адреса)`,
    `• 🔍 <b>Порог фильтрации объема:</b> от <b>${minTokens} ${symbol}</b> (или от <b>$${minUsd}</b> эквивалента)`,
    `• ⏱ <b>Частота сканирования:</b> Каждую <b>1 минуту</b> (Cloudflare Workers + Helius)`,
    "",
    `🔔 <b>Отслеживаемые типы транзакций:</b>`,
    `🟢 <b>DEX BUY</b> — Крупные покупки на биржах (Raydium, Jupiter, Meteora)`,
    `🔴 <b>DEX SELL</b> — Крупные продажи и сбросы токенов китами`,
    `⚠️ <b>WHALE SPLIT</b> — Вывод на свежие адреса (подготовка к дампу)`,
    `🚨 <b>CEX / TREASURY</b> — Движения казначейства и биржевых маркет-мейкеров`,
    "",
    `🔇 <b>Фильтрация шума:</b>`,
    `Мелкие розничные свопы и пылевые переводы автоматически отсекаются. Баланс пула ликвидности актуализируется в тихом режиме без спама в канал.`,
    "",
    `🔗 <i>В каждом уведомлении прикреплены прямые ссылки на транзакцию и кошелек в Solscan.</i>`,
  ].join("\n");
}

export interface TelegramSendResult {
  success: boolean;
  status?: number;
  responseText?: string;
  error?: string;
  messageId?: number;
}

export async function sendTelegramAlert(
  botToken: string | undefined,
  chatId: string | undefined,
  messageHtml: string
): Promise<TelegramSendResult> {
  if (!botToken || !chatId) {
    const errorMsg = `Bot token or chat ID is missing (hasToken: ${Boolean(botToken)}, hasChatId: ${Boolean(chatId)})`;
    console.warn(`[Telegram] ${errorMsg}`);
    return { success: false, error: errorMsg };
  }

  // Remove potential trailing/leading whitespace or quotes from secrets
  const cleanToken = botToken.trim().replace(/^["']|["']$/g, "");
  const cleanChatId = chatId.trim().replace(/^["']|["']$/g, "");

  try {
    const url = `https://api.telegram.org/bot${cleanToken}/sendMessage`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: cleanChatId,
        text: messageHtml,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });

    const responseText = await res.text();

    if (!res.ok) {
      console.warn(`[Telegram] HTTP error ${res.status}: ${responseText}`);
      return { success: false, status: res.status, responseText };
    }

    let messageId: number | undefined;
    try {
      const parsed: any = JSON.parse(responseText);
      if (parsed.ok && parsed.result?.message_id) {
        messageId = parsed.result.message_id;
      }
    } catch {
      // ignore parse error
    }

    return { success: true, status: res.status, responseText, messageId };
  } catch (err: any) {
    console.warn("[Telegram] Failed to send message:", err);
    return { success: false, error: err.message || String(err) };
  }
}

export async function pinTelegramMessage(
  botToken: string | undefined,
  chatId: string | undefined,
  messageId: number
): Promise<{ success: boolean; responseText?: string }> {
  if (!botToken || !chatId) return { success: false, responseText: "Missing credentials" };

  const cleanToken = botToken.trim().replace(/^["']|["']$/g, "");
  const cleanChatId = chatId.trim().replace(/^["']|["']$/g, "");

  try {
    const url = `https://api.telegram.org/bot${cleanToken}/pinChatMessage`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: cleanChatId,
        message_id: messageId,
        disable_notification: false,
      }),
    });

    const text = await res.text();
    return { success: res.ok, responseText: text };
  } catch (err: any) {
    return { success: false, responseText: err.message || String(err) };
  }
}
