/**
 * Vault state machine.
 *
 * Responsibilities:
 *  - own the single in-memory non-extractable data encryption key (never
 *    persisted in the clear, and raw DEK bytes are never kept in memory),
 *  - persist only wrapped copies of that key (WebAuthn PRF + HKDF-SHA3-512
 *    and/or Argon2id / PBKDF2-SHA-512 + HKDF-SHA3-512),
 *  - transparently upgrade legacy v2/SHA-256 vaults to v3 on unlock,
 *  - fail closed (`unavailable`) if vault metadata cannot be read on startup,
 *  - auto-lock on inactivity.
 *
 * This module never imports `storage` (which imports it) to keep the
 * dependency graph acyclic: persistence is injected by `storage`.
 */

import {
  createDataKey,
  decryptField,
  encryptField,
  importDataKey,
  isLegacyPassphraseEnvelope,
  isLegacyPrfEnvelope,
  randomSalt,
  unwrapWithPassphrase,
  unwrapWithPrfKey,
  wipeBytes,
  wrapWithPassphrase,
  wrapWithPrfKey,
  type EncryptedBlob,
  type PassphraseEnvelope,
  type PassphraseKdfKind
} from './vaultCrypto';
import { derivePrfKey, enrollPrfCredential, type PrfCredential } from './prfVault';
import { base64ToUint8Array, uint8ArrayToBase64 } from './steamCrypto';
import { VaultError, type VaultErrorCode } from './vaultErrors';

export type VaultStatus = 'disabled' | 'locked' | 'unlocked' | 'unavailable';

export type VaultRecoveryEnvelope = PassphraseEnvelope;

export interface VaultPrfEntry {
  credential: PrfCredential;
  salt: string;
  /** Envelope version: 3 = HKDF-SHA3-512; omitted or 2 = legacy raw PRF key. */
  v?: 2 | 3;
  hkdfSalt?: string;
  blob: EncryptedBlob;
}

export interface VaultConfig {
  version: 2 | 3;
  enabled: boolean;
  createdAt: string;
  autoLockSec: number;
  /** Probe encrypted with the DEK: proves an unlock produced the right key. */
  check: EncryptedBlob;
  /** Wrapped by a WebAuthn passkey via the PRF extension + HKDF-SHA3-512 (v3). */
  prf?: VaultPrfEntry | null;
  /** Wrapped by Argon2id / PBKDF2-SHA-512 + HKDF-SHA3-512 from a recovery passphrase (v3). */
  passphrase?: VaultRecoveryEnvelope | null;
}

export interface VaultCryptoSummary {
  version: 2 | 3;
  isHardenedV3: boolean;
  kdf: PassphraseKdfKind | null;
  prfHardened: boolean;
  hasLegacyMethod: boolean;
  legacyPassphrase: boolean;
  legacyPrf: boolean;
}

export const VAULT_CONFIG_KEY = 'vault_config';

const CHECK_RECORD = 'vault';
const CHECK_FIELD = 'check';
const CHECK_PLAINTEXT = 'steamguard-vault-ok';
const DEFAULT_AUTO_LOCK_SEC = 300;
const MIN_AUTO_LOCK_SEC = 30;
const MIN_PASSPHRASE_LENGTH = 8;

export const PRF_UNAVAILABLE_KEY = 'sw_prf_unavailable';

export function isPrfKnownUnavailable(): boolean {
  try {
    return localStorage.getItem(PRF_UNAVAILABLE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markPrfUnavailable(): void {
  try {
    localStorage.setItem(PRF_UNAVAILABLE_KEY, '1');
  } catch {
    // best effort
  }
}

export function clearPrfUnavailable(): void {
  try {
    localStorage.removeItem(PRF_UNAVAILABLE_KEY);
  } catch {
    // best effort
  }
}

export class VaultLockedError extends Error {
  readonly code: VaultErrorCode;

  constructor(message = 'The vault is locked. Unlock it to continue.', code: VaultErrorCode = 'locked') {
    super(message);
    this.name = 'VaultLockedError';
    this.code = code;
  }
}

interface VaultPersistence {
  load(): Promise<VaultConfig | null>;
  save(config: VaultConfig): Promise<void>;
  clear(): Promise<void>;
}

let persistence: VaultPersistence | null = null;
let config: VaultConfig | null = null;
/** Non-extractable DEK handle. Raw key bytes are never kept in memory. */
let dek: CryptoKey | null = null;
let loaded = false;
let unavailable = false;
const listeners = new Set<(status: VaultStatus) => void>();

export function configureVaultPersistence(next: VaultPersistence): void {
  persistence = next;
}

function status(): VaultStatus {
  if (unavailable) return 'unavailable';
  if (!config?.enabled) return 'disabled';
  return dek ? 'unlocked' : 'locked';
}

function emit(): void {
  const current = status();
  listeners.forEach((listener) => listener(current));
}

export function onVaultChange(listener: (status: VaultStatus) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getVaultStatus(): VaultStatus {
  return status();
}

export function getVaultConfig(): VaultConfig | null {
  return config;
}

export function getVaultCryptoSummary(): VaultCryptoSummary | null {
  if (!config?.enabled) return null;
  const legacyPassphrase = isLegacyPassphraseEnvelope(config.passphrase);
  const legacyPrf = isLegacyPrfEnvelope(config.prf);
  const hasLegacyMethod = legacyPassphrase || legacyPrf;
  return {
    version: config.version === 3 && !hasLegacyMethod ? 3 : 2,
    isHardenedV3: config.version === 3 && !hasLegacyMethod,
    kdf: config.passphrase?.kdf ?? null,
    prfHardened: Boolean(config.prf && !legacyPrf),
    hasLegacyMethod,
    legacyPassphrase,
    legacyPrf
  };
}

export function isVaultUnlocked(): boolean {
  return Boolean(dek);
}

export function isVaultConfigLoaded(): boolean {
  return loaded;
}

export function hasPasskey(): boolean {
  return Boolean(config?.prf);
}

export function hasPassphrase(): boolean {
  return Boolean(config?.passphrase);
}

/** Throws when a caller needs the DEK but the vault is not open. */
export function requireVaultKey(): CryptoKey {
  if (!dek) throw new VaultLockedError();
  return dek;
}

export async function loadVaultConfig(): Promise<void> {
  if (!persistence) {
    unavailable = false;
    loaded = true;
    emit();
    return;
  }
  config = await persistence.load();
  unavailable = false;
  loaded = true;
  emit();
}

/**
 * Called when vault metadata could not be read on startup (e.g. blocked or
 * timed-out IndexedDB while IndexedDB itself exists). Fails closed by moving
 * the vault into `unavailable` rather than `disabled`, so the UI cannot
 * bypass a real locked vault or downgrade new writes to plain text.
 */
export function markVaultConfigUnavailable(): void {
  config = null;
  dek = null;
  unavailable = true;
  loaded = true;
  emit();
}

// ---------------------------------------------------------------------------
// Locking
// ---------------------------------------------------------------------------

/** Drops the DEK handle from memory. */
export function lockVault(): void {
  dek = null;
  emit();
}

let autoLockTimer: ReturnType<typeof setTimeout> | null = null;

/** (Re)arms the inactivity timer. No-op unless the vault is open. */
export function touchVault(): void {
  if (autoLockTimer) clearTimeout(autoLockTimer);
  if (!config?.enabled || !dek) return;
  autoLockTimer = setTimeout(lockVault, Math.max(MIN_AUTO_LOCK_SEC, config.autoLockSec) * 1000);
}

/**
 * Locks the vault after a period of inactivity. Returns a cleanup function
 * for the caller to use as an effect teardown.
 */
export function attachAutoLock(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => undefined;

  const onActivity = () => touchVault();

  window.addEventListener('pointerdown', onActivity);
  window.addEventListener('keydown', onActivity);
  touchVault();

  return () => {
    if (autoLockTimer) clearTimeout(autoLockTimer);
    window.removeEventListener('pointerdown', onActivity);
    window.removeEventListener('keydown', onActivity);
  };
}

// ---------------------------------------------------------------------------
// Enabling / disabling
// ---------------------------------------------------------------------------

export interface EnableVaultOptions {
  /** Create a passkey and wrap the DEK with the authenticator's PRF output. */
  usePasskey: boolean;
  /** Also store a passphrase-wrapped copy. This is the recovery path. */
  usePassphrase: boolean;
  passphrase?: string;
  userName?: string;
}

async function buildCheck(key: CryptoKey): Promise<EncryptedBlob> {
  return encryptField(key, CHECK_RECORD, CHECK_FIELD, CHECK_PLAINTEXT);
}

/**
 * Creates a new v3 DEK, stores the requested wrapped copies and opens the vault.
 * Raw key material is wiped before returning.
 */
export async function enableVault(options: EnableVaultOptions): Promise<VaultConfig> {
  if (!persistence) throw new Error('Vault storage is not ready.');
  if (!options.usePasskey && !options.usePassphrase) {
    throw new VaultError('no_method', 'Choose at least one unlock method.');
  }
  if (options.usePassphrase) {
    if (!options.passphrase) {
      throw new VaultError('short_passphrase', 'A recovery passphrase is required.');
    }
    if (options.passphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new VaultError(
        'short_passphrase',
        `The recovery passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`
      );
    }
  }

  const { key, raw } = await createDataKey();
  try {
    const next: VaultConfig = {
      version: 3,
      enabled: true,
      createdAt: new Date().toISOString(),
      autoLockSec: DEFAULT_AUTO_LOCK_SEC,
      check: await buildCheck(key),
      prf: null,
      passphrase: null
    };

    if (options.usePasskey) {
      try {
        const salt = randomSalt();
        const credential = await enrollPrfCredential(options.userName || 'SteamGuard user', salt);

        if (credential.prfKey) {
          try {
            const wrapped = await wrapWithPrfKey(credential.prfKey, raw);
            next.prf = {
              credential: { credentialId: credential.credentialId },
              salt: uint8ArrayToBase64(salt),
              v: wrapped.v,
              hkdfSalt: wrapped.hkdfSalt,
              blob: wrapped.blob
            };
            clearPrfUnavailable();
          } finally {
            wipeBytes(credential.prfKey);
          }
        } else if (!options.usePassphrase) {
          throw new VaultError(
            'prf_unsupported',
            'This device cannot derive a vault key. Add a recovery passphrase and try again.'
          );
        } else {
          markPrfUnavailable();
          console.warn(
            '[SteamGuard] The passkey was created but this device derives no vault key; using the recovery passphrase.'
          );
        }
      } catch (err) {
        if (!options.usePassphrase) throw err;
        // Only mark the device as PRF-incapable on genuine capability errors;
        // dismissing or timing out a Windows Hello prompt must not hide passkey
        // setup permanently.
        const isCapabilityError =
          err instanceof VaultError &&
          (err.code === 'prf_unsupported' ||
            err.code === 'platform_authenticator_missing' ||
            err.code === 'webauthn_missing' ||
            err.code === 'no_key');
        if (isCapabilityError) {
          markPrfUnavailable();
        }
        console.warn(
          '[SteamGuard] Passkey unusable for the vault; falling back to the recovery passphrase.',
          err
        );
      }
    }

    if (options.usePassphrase) {
      next.passphrase = await wrapWithPassphrase(raw, options.passphrase as string);
    }

    await persistence.save(next);
    config = next;
    dek = key;
    unavailable = false;
    emit();
    touchVault();
    return next;
  } finally {
    wipeBytes(raw);
  }
}

/**
 * Turns the vault off. `migrateToPlaintext` must first rewrite every record in
 * the clear, otherwise the stored data would stay encrypted with a key we are
 * about to discard.
 */
export async function disableVault(): Promise<void> {
  if (!persistence) return;
  await persistence.clear();
  config = null;
  dek = null;
  unavailable = false;
  loaded = true;
  emit();
}

// ---------------------------------------------------------------------------
// Unlocking & transparent v2 -> v3 auto-upgrade
// ---------------------------------------------------------------------------

async function verifyRawKey(raw: Uint8Array): Promise<CryptoKey> {
  const key = await importDataKey(raw);
  if (!config?.check) {
    throw new VaultLockedError('Vault metadata is incomplete.');
  }

  let probe: string;
  try {
    probe = await decryptField(key, CHECK_RECORD, CHECK_FIELD, config.check);
  } catch {
    throw new VaultLockedError('Unlocked with the wrong key.');
  }

  if (probe !== CHECK_PLAINTEXT) {
    throw new VaultLockedError('Unlocked with the wrong key.');
  }

  return key;
}

function prfPayloadFromEntry(entry: VaultPrfEntry) {
  if (entry.v === 3 && entry.hkdfSalt) {
    return { v: 3 as const, hkdfSalt: entry.hkdfSalt, blob: entry.blob };
  }
  return entry.blob;
}

export async function unlockWithPasskey(): Promise<void> {
  if (!config?.prf) throw new VaultLockedError('No passkey is registered for this vault.', 'no_passkey');
  const salt = base64ToUint8Array(config.prf.salt);
  let prfKey: Uint8Array | null = null;
  let raw: Uint8Array | null = null;
  try {
    prfKey = await derivePrfKey(config.prf.credential, salt);
    raw = await unwrapWithPrfKey(prfKey, prfPayloadFromEntry(config.prf));
    const key = await verifyRawKey(raw);

    // Upgrade legacy v2 raw-PRF envelope BEFORE emitting 'unlocked' so UI
    // mounts straight into the upgraded v3 state without stale badges.
    if (config && config.prf && isLegacyPrfEnvelope(config.prf)) {
      const upgraded = await wrapWithPrfKey(prfKey, raw);
      config.prf = {
        credential: config.prf.credential,
        salt: config.prf.salt,
        v: upgraded.v,
        hkdfSalt: upgraded.hkdfSalt,
        blob: upgraded.blob
      };
      if (!isLegacyPassphraseEnvelope(config.passphrase)) {
        config.version = 3;
      }
      await persistence?.save(config);
    }

    dek = key;
    unavailable = false;
    emit();
    touchVault();
  } catch (err) {
    throw asUnlockError(err);
  } finally {
    wipeBytes(prfKey);
    wipeBytes(raw);
  }
}

export async function unlockWithPassphrase(passphrase: string): Promise<void> {
  if (!config?.passphrase) {
    throw new VaultLockedError('No recovery passphrase is set.', 'no_passphrase');
  }
  let raw: Uint8Array | null = null;
  try {
    raw = await unwrapWithPassphrase(config.passphrase, passphrase);
    const key = await verifyRawKey(raw);

    // Upgrade legacy v2 (pbkdf2-sha256 / 19 MiB argon2id) BEFORE emitting
    // 'unlocked' so the UI immediately reflects v3 without needing a reload.
    if (config && isLegacyPassphraseEnvelope(config.passphrase)) {
      config.passphrase = await wrapWithPassphrase(raw, passphrase);
      if (!isLegacyPrfEnvelope(config.prf)) {
        config.version = 3;
      }
      await persistence?.save(config);
    }

    dek = key;
    unavailable = false;
    emit();
    touchVault();
  } catch (err) {
    throw asUnlockError(err);
  } finally {
    wipeBytes(raw);
  }
}

/**
 * Upgrades a legacy v2 passphrase envelope to v3 in-place while the vault is
 * already open (useful when the user unlocked via passkey).
 */
export async function upgradePassphraseToV3(currentPassphrase: string): Promise<void> {
  if (!config?.passphrase || !dek) throw new VaultLockedError();
  let raw: Uint8Array | null = null;
  try {
    raw = await unwrapWithPassphrase(config.passphrase, currentPassphrase);
    await verifyRawKey(raw);
    config.passphrase = await wrapWithPassphrase(raw, currentPassphrase);
    if (!isLegacyPrfEnvelope(config.prf)) {
      config.version = 3;
    }
    await persistence?.save(config);
    emit();
  } catch (err) {
    throw asUnlockError(err);
  } finally {
    wipeBytes(raw);
  }
}

/**
 * Upgrades a legacy v2 raw-PRF envelope to v3 in-place while the vault is
 * already open (useful when the user unlocked via passphrase).
 */
export async function upgradePasskeyToV3(): Promise<void> {
  if (!config?.prf || !dek) throw new VaultLockedError();
  const salt = base64ToUint8Array(config.prf.salt);
  let prfKey: Uint8Array | null = null;
  let raw: Uint8Array | null = null;
  try {
    prfKey = await derivePrfKey(config.prf.credential, salt);
    raw = await unwrapWithPrfKey(prfKey, prfPayloadFromEntry(config.prf));
    await verifyRawKey(raw);
    const upgraded = await wrapWithPrfKey(prfKey, raw);
    config.prf = {
      credential: config.prf.credential,
      salt: config.prf.salt,
      v: upgraded.v,
      hkdfSalt: upgraded.hkdfSalt,
      blob: upgraded.blob
    };
    if (!isLegacyPassphraseEnvelope(config.passphrase)) {
      config.version = 3;
    }
    await persistence?.save(config);
    emit();
  } catch (err) {
    throw asUnlockError(err);
  } finally {
    wipeBytes(prfKey);
    wipeBytes(raw);
  }
}

function asUnlockError(err: unknown): VaultLockedError {
  if (err instanceof VaultLockedError && err.message) return err;
  const detail = err instanceof Error && err.message ? err.message : '';
  return new VaultLockedError(
    detail
      ? `The vault could not be opened with this method. (${detail})`
      : 'The vault could not be opened with this method.',
    'wrong_key'
  );
}

// ---------------------------------------------------------------------------
// Recovery management (zero persistent raw DEK in memory)
// ---------------------------------------------------------------------------

/** Recovers the raw DEK transiently via passkey. Caller MUST wipe the result. */
async function rawDekViaPasskey(): Promise<Uint8Array> {
  if (!config?.prf) throw new VaultLockedError();
  const prfKey = await derivePrfKey(config.prf.credential, base64ToUint8Array(config.prf.salt));
  try {
    return await unwrapWithPrfKey(prfKey, prfPayloadFromEntry(config.prf));
  } finally {
    wipeBytes(prfKey);
  }
}

/**
 * Adds a recovery passphrase to a passkey-only vault. Re-authenticates the
 * passkey transiently so the raw DEK never has to sit in memory while unlocked.
 */
export async function addPassphrase(passphrase: string): Promise<void> {
  if (!config || !dek) throw new VaultLockedError();
  if (config.passphrase) throw new Error('A recovery passphrase is already set.');
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new VaultError(
      'short_passphrase',
      `The recovery passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`
    );
  }

  const raw = await rawDekViaPasskey();
  try {
    config.passphrase = await wrapWithPassphrase(raw, passphrase);
    if (!isLegacyPrfEnvelope(config.prf)) {
      config.version = 3;
    }
  } finally {
    wipeBytes(raw);
  }
  await persistence!.save(config);
  emit();
}

/** Rotates the recovery passphrase; requires proving the current one. */
export async function changePassphrase(currentPassphrase: string, nextPassphrase: string): Promise<void> {
  if (!config?.passphrase) throw new VaultLockedError('No recovery passphrase is set.', 'no_passphrase');
  if (nextPassphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new VaultError(
      'short_passphrase',
      `The recovery passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`
    );
  }

  let raw: Uint8Array;
  try {
    raw = await unwrapWithPassphrase(config.passphrase, currentPassphrase);
  } catch (err) {
    throw asUnlockError(err);
  }

  try {
    config.passphrase = await wrapWithPassphrase(raw, nextPassphrase);
    if (!isLegacyPrfEnvelope(config.prf)) {
      config.version = 3;
    }
  } finally {
    wipeBytes(raw);
  }
  await persistence!.save(config);
  emit();
}

/** Drops the passphrase copy. Refuses to leave the vault without any way in. */
export async function removePassphrase(passphrase: string): Promise<void> {
  if (!config?.passphrase) throw new VaultLockedError();
  if (!config.prf) {
    throw new Error('Register a passkey before removing the recovery passphrase.');
  }

  let raw: Uint8Array;
  try {
    raw = await unwrapWithPassphrase(config.passphrase, passphrase);
  } catch (err) {
    throw asUnlockError(err);
  }

  try {
    const key = await importDataKey(raw);
    const probe = await decryptField(key, CHECK_RECORD, CHECK_FIELD, config.check);
    if (probe !== CHECK_PLAINTEXT) throw new VaultLockedError('Wrong passphrase.', 'wrong_key');
  } finally {
    wipeBytes(raw);
  }

  config.passphrase = null;
  if (!isLegacyPrfEnvelope(config.prf)) {
    config.version = 3;
  }
  await persistence!.save(config);
  emit();
}

export async function setAutoLock(seconds: number): Promise<void> {
  if (!config) return;
  config.autoLockSec = Math.max(MIN_AUTO_LOCK_SEC, Math.floor(seconds));
  await persistence!.save(config);
  touchVault();
  emit();
}

/**
 * Re-wraps the DEK under a freshly enrolled passkey (keeps the passphrase).
 * Requires either `currentPassphrase` or an existing passkey so the raw DEK
 * is never retained in memory.
 */
export async function addPasskey(userName?: string, currentPassphrase?: string): Promise<void> {
  if (!config || !dek) throw new VaultLockedError();

  let raw: Uint8Array;
  if (currentPassphrase && config.passphrase) {
    try {
      raw = await unwrapWithPassphrase(config.passphrase, currentPassphrase);
      await verifyRawKey(raw);
    } catch (err) {
      throw asUnlockError(err);
    }
  } else if (config.prf) {
    raw = await rawDekViaPasskey();
  } else {
    throw new VaultLockedError('Current passphrase is required to add a passkey.', 'no_passphrase');
  }

  try {
    const salt = randomSalt();
    const credential = await enrollPrfCredential(userName || 'SteamGuard user', salt);
    if (!credential.prfKey) {
      throw new VaultError(
        'prf_unsupported',
        'This device cannot derive a vault key from a passkey.'
      );
    }

    try {
      const wrapped = await wrapWithPrfKey(credential.prfKey, raw);
      config.prf = {
        credential: { credentialId: credential.credentialId },
        salt: uint8ArrayToBase64(salt),
        v: wrapped.v,
        hkdfSalt: wrapped.hkdfSalt,
        blob: wrapped.blob
      };
      clearPrfUnavailable();
      if (!isLegacyPassphraseEnvelope(config.passphrase)) {
        config.version = 3;
      }
    } finally {
      wipeBytes(credential.prfKey);
    }
  } finally {
    wipeBytes(raw);
  }
  await persistence!.save(config);
  emit();
}

/** Exposed for tests and for re-wrapping flows that must recover the raw key. */
export async function recoverRawDekViaPasskey(): Promise<Uint8Array> {
  return rawDekViaPasskey();
}
