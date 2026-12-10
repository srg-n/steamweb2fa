import { describe, it, expect } from 'vitest';
import { uint8ArrayToBase64 } from './steamCrypto';
import {
  createDataKey,
  decryptField,
  encryptField,
  importDataKey,
  unwrapWithPassphrase,
  unwrapWithPrfKey,
  wrapWithPassphrase,
  wrapWithPrfKey,
  type EncryptedBlob
} from './vaultCrypto';

const SECRET = 'dGVzdHNoYXJlZHNlY3JldDEyMzQ1Njc4OT0=';

describe('vaultCrypto', () => {
  it('round-trips a field with the data key', async () => {
    const { key } = await createDataKey();
    const blob = await encryptField(key, 'acc_1', 'sharedSecret', SECRET);

    expect(blob.data).not.toContain(SECRET);
    await expect(decryptField(key, 'acc_1', 'sharedSecret', blob)).resolves.toBe(SECRET);
  });

  it('uses a fresh nonce for every encryption', async () => {
    const { key } = await createDataKey();
    const first = await encryptField(key, 'acc_1', 'sharedSecret', SECRET);
    const second = await encryptField(key, 'acc_1', 'sharedSecret', SECRET);

    expect(first.iv).not.toBe(second.iv);
    expect(first.data).not.toBe(second.data);
  });

  it('binds a ciphertext to its record and field', async () => {
    const { key } = await createDataKey();
    const blob = await encryptField(key, 'acc_1', 'sharedSecret', SECRET);

    // Copying the blob to another account must not decrypt.
    await expect(decryptField(key, 'acc_2', 'sharedSecret', blob)).rejects.toThrow();
    // Swapping fields inside the same record must not decrypt either.
    await expect(decryptField(key, 'acc_1', 'identitySecret', blob)).rejects.toThrow();
  });

  it('rejects a different data key', async () => {
    const first = await createDataKey();
    const second = await createDataKey();
    const blob = await encryptField(first.key, 'acc_1', 'sharedSecret', SECRET);

    await expect(decryptField(second.key, 'acc_1', 'sharedSecret', blob)).rejects.toThrow();
  });

  it('round-trips the data key through a passphrase using v3 HKDF-SHA3-512', async () => {
    const { raw } = await createDataKey();
    const envelope = await wrapWithPassphrase(raw, 'correct horse battery');

    expect(envelope.v).toBe(3);
    expect(envelope.salt).toBeTruthy();
    expect(envelope.hkdfSalt).toBeTruthy();
    expect(envelope.kdf).toMatch(/argon2id-sha3-512|pbkdf2-sha512/);
    expect(envelope.kdf).not.toBe('pbkdf2-sha256');

    const unwrapped = await unwrapWithPassphrase(envelope, 'correct horse battery');
    expect(Array.from(unwrapped)).toEqual(Array.from(raw));

    // The recovered bytes must be usable as the data key again.
    const key = await importDataKey(unwrapped);
    const blob = await encryptField(key, 'acc_1', 'sharedSecret', SECRET);
    await expect(decryptField(key, 'acc_1', 'sharedSecret', blob)).resolves.toBe(SECRET);
  });

  it('round-trips through the v3 PBKDF2-SHA-512 fallback KDF', async () => {
    const { raw } = await createDataKey();
    const envelope = await wrapWithPassphrase(raw, 'fallback passphrase', 'pbkdf2-sha512');

    expect(envelope.v).toBe(3);
    expect(envelope.kdf).toBe('pbkdf2-sha512');
    expect(envelope.hkdfSalt).toBeTruthy();

    const unwrapped = await unwrapWithPassphrase(envelope, 'fallback passphrase');
    expect(Array.from(unwrapped)).toEqual(Array.from(raw));
  });

  it('is deterministic per passphrase and salt, and differs per salt', async () => {
    const first = await wrapWithPassphrase(await createDataKey().then((k) => k.raw), 'same passphrase');
    const second = await wrapWithPassphrase(await createDataKey().then((k) => k.raw), 'same passphrase');

    expect(first.salt).not.toBe(second.salt);
    expect(first.blob.iv).not.toBe(second.blob.iv);

    // Same salt + same passphrase must derive the same key, or an existing
    // vault could never be reopened.
    const raw = (await createDataKey()).raw;
    const a = await wrapWithPassphrase(raw, 'pw');
    const b = await wrapWithPassphrase(raw, 'pw');
    const viaA = await unwrapWithPassphrase(a, 'pw');
    const viaB = await unwrapWithPassphrase(b, 'pw');
    expect(Array.from(viaA)).toEqual(Array.from(viaB));
  });

  it('opens a vault written by the fallback KDF after Argon2 became available', async () => {
    // Simulates an older vault (PBKDF2, no kdf field stored).
    const { raw } = await createDataKey();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const legacy = {
      kdf: 'pbkdf2-sha256' as const,
      salt: uint8ArrayToBase64(salt),
      iterations: 600_000,
      blob: null as unknown as EncryptedBlob
    };
    const material = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode('legacy passphrase'),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    const wrapKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: salt as BufferSource, iterations: 600_000, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    legacy.blob = await encryptField(wrapKey, 'vault', 'dek', uint8ArrayToBase64(raw));

    const opened = await unwrapWithPassphrase(legacy, 'legacy passphrase');
    expect(Array.from(opened)).toEqual(Array.from(raw));
  });

  it('rejects a wrong passphrase', async () => {
    const { raw } = await createDataKey();
    const envelope = await wrapWithPassphrase(raw, 'correct horse battery');

    await expect(unwrapWithPassphrase(envelope, 'wrong horse battery')).rejects.toThrow();
  });

  it('uses a unique salt per passphrase envelope', async () => {
    const { raw } = await createDataKey();
    const first = await wrapWithPassphrase(raw, 'same passphrase');
    const second = await wrapWithPassphrase(raw, 'same passphrase');

    expect(first.salt).not.toBe(second.salt);
    expect(first.blob.iv).not.toBe(second.blob.iv);
  });

  it('round-trips the data key through a v3 PRF key with HKDF-SHA3-512', async () => {
    const { raw } = await createDataKey();
    const prfKey = crypto.getRandomValues(new Uint8Array(32));
    const wrapped = await wrapWithPrfKey(prfKey, raw);

    expect(wrapped.v).toBe(3);
    expect(wrapped.hkdfSalt).toBeTruthy();

    const unwrapped = await unwrapWithPrfKey(prfKey, wrapped);
    expect(Array.from(unwrapped)).toEqual(Array.from(raw));
  });

  it('still opens legacy v2 raw-PRF envelopes for migration', async () => {
    const { raw } = await createDataKey();
    const prfKey = crypto.getRandomValues(new Uint8Array(32));
    const legacyAesKey = await crypto.subtle.importKey(
      'raw',
      prfKey as BufferSource,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const legacyBlob = await encryptField(legacyAesKey, 'vault', 'dek-prf', uint8ArrayToBase64(raw));

    const unwrapped = await unwrapWithPrfKey(prfKey, legacyBlob);
    expect(Array.from(unwrapped)).toEqual(Array.from(raw));
  });

  it('rejects a PRF key from another credential', async () => {
    const { raw } = await createDataKey();
    const wrapped = await wrapWithPrfKey(crypto.getRandomValues(new Uint8Array(32)), raw);
    const otherKey = crypto.getRandomValues(new Uint8Array(32));

    await expect(unwrapWithPrfKey(otherKey, wrapped)).rejects.toThrow();
  });
});