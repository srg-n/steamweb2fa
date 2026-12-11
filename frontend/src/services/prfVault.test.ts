/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectPrfSupport, enrollPrfCredential } from './prfVault';

function makeRawId(): ArrayBuffer {
  return new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
}

describe('prfVault: WebAuthn PRF detection and enrollment', () => {
  const originalPKC = (window as any).PublicKeyCredential;
  const originalCreds = navigator.credentials;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    (window as any).PublicKeyCredential = originalPKC;
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: originalCreds
    });
  });

  function stubWebAuthn(options: {
    capabilities?: Record<string, unknown>;
    createResult?: Record<string, unknown>;
    getResult?: Record<string, unknown>;
  }) {
    const createMock = vi.fn(async () => ({
      rawId: makeRawId(),
      getClientExtensionResults: () => options.createResult ?? {}
    }));
    const getMock = vi.fn(async () => ({
      rawId: makeRawId(),
      getClientExtensionResults: () => options.getResult ?? {}
    }));

    (window as any).PublicKeyCredential = {
      isUserVerifyingPlatformAuthenticatorAvailable: vi.fn(async () => true),
      getClientCapabilities: vi.fn(async () => options.capabilities ?? { 'extension:prf': true })
    };
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: { create: createMock, get: getMock }
    });

    return { createMock, getMock };
  }

  it('detects WebAuthn Level 3 extension:prf capability', async () => {
    stubWebAuthn({ capabilities: { 'extension:prf': true } });
    expect((await detectPrfSupport()).usable).toBe(true);

    stubWebAuthn({ capabilities: { 'extension:prf': false } });
    const unsupported = await detectPrfSupport();
    expect(unsupported.usable).toBe(false);
    expect(unsupported.reason).toBe('prf_unsupported');
  });

  it('uses create-time PRF output in a single prompt when returned', async () => {
    const keyBytes = new Uint8Array(32).fill(11);
    const { createMock, getMock } = stubWebAuthn({
      createResult: { prf: { enabled: true, results: { first: keyBytes.buffer } } }
    });

    const salt = new Uint8Array(32).fill(1);
    const enrolled = await enrollPrfCredential('tester', salt);

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(getMock).not.toHaveBeenCalled();
    expect(enrolled.prfKey).toEqual(keyBytes);
  });

  it('falls back to assertion get() when create() reports prf.enabled without results.first (Windows Hello TPM)', async () => {
    const keyBytes = new Uint8Array(32).fill(22);
    const { createMock, getMock } = stubWebAuthn({
      createResult: { prf: { enabled: true } },
      getResult: { prf: { results: { first: keyBytes.buffer } } }
    });

    const salt = new Uint8Array(32).fill(2);
    const enrolled = await enrollPrfCredential('tester', salt);

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(enrolled.prfKey).toEqual(keyBytes);
  });

  it('skips assertion get() when create() explicitly reports prf.enabled === false', async () => {
    const { createMock, getMock } = stubWebAuthn({
      createResult: { prf: { enabled: false } }
    });

    const salt = new Uint8Array(32).fill(3);
    const enrolled = await enrollPrfCredential('tester', salt);

    expect(createMock).toHaveBeenCalledTimes(1);
    expect(getMock).not.toHaveBeenCalled();
    expect(enrolled.prfKey).toBeUndefined();
  });
});
