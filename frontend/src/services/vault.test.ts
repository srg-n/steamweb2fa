import { beforeEach, describe, expect, it, vi } from 'vitest';

// The PRF path needs a real authenticator, so it is mocked. Everything else
// (PBKDF2, AES-GCM, the state machine) runs for real.
const prfMock = vi.hoisted(() => ({
  secret: new Uint8Array(32).fill(7),
  enrolled: false,
  /** Whether the authenticator hands out a vault key while creating. */
  canDerive: true
}));

vi.mock('./prfVault', () => ({
  isPrfSupported: () => true,
  detectPrfSupport: async () => ({
    webauthn: true,
    platformAuthenticator: true,
    browserPrf: true,
    usable: prfMock.canDerive
  }),
  enrollPrfCredential: vi.fn(async () => {
    prfMock.enrolled = true;
    // Return a fresh copy each call because vault wipes prfKey buffers after use.
    return prfMock.canDerive
      ? { credentialId: 'cred_1', prfKey: new Uint8Array(prfMock.secret) }
      : { credentialId: 'cred_1' };
  }),
  derivePrfKey: vi.fn(async () => new Uint8Array(prfMock.secret))
}));

type VaultModule = typeof import('./vault');

/** In-memory stand-in for the IndexedDB settings record. */
function createFakePersistence() {
  const store: { value: any } = { value: null };
  return {
    store,
    handlers: {
      load: async () => store.value,
      save: async (config: any) => {
        store.value = JSON.parse(JSON.stringify(config));
      },
      clear: async () => {
        store.value = null;
      }
    }
  };
}

async function loadVault(persistence = createFakePersistence()) {
  vi.resetModules();
  const vault = (await import('./vault')) as VaultModule;
  vault.configureVaultPersistence(persistence.handlers);
  return { vault, persistence };
}

const PASSPHRASE = 'correct horse battery';

describe('vault state machine', () => {
  beforeEach(() => {
    prfMock.enrolled = false;
    prfMock.canDerive = true;
  });

  it('starts disabled and reports no unlock method', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();

    expect(vault.getVaultStatus()).toBe('disabled');
    expect(vault.hasPasskey()).toBe(false);
    expect(vault.hasPassphrase()).toBe(false);
    expect(() => vault.requireVaultKey()).toThrow(vault.VaultLockedError);
  });

  it('enables with a passkey and a passphrase, then opens immediately', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();

    const config = await vault.enableVault({
      usePasskey: true,
      usePassphrase: true,
      passphrase: PASSPHRASE
    });

    expect(prfMock.enrolled).toBe(true);
    expect(config.enabled).toBe(true);
    expect(vault.getVaultStatus()).toBe('unlocked');
    expect(vault.hasPasskey()).toBe(true);
    expect(vault.hasPassphrase()).toBe(true);
  });

  it('refuses to enable without any unlock method', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();

    await expect(
      vault.enableVault({ usePasskey: false, usePassphrase: false })
    ).rejects.toThrow();
  });

  it('refuses a too-short recovery passphrase', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();

    await expect(
      vault.enableVault({ usePasskey: false, usePassphrase: true, passphrase: 'short' })
    ).rejects.toThrow();
  });

  it('requires the vault to be open before adding a passphrase', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({ usePasskey: true, usePassphrase: false });

    vault.lockVault();
    expect(vault.getVaultStatus()).toBe('locked');

    await expect(vault.addPassphrase(PASSPHRASE)).rejects.toThrow(vault.VaultLockedError);
  });

  it('unlocks with the passphrase after locking, and rejects a wrong one', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({ usePasskey: false, usePassphrase: true, passphrase: PASSPHRASE });
    vault.lockVault();

    expect(vault.getVaultStatus()).toBe('locked');
    await expect(vault.unlockWithPassphrase('not the passphrase')).rejects.toThrow();

    await vault.unlockWithPassphrase(PASSPHRASE);
    expect(vault.getVaultStatus()).toBe('unlocked');
  });

  it('unlocks with the passkey after locking', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({ usePasskey: true, usePassphrase: true, passphrase: PASSPHRASE });
    vault.lockVault();

    await vault.unlockWithPasskey();
    expect(vault.getVaultStatus()).toBe('unlocked');
  });

  it('survives a reload: the wrapped DEK is enough to open it again', async () => {
    const persistence = createFakePersistence();
    const { vault: first } = await loadVault(persistence);
    await first.loadVaultConfig();
    await first.enableVault({
      usePasskey: false,
      usePassphrase: true,
      passphrase: PASSPHRASE
    });

    // A fresh module instance reading the same persisted config.
    const { vault: second } = await loadVault(persistence);
    await second.loadVaultConfig();
    expect(second.getVaultStatus()).toBe('locked');

    await second.unlockWithPassphrase(PASSPHRASE);
    expect(second.getVaultStatus()).toBe('unlocked');
  });

  it('rotates the recovery passphrase and locks out the old one', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({
      usePasskey: false,
      usePassphrase: true,
      passphrase: PASSPHRASE
    });

    await vault.changePassphrase(PASSPHRASE, 'a brand new passphrase');
    vault.lockVault();

    await expect(vault.unlockWithPassphrase(PASSPHRASE)).rejects.toThrow();
    await vault.unlockWithPassphrase('a brand new passphrase');
    expect(vault.getVaultStatus()).toBe('unlocked');
  });

  it('refuses to rotate without proving the current passphrase', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({
      usePasskey: false,
      usePassphrase: true,
      passphrase: PASSPHRASE
    });

    await expect(
      vault.changePassphrase('wrong current passphrase', 'another passphrase')
    ).rejects.toThrow();
  });

  it('will not drop the last unlock method', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({
      usePasskey: false,
      usePassphrase: true,
      passphrase: PASSPHRASE
    });

    await expect(vault.removePassphrase(PASSPHRASE)).rejects.toThrow();
    expect(vault.hasPassphrase()).toBe(true);
  });

  it('drops the passphrase once a passkey exists', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({
      usePasskey: true,
      usePassphrase: true,
      passphrase: PASSPHRASE
    });

    await vault.removePassphrase(PASSPHRASE);
    expect(vault.hasPassphrase()).toBe(false);
    expect(vault.hasPasskey()).toBe(true);

    // Still reachable with the passkey alone.
    vault.lockVault();
    await vault.unlockWithPasskey();
    expect(vault.getVaultStatus()).toBe('unlocked');
  });

  it('notifies subscribers on every transition', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();

    const seen: string[] = [];
    const unsubscribe = vault.onVaultChange((status) => seen.push(status));

    await vault.enableVault({ usePasskey: false, usePassphrase: true, passphrase: PASSPHRASE });
    vault.lockVault();
    vault.touchVault();

    expect(seen).toEqual(['unlocked', 'locked']);
    unsubscribe();
  });

  it('disabling forgets the vault entirely', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({
      usePasskey: true,
      usePassphrase: true,
      passphrase: PASSPHRASE
    });

    await vault.disableVault();

    expect(vault.getVaultStatus()).toBe('disabled');
    expect(vault.getVaultConfig()).toBeNull();
    expect(() => vault.requireVaultKey()).toThrow(vault.VaultLockedError);
  });

  it('asks the device only once when enabling the passkey', async () => {
    // One Windows/Touch prompt, not two: the vault key is requested while the
    // passkey is created.
    const { vault } = await loadVault();
    await vault.loadVaultConfig();

    const { derivePrfKey } = (await import('./prfVault')) as unknown as {
      derivePrfKey: { mockClear: () => void; mock: { calls: unknown[][] } };
    };
    derivePrfKey.mockClear();

    await vault.enableVault({ usePasskey: true, usePassphrase: true, passphrase: PASSPHRASE });

    expect(vault.hasPasskey()).toBe(true);
    expect(derivePrfKey.mock.calls).toHaveLength(0);
  });

  it('falls back to the passphrase when the device derives no key', async () => {
    prfMock.canDerive = false;

    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({ usePasskey: true, usePassphrase: true, passphrase: PASSPHRASE });

    expect(prfMock.enrolled).toBe(true);
    expect(vault.hasPasskey()).toBe(false);
    expect(vault.hasPassphrase()).toBe(true);

    // No second prompt is triggered while falling back.
    const { derivePrfKey } = (await import('./prfVault')) as unknown as {
      derivePrfKey: { mock: { calls: unknown[][] } };
    };
    expect(derivePrfKey.mock.calls).toHaveLength(0);

    vault.lockVault();
    await vault.unlockWithPassphrase(PASSPHRASE);
    expect(vault.getVaultStatus()).toBe('unlocked');
  });

  it('reports the problem when a passkey was the only option', async () => {
    prfMock.canDerive = false;

    const { vault } = await loadVault();
    await vault.loadVaultConfig();

    await expect(
      vault.enableVault({ usePasskey: true, usePassphrase: false })
    ).rejects.toThrow();
    expect(vault.getVaultStatus()).toBe('disabled');
  });

  it('clamps the auto-lock window', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({ usePasskey: false, usePassphrase: true, passphrase: PASSPHRASE });

    await vault.setAutoLock(5);
    expect(vault.getVaultConfig()?.autoLockSec).toBe(30);

    await vault.setAutoLock(900);
    expect(vault.getVaultConfig()?.autoLockSec).toBe(900);
  });

  it('creates new vaults directly at v3 with hardened KDF and PRF HKDF-SHA3-512', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    const cfg = await vault.enableVault({
      usePasskey: true,
      usePassphrase: true,
      passphrase: PASSPHRASE
    });

    expect(cfg.version).toBe(3);
    expect(cfg.passphrase?.v).toBe(3);
    expect(cfg.passphrase?.kdf).not.toBe('pbkdf2-sha256');
    expect(cfg.prf?.v).toBe(3);
    expect(cfg.prf?.hkdfSalt).toBeTruthy();
    expect(vault.getVaultCryptoSummary()?.isHardenedV3).toBe(true);
  });

  it('auto-upgrades a legacy v2 PBKDF2-SHA-256 vault to v3 upon passphrase unlock', async () => {
    const { createDataKey, encryptField } = await import('./vaultCrypto');
    const { uint8ArrayToBase64 } = await import('./steamCrypto');
    const { key, raw } = await createDataKey();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const material = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(PASSPHRASE),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    const legacyWrapKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: salt as BufferSource, iterations: 600_000, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const legacyConfig = {
      version: 2,
      enabled: true,
      createdAt: new Date().toISOString(),
      autoLockSec: 300,
      check: await encryptField(key, 'vault', 'check', 'steamguard-vault-ok'),
      prf: null,
      passphrase: {
        kdf: 'pbkdf2-sha256',
        salt: uint8ArrayToBase64(salt),
        iterations: 600_000,
        blob: await encryptField(legacyWrapKey, 'vault', 'dek', uint8ArrayToBase64(raw))
      }
    };

    const persistence = createFakePersistence();
    persistence.store.value = legacyConfig;

    const { vault } = await loadVault(persistence);
    await vault.loadVaultConfig();
    expect(vault.getVaultCryptoSummary()?.isHardenedV3).toBe(false);

    // Ensure v3 upgrade finishes BEFORE 'unlocked' is emitted to UI subscribers.
    let v3OnFirstUnlockEmit = false;
    const off = vault.onVaultChange((status) => {
      if (status === 'unlocked') {
        v3OnFirstUnlockEmit = Boolean(vault.getVaultCryptoSummary()?.isHardenedV3);
      }
    });

    await vault.unlockWithPassphrase(PASSPHRASE);
    off();

    expect(v3OnFirstUnlockEmit).toBe(true);
    expect(persistence.store.value.version).toBe(3);
    expect(persistence.store.value.passphrase.v).toBe(3);
    expect(persistence.store.value.passphrase.kdf).not.toBe('pbkdf2-sha256');
    expect(persistence.store.value.passphrase.hkdfSalt).toBeTruthy();
    expect(vault.getVaultCryptoSummary()?.isHardenedV3).toBe(true);

    // Must still reopen cleanly after locking
    vault.lockVault();
    await vault.unlockWithPassphrase(PASSPHRASE);
    expect(vault.getVaultStatus()).toBe('unlocked');
  });

  it('auto-upgrades a legacy v2 raw-PRF vault to v3 upon passkey unlock', async () => {
    const { createDataKey, encryptField } = await import('./vaultCrypto');
    const { uint8ArrayToBase64 } = await import('./steamCrypto');
    const { key, raw } = await createDataKey();
    const legacyPrfKey = await crypto.subtle.importKey(
      'raw',
      prfMock.secret as BufferSource,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const legacyConfig = {
      version: 2,
      enabled: true,
      createdAt: new Date().toISOString(),
      autoLockSec: 300,
      check: await encryptField(key, 'vault', 'check', 'steamguard-vault-ok'),
      prf: {
        credential: { credentialId: 'cred_1' },
        salt: uint8ArrayToBase64(crypto.getRandomValues(new Uint8Array(32))),
        blob: await encryptField(legacyPrfKey, 'vault', 'dek-prf', uint8ArrayToBase64(raw))
      },
      passphrase: null
    };

    const persistence = createFakePersistence();
    persistence.store.value = legacyConfig;

    const { vault } = await loadVault(persistence);
    await vault.loadVaultConfig();
    expect(vault.getVaultCryptoSummary()?.isHardenedV3).toBe(false);

    await vault.unlockWithPasskey();

    expect(persistence.store.value.version).toBe(3);
    expect(persistence.store.value.prf.v).toBe(3);
    expect(persistence.store.value.prf.hkdfSalt).toBeTruthy();
    expect(vault.getVaultCryptoSummary()?.isHardenedV3).toBe(true);

    vault.lockVault();
    await vault.unlockWithPasskey();
    expect(vault.getVaultStatus()).toBe('unlocked');
  });

  it('adds a recovery passphrase transiently without holding raw DEK in memory', async () => {
    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({ usePasskey: true, usePassphrase: false });

    await vault.addPassphrase(PASSPHRASE);
    expect(vault.hasPassphrase()).toBe(true);

    vault.lockVault();
    await vault.unlockWithPassphrase(PASSPHRASE);
    expect(vault.getVaultStatus()).toBe('unlocked');
  });

  it('fails closed with unavailable status when metadata cannot be read', async () => {
    const { vault } = await loadVault();
    vault.markVaultConfigUnavailable();

    expect(vault.getVaultStatus()).toBe('unavailable');
    expect(vault.isVaultConfigLoaded()).toBe(true);
    expect(() => vault.requireVaultKey()).toThrow(vault.VaultLockedError);
  });

  it('upgrades the remaining legacy method in-place when both passkey and passphrase exist', async () => {
    const { createDataKey, encryptField } = await import('./vaultCrypto');
    const { uint8ArrayToBase64 } = await import('./steamCrypto');
    const { key, raw } = await createDataKey();

    // Build a v2 vault with BOTH raw-PRF and PBKDF2-SHA-256
    const legacyPrfKey = await crypto.subtle.importKey(
      'raw',
      prfMock.secret as BufferSource,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const pwSalt = crypto.getRandomValues(new Uint8Array(16));
    const pwMaterial = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(PASSPHRASE),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    const legacyPwKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt: pwSalt as BufferSource, iterations: 600_000, hash: 'SHA-256' },
      pwMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    const persistence = createFakePersistence();
    persistence.store.value = {
      version: 2,
      enabled: true,
      createdAt: new Date().toISOString(),
      autoLockSec: 300,
      check: await encryptField(key, 'vault', 'check', 'steamguard-vault-ok'),
      prf: {
        credential: { credentialId: 'cred_1' },
        salt: uint8ArrayToBase64(crypto.getRandomValues(new Uint8Array(32))),
        blob: await encryptField(legacyPrfKey, 'vault', 'dek-prf', uint8ArrayToBase64(raw))
      },
      passphrase: {
        kdf: 'pbkdf2-sha256',
        salt: uint8ArrayToBase64(pwSalt),
        iterations: 600_000,
        blob: await encryptField(legacyPwKey, 'vault', 'dek', uint8ArrayToBase64(raw))
      }
    };

    const { vault } = await loadVault(persistence);
    await vault.loadVaultConfig();

    // Unlock via passkey -> PRF becomes v3, passphrase is still legacy v2
    await vault.unlockWithPasskey();
    expect(vault.getVaultCryptoSummary()?.legacyPrf).toBe(false);
    expect(vault.getVaultCryptoSummary()?.legacyPassphrase).toBe(true);
    expect(vault.getVaultCryptoSummary()?.isHardenedV3).toBe(false);

    // Upgrade the remaining passphrase in-place without locking
    await vault.upgradePassphraseToV3(PASSPHRASE);
    expect(vault.getVaultCryptoSummary()?.legacyPassphrase).toBe(false);
    expect(vault.getVaultCryptoSummary()?.isHardenedV3).toBe(true);
    expect(persistence.store.value.version).toBe(3);
  });

  it('does not permanently mark PRF unavailable when user cancels the passkey prompt', async () => {
    const prfVault = await import('./prfVault');
    const { VaultError } = await import('./vaultErrors');
    vi.mocked(prfVault.enrollPrfCredential).mockRejectedValueOnce(
      new VaultError('cancelled', 'Prompt dismissed')
    );

    const storageMap = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      }
    });

    const { vault } = await loadVault();
    await vault.loadVaultConfig();
    await vault.enableVault({
      usePasskey: true,
      usePassphrase: true,
      passphrase: PASSPHRASE
    });

    expect(vault.hasPasskey()).toBe(false);
    expect(vault.hasPassphrase()).toBe(true);
    expect(vault.isPrfKnownUnavailable()).toBe(false);

    // Adding a passkey later succeeds cleanly using the current passphrase.
    await vault.addPasskey('SteamGuard user', PASSPHRASE);
    expect(vault.hasPasskey()).toBe(true);
    vi.unstubAllGlobals();
  });
});