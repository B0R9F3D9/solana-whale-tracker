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

export interface TelegramSendResult {
  success: boolean;
  status?: number;
  responseText?: string;
  error?: string;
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

    return { success: true, status: res.status, responseText };
  } catch (err: any) {
    console.warn("[Telegram] Failed to send message:", err);
    return { success: false, error: err.message || String(err) };
  }
}
