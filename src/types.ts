export interface Env {
  DB: D1Database;
  HELIUS_API_KEY: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  TOKEN_MINT?: string;
  TOKEN_DECIMALS?: string;
  TOKEN_SYMBOL?: string;
  ADMIN_SECRET?: string;
  TRACKED_TOP_COUNT?: string;
  MIN_ALERT_TOKEN_AMOUNT?: string;
  MIN_ALERT_USD_VALUE?: string;
}

export interface WhaleRow {
  ata_address: string;
  owner_address: string;
  rank: number | null;
  tag: string;
  raw_balance: string; // BigInt serialized as string
  ui_balance: number;
  last_signature: string | null;
  updated_at: number;
}

export interface WhaleEvent {
  id?: number;
  signature: string;
  block_time: number;
  owner_address: string;
  rank: number | null;
  tag: string | null;
  event_type: "DEX_BUY" | "DEX_SELL" | "TRANSFER_OUT" | "TRANSFER_IN" | "WHALE_SPLIT";
  token_delta: number;
  usd_or_sol_value?: string;
  counterparty?: string;
}

export interface ChildWalletCandidate {
  destAta: string;
  destOwner: string;
  tag: string;
  initialRawBalance: string;
  initialUiBalance: number;
  lastSignature: string;
}

interface HeliusTokenTransfer {
  fromUserAccount?: string;
  toUserAccount?: string;
  fromTokenAccount?: string;
  toTokenAccount?: string;
  tokenAmount: number;
  mint: string;
  tokenStandard?: string;
}

interface HeliusNativeTransfer {
  fromUserAccount?: string;
  toUserAccount?: string;
  amount: number; // in lamports
}

export interface HeliusTransaction {
  description?: string;
  type?: string;
  source?: string;
  fee?: number;
  feePayer?: string;
  signature: string;
  slot?: number;
  timestamp: number;
  nativeTransfers?: HeliusNativeTransfer[];
  tokenTransfers?: HeliusTokenTransfer[];
  events?: Record<string, any>;
}
