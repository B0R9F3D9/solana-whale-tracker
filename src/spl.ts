// SPL Token Binary parsing & Base58 encoding utilities (High-Performance Zero-Allocation)

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/**
 * Static Base64 Lookup Table (initialized once at module load).
 * Avoids any per-call allocations.
 */
const B64_LUT = new Uint8Array(128);
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LUT[B64_CHARS.charCodeAt(i)] = i;
}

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
 * Zero-allocation u64 balance extraction directly from Base64 chars [42..53]
 * (corresponds to bytes [32..39] of the 40-byte dataSlice).
 * Avoids atob(), Uint8Array, and DataView on 50k+ accounts to stay under 10ms CPU limit.
 */
export function extractSlicedAmountFast(base64Data: string): bigint {
  if (base64Data.length < 54) return 0n;

  const v42 = B64_LUT[base64Data.charCodeAt(42)]!;
  const v43 = B64_LUT[base64Data.charCodeAt(43)]!;
  const v44 = B64_LUT[base64Data.charCodeAt(44)]!;
  const v45 = B64_LUT[base64Data.charCodeAt(45)]!;
  const v46 = B64_LUT[base64Data.charCodeAt(46)]!;
  const v47 = B64_LUT[base64Data.charCodeAt(47)]!;
  const v48 = B64_LUT[base64Data.charCodeAt(48)]!;
  const v49 = B64_LUT[base64Data.charCodeAt(49)]!;
  const v50 = B64_LUT[base64Data.charCodeAt(50)]!;
  const v51 = B64_LUT[base64Data.charCodeAt(51)]!;
  const v52 = B64_LUT[base64Data.charCodeAt(52)]!;
  const v53 = B64_LUT[base64Data.charCodeAt(53)]!;

  const b0 = ((v42 & 3) << 6) | v43;
  const b1 = (v44 << 2) | (v45 >> 4);
  const b2 = ((v45 & 15) << 4) | (v46 >> 2);
  const b3 = ((v46 & 3) << 6) | v47;

  const b4 = (v48 << 2) | (v49 >> 4);
  const b5 = ((v49 & 15) << 4) | (v50 >> 2);
  const b6 = ((v50 & 3) << 6) | v51;
  const b7 = (v52 << 2) | (v53 >> 4);

  const lo = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  const hi = (b4 | (b5 << 8) | (b6 << 16) | (b7 << 24)) >>> 0;

  if (hi === 0 && lo === 0) return 0n;
  return (BigInt(hi) << 32n) | BigInt(lo);
}

/**
 * Decodes the 32-byte owner pubkey from the first 44 Base64 characters (33 bytes -> subarray 0..32).
 * Called ONLY for the top candidate accounts after sorting!
 */
export function decodeOwnerFromBase64Slice(base64Data: string): string {
  const binary = atob(base64Data.slice(0, 44));
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return encodeBase58(bytes);
}
