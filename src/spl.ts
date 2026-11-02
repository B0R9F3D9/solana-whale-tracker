// SPL Token Binary parsing & Base58 encoding utilities (Optimized)

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/**
 * Encodes a byte array (32-byte public key) into a Base58 string (Solana format).
 * Zero external dependencies, pure Web API compatible.
 */
function encodeBase58(source: Uint8Array): string {
  if (source.length === 0) return "";
  const digits = [0];

  for (let i = 0; i < source.length; i++) {
    let carry = source[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }

  let str = "";
  for (let i = 0; i < source.length && source[i] === 0; i++) {
    str += "1";
  }
  for (let i = digits.length - 1; i >= 0; i--) {
    str += ALPHABET[digits[i]!]!;
  }
  return str;
}

/**
 * Converts a Base64 string to a Uint8Array
 */
function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Extracts ONLY amount from a standard 165-byte SPL Token Account (Phase A)
 */
export function extractTokenAmount(base64Data: string): bigint {
  try {
    const bytes = base64ToUint8Array(base64Data);
    if (bytes.length < 72) return 0n;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return view.getBigUint64(64, true);
  } catch {
    return 0n;
  }
}

/**
 * High-performance sliced token account extraction (Phase C):
 * Reads raw 40-byte slice (owner bytes [0..32] + amount u64 [32..40]).
 * DOES NOT call encodeBase58 here to save 99% CPU time on 50k+ accounts.
 */
export function extractSlicedAmount(
  base64Data: string
): { bytes: Uint8Array; amount: bigint } | null {
  try {
    const bytes = base64ToUint8Array(base64Data);
    if (bytes.length < 40) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const amount = view.getBigUint64(32, true);
    return { bytes, amount };
  } catch {
    return null;
  }
}

/**
 * Decodes the 32-byte owner pubkey into Base58 string ONLY for the final top holders.
 */
export function decodeOwnerFromSlice(bytes: Uint8Array): string {
  return encodeBase58(bytes.subarray(0, 32));
}
