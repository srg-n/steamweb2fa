/**
 * Vault primitives.
 *
 * The vault protects Steam secrets at rest. A single random 256-bit data
 * encryption key (DEK) encrypts every secret field with AES-256-GCM + AAD;
 * the DEK itself is never persisted in the clear, only wrapped copies of it:
 *
 *   - `prf` (v3)       : WebAuthn passkey PRF output (32B IKM) processed via
 *                        HKDF-SHA3-512 with a random salt and domain-separated
 *                        info string before wrapping the DEK.
 *   - `passphrase` (v3): Argon2id (32 MiB, 3 iterations) or PBKDF2-SHA-512
 *                        (600k iterations) fallback, followed by HKDF-SHA3-512
 *                        key derivation before wrapping the DEK.
 *
 * Legacy v2 envelopes (`pbkdf2-sha256`, 19 MiB `argon2id`, and raw PRF keys)
 * remain readable so existing vaults unlock seamlessly and automatically
 * upgrade to v3 in place.
 */

import { hkdf } from '@noble/hashes/hkdf.js';
import { sha3_512 } from '@noble/hashes/sha3.js';
import { base64ToUint8Array, uint8ArrayToBase64, uint8ArrayToHex } from './steamCrypto';

const IV_BYTES = 12;
const V3_SALT_BYTES = 32;
const PBKDF2_ITERATIONS = 600_000;
const DATA_ALG = { name: 'AES-GCM', length: 256 } as const;

// Legacy v2 Argon2id parameters (kept only for decrypting v2 vaults)
const ARGON2_V2_MEMORY_KIB = 19 * 1024;
const ARGON2_V2_ITERATIONS = 2;
const ARGON2_V2_PARALLELISM = 1;

// Hardened v3 Argon2id parameters (memory-hard, safe for mobile PWA budgets)
export const ARGON2_V3_MEMORY_KIB = 32 * 1024;
export const ARGON2_V3_ITERATIONS = 3;
export const ARGON2_V3_PARALLELISM = 1;

const HKDF_INFO_PW_DEK = new TextEncoder().encode('steamguard:vault:v3:pw:dek');
const HKDF_INFO_PRF_DEK = new TextEncoder().encode('steamguard:vault:v3:prf:dek');

export interface EncryptedBlob {
  /** base64 96-bit nonce */
  iv: string;
  /** base64 ciphertext + 128-bit GCM tag */
  data: string;
}

export function wipeBytes(bytes: Uint8Array | null | undefined): void {
  if (bytes) bytes.fill(0);
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

function subtle(): SubtleCrypto {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error(
      'Web Crypto is unavailable. The vault requires a secure context (https:// or localhost).'
    );
  }
  return crypto.subtle;
}

/**
 * Additional authenticated data binds a ciphertext to its record and field,
 * so a blob cannot be copied to another account or field and still decrypt.
 */
function aadFor(recordId: string, field: string): Uint8Array {
  return new TextEncoder().encode(`steamguard:vault:v2:${recordId}:${field}`);
}

async function importAesKey(raw: Uint8Array, usages: KeyUsage[]): Promise<CryptoKey> {
  return subtle().importKey('raw', raw as BufferSource, DATA_ALG, false, usages);
}

// ---------------------------------------------------------------------------
// Field level encryption (DEK)
// ---------------------------------------------------------------------------

/** AES-GCM never reuses a nonce with the same key, so every call gets a fresh one. */
export async function encryptField(
  dek: CryptoKey,
  recordId: string,
  field: string,
  value: string
): Promise<EncryptedBlob> {
  const iv = randomBytes(IV_BYTES);
  const ct = await subtle().encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aadFor(recordId, field) as BufferSource },
    dek,
    new TextEncoder().encode(value) as BufferSource
  );
  return { iv: uint8ArrayToBase64(iv), data: uint8ArrayToBase64(new Uint8Array(ct)) };
}

export async function decryptField(
  dek: CryptoKey,
  recordId: string,
  field: string,
  blob: EncryptedBlob
): Promise<string> {
  const plain = await subtle().decrypt(
    {
      name: 'AES-GCM',
      iv: base64ToUint8Array(blob.iv) as BufferSource,
      additionalData: aadFor(recordId, field) as BufferSource
    },
    dek,
    base64ToUint8Array(blob.data) as BufferSource
  );
  return new TextDecoder().decode(plain);
}

// ---------------------------------------------------------------------------
// Data encryption key
// ---------------------------------------------------------------------------

export interface DataKey {
  /** Non-extractable key used for every field. */
  key: CryptoKey;
  /** Raw bytes, only for the duration of the wrapping operation. Caller must wipe. */
  raw: Uint8Array;
}

/**
 * A fresh 256-bit DEK per vault. The raw bytes exist only while we wrap them;
 * the import below is `extractable: false` so the key itself can never leave
 * the crypto subsystem once the caller wipes `raw`.
 */
export async function createDataKey(): Promise<DataKey> {
  const raw = randomBytes(32);
  const key = await importAesKey(raw, ['encrypt', 'decrypt']);
  return { key, raw };
}

export async function importDataKey(raw: Uint8Array): Promise<CryptoKey> {
  return importAesKey(raw, ['encrypt', 'decrypt']);
}

// ---------------------------------------------------------------------------
// Passphrase wrapping (v3 hardened + v2 legacy read support)
// ---------------------------------------------------------------------------

export type PassphraseKdfKind =
  | 'argon2id-sha3-512'
  | 'pbkdf2-sha512'
  | 'argon2id'
  | 'pbkdf2-sha256';

export interface PassphraseEnvelope {
  /** Envelope version: 3 = HKDF-SHA3-512 hardened; omitted or 2 = legacy v2. */
  v?: 2 | 3;
  /** Which KDF produced `blob`, so the format can evolve without guessing. */
  kdf: PassphraseKdfKind;
  salt: string;
  /** PBKDF2 iteration count, or Argon2id pass count for v3. */
  iterations: number;
  /** Argon2id memory size in KiB (v3). */
  memorySize?: number;
  /** Argon2id parallelism (v3). */
  parallelism?: number;
  /** Independent 32-byte salt for HKDF-SHA3-512 domain separation (v3). */
  hkdfSalt?: string;
  blob: EncryptedBlob;
}

export function isLegacyPassphraseEnvelope(envelope: PassphraseEnvelope | null | undefined): boolean {
  if (!envelope) return false;
  return (
    envelope.v !== 3 ||
    envelope.kdf === 'pbkdf2-sha256' ||
    envelope.kdf === 'argon2id' ||
    !envelope.hkdfSalt
  );
}

async function deriveKdfBytes(
  passphrase: string,
  salt: Uint8Array,
  kdf: PassphraseKdfKind,
  params?: { iterations?: number; memorySize?: number; parallelism?: number }
): Promise<Uint8Array> {
  const normalised = passphrase.normalize('NFKC');

  if (kdf === 'argon2id-sha3-512' || kdf === 'argon2id') {
    const { argon2id } = await import('hash-wasm');
    const isV3 = kdf === 'argon2id-sha3-512';
    const hex = await argon2id({
      password: normalised,
      salt: toHex(salt),
      parallelism: params?.parallelism ?? (isV3 ? ARGON2_V3_PARALLELISM : ARGON2_V2_PARALLELISM),
      iterations: params?.iterations ?? (isV3 ? ARGON2_V3_ITERATIONS : ARGON2_V2_ITERATIONS),
      memorySize: params?.memorySize ?? (isV3 ? ARGON2_V3_MEMORY_KIB : ARGON2_V2_MEMORY_KIB),
      hashLength: 32,
      outputType: 'hex'
    });
    return fromHex(hex);
  }

  const hashAlg = kdf === 'pbkdf2-sha512' ? 'SHA-512' : 'SHA-256';
  const bitLen = kdf === 'pbkdf2-sha512' ? 512 : 256;
  const iterations = params?.iterations || PBKDF2_ITERATIONS;

  const material = await subtle().importKey(
    'raw',
    new TextEncoder().encode(normalised) as BufferSource,
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await subtle().deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: hashAlg },
    material,
    bitLen
  );
  return new Uint8Array(bits);
}

/**
 * Derives the AES-256-GCM wrapping key for a passphrase envelope.
 *
 * v3 envelopes always pass the KDF output through HKDF-SHA3-512 with an
 * independent salt and explicit domain-separation info string.
 * v2 envelopes import the KDF output directly for backwards compatibility.
 */
async function derivePassphraseWrappingKey(
  passphrase: string,
  salt: Uint8Array,
  kdf: PassphraseKdfKind,
  options?: {
    v?: 2 | 3;
    iterations?: number;
    memorySize?: number;
    parallelism?: number;
    hkdfSalt?: Uint8Array;
  }
): Promise<CryptoKey> {
  const kdfOutput = await deriveKdfBytes(passphrase, salt, kdf, options);
  try {
    if (options?.v === 3 && options.hkdfSalt) {
      const derived = hkdf(sha3_512, kdfOutput, options.hkdfSalt, HKDF_INFO_PW_DEK, 32);
      try {
        return await importAesKey(derived, ['encrypt', 'decrypt']);
      } finally {
        wipeBytes(derived);
      }
    }
    return await importAesKey(kdfOutput, ['encrypt', 'decrypt']);
  } finally {
    wipeBytes(kdfOutput);
  }
}

/** Argon2id + HKDF-SHA3-512 when WASM is allowed, PBKDF2-SHA-512 + HKDF-SHA3-512 as fallback. */
async function preferredKdf(): Promise<'argon2id-sha3-512' | 'pbkdf2-sha512'> {
  try {
    await import('hash-wasm');
    return 'argon2id-sha3-512';
  } catch (err) {
    console.warn(
      `[SteamGuard] Argon2id is unavailable, falling back to PBKDF2-SHA-512: ${String(
        (err as Error)?.message ?? err
      )}`
    );
    return 'pbkdf2-sha512';
  }
}

export async function wrapWithPassphrase(
  rawDek: Uint8Array,
  passphrase: string,
  overrideKdf?: 'argon2id-sha3-512' | 'pbkdf2-sha512'
): Promise<PassphraseEnvelope> {
  const kdf = overrideKdf ?? (await preferredKdf());
  const salt = randomBytes(V3_SALT_BYTES);
  const hkdfSalt = randomBytes(V3_SALT_BYTES);

  const isArgon2 = kdf === 'argon2id-sha3-512';
  const iterations = isArgon2 ? ARGON2_V3_ITERATIONS : PBKDF2_ITERATIONS;
  const memorySize = isArgon2 ? ARGON2_V3_MEMORY_KIB : undefined;
  const parallelism = isArgon2 ? ARGON2_V3_PARALLELISM : undefined;

  const wrapKey = await derivePassphraseWrappingKey(passphrase, salt, kdf, {
    v: 3,
    iterations,
    memorySize,
    parallelism,
    hkdfSalt
  });

  return {
    v: 3,
    kdf,
    salt: uint8ArrayToBase64(salt),
    iterations,
    ...(memorySize !== undefined ? { memorySize, parallelism } : {}),
    hkdfSalt: uint8ArrayToBase64(hkdfSalt),
    blob: await encryptField(wrapKey, 'vault', 'dek-v3', uint8ArrayToBase64(rawDek))
  };
}

export async function unwrapWithPassphrase(
  envelope: PassphraseEnvelope,
  passphrase: string
): Promise<Uint8Array> {
  const salt = base64ToUint8Array(envelope.salt);
  const kdf: PassphraseKdfKind = envelope.kdf ?? 'pbkdf2-sha256';
  const isV3 = envelope.v === 3 && Boolean(envelope.hkdfSalt);
  const hkdfSalt = isV3 ? base64ToUint8Array(envelope.hkdfSalt!) : undefined;

  const wrapKey = await derivePassphraseWrappingKey(passphrase, salt, kdf, {
    v: isV3 ? 3 : 2,
    iterations: envelope.iterations,
    memorySize: envelope.memorySize,
    parallelism: envelope.parallelism,
    hkdfSalt
  });

  const aadField = isV3 ? 'dek-v3' : 'dek';
  const raw = await decryptField(wrapKey, 'vault', aadField, envelope.blob);
  return base64ToUint8Array(raw);
}

function toHex(bytes: Uint8Array): string {
  return uint8ArrayToHex(bytes);
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Passkey (WebAuthn PRF) wrapping (v3 HKDF-SHA3-512 + v2 legacy read support)
// ---------------------------------------------------------------------------

export interface PrfWrappedDek {
  v: 3;
  hkdfSalt: string;
  blob: EncryptedBlob;
}

export function isLegacyPrfEnvelope(prf: { v?: 2 | 3; hkdfSalt?: string } | null | undefined): boolean {
  if (!prf) return false;
  return prf.v !== 3 || !prf.hkdfSalt;
}

/**
 * Derives a domain-separated AES-256-GCM wrapping key from WebAuthn PRF
 * output using HKDF-SHA3-512 (per WebAuthn PRF / NIST SP 800-56C best
 * practice: raw PRF bytes are treated as master IKM, never used directly as
 * a cipher key).
 */
async function derivePrfWrappingKeyV3(prfKey: Uint8Array, hkdfSalt: Uint8Array): Promise<CryptoKey> {
  const derived = hkdf(sha3_512, prfKey, hkdfSalt, HKDF_INFO_PRF_DEK, 32);
  try {
    return await importAesKey(derived, ['encrypt', 'decrypt']);
  } finally {
    wipeBytes(derived);
  }
}

export async function wrapWithPrfKey(prfKey: Uint8Array, rawDek: Uint8Array): Promise<PrfWrappedDek> {
  const hkdfSalt = randomBytes(V3_SALT_BYTES);
  const key = await derivePrfWrappingKeyV3(prfKey, hkdfSalt);
  const blob = await encryptField(key, 'vault', 'dek-prf-v3', uint8ArrayToBase64(rawDek));
  return {
    v: 3,
    hkdfSalt: uint8ArrayToBase64(hkdfSalt),
    blob
  };
}

export async function unwrapWithPrfKey(
  prfKey: Uint8Array,
  wrapped: EncryptedBlob | PrfWrappedDek
): Promise<Uint8Array> {
  if ('v' in wrapped && wrapped.v === 3 && wrapped.hkdfSalt) {
    const key = await derivePrfWrappingKeyV3(prfKey, base64ToUint8Array(wrapped.hkdfSalt));
    const raw = await decryptField(key, 'vault', 'dek-prf-v3', wrapped.blob);
    return base64ToUint8Array(raw);
  }

  // Legacy v2: raw PRF key imported directly.
  const key = await importAesKey(prfKey, ['encrypt', 'decrypt']);
  const raw = await decryptField(key, 'vault', 'dek-prf', wrapped as EncryptedBlob);
  return base64ToUint8Array(raw);
}

export function randomSalt(): Uint8Array {
  return randomBytes(32);
}
