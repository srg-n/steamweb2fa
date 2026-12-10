import { describe, it, expect, vi } from 'vitest';
import { extractSteamIdFromToken, isAllowedSteamTransferUrl, SteamAuthService } from './steamAuth';
import type { StoredAccount, AppSettings } from './storage';

describe('extractSteamIdFromToken', () => {
  it('returns null for empty or invalid token strings', () => {
    expect(extractSteamIdFromToken('')).toBeNull();
    expect(extractSteamIdFromToken('not-a-jwt')).toBeNull();
    expect(extractSteamIdFromToken(null as any)).toBeNull();
    expect(extractSteamIdFromToken(undefined as any)).toBeNull();
  });

  it('correctly extracts 17-digit 64-bit SteamID from JWT payload sub claim', () => {
    // Header: {"alg":"none"}
    // Payload: {"sub":"76561198012345678","exp":1800000000}
    const token = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiI3NjU2MTE5ODAxMjM0NTY3OCIsImV4cCI6MTgwMDAwMDAwMH0.sig';
    expect(extractSteamIdFromToken(token)).toBe('76561198012345678');
  });

  it('handles base64url characters (- and _) correctly', () => {
    // Payload: {"sub":"76561198099999999","data":"???---___"}
    const header = btoa(JSON.stringify({ alg: 'none' })).replace(/=/g, '');
    const payload = btoa(JSON.stringify({ sub: '76561198099999999', foo: 'bar_baz-qux' }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');
    const token = `${header}.${payload}.sig`;
    expect(extractSteamIdFromToken(token)).toBe('76561198099999999');
  });

  it('returns null if token payload lacks sub or has invalid format', () => {
    const header = btoa(JSON.stringify({ alg: 'none' }));
    const payload = btoa(JSON.stringify({ other: 'value' }));
    expect(extractSteamIdFromToken(`${header}.${payload}.sig`)).toBeNull();
  });
});

describe('SteamAuthService session refresh', () => {
  const service = new SteamAuthService();
  const dummySettings: AppSettings = {
    theme: 'dark',
    language: 'tr',
    timeOffsetSec: 0,
    lastTimeSync: null,
    autoRefreshTradesSec: 30,
    vibrateOnCopy: false,
    compactView: false
  };

  it('returns error if refreshToken is missing', async () => {
    const account: StoredAccount = {
      id: 'acc_1',
      alias: 'Main',
      accountName: 'testuser',
      steamid: '76561198012345678',
      sharedSecret: 'dummy_shared',
      identitySecret: 'dummy_identity',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const res = await service.refreshWithRefreshToken(account, dummySettings);
    expect(res.success).toBe(false);
    expect(res.error).toContain('refreshToken');
  });

  it('returns error if refreshToken is expired', async () => {
    // JWT with exp in the past (1000)
    const header = btoa(JSON.stringify({ alg: 'none' })).replace(/=/g, '');
    const payload = btoa(JSON.stringify({ sub: '76561198012345678', exp: 1000 })).replace(/=/g, '');
    const expiredToken = `${header}.${payload}.sig`;

    const account: StoredAccount = {
      id: 'acc_1',
      alias: 'Main',
      accountName: 'testuser',
      steamid: '76561198012345678',
      sharedSecret: 'dummy_shared',
      identitySecret: 'dummy_identity',
      session: {
        refreshToken: expiredToken
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    const res = await service.refreshWithRefreshToken(account, dummySettings);
    expect(res.success).toBe(false);
    expect(res.error).toContain('süresi dolmuş');
  });

  it('verifyWebSessionCookie does not throw ReferenceError for refreshToken', async () => {
    const account: StoredAccount = {
      id: 'acc_1',
      alias: 'Main',
      accountName: 'testuser',
      steamid: '76561198012345678',
      sharedSecret: 'dummy_shared',
      identitySecret: 'dummy_secret',
      session: {
        refreshToken: 'dummy_token'
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    // Mock fetch to simulate successful mobileconf/getlist response
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, conf: [] })
    } as any);

    try {
      await expect(
        service.verifyWebSessionCookie(account, 'dummyCookie', 'dummySessionId', dummySettings)
      ).resolves.not.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('isAllowedSteamTransferUrl', () => {
  it('allows HTTPS Steam origins', () => {
    expect(isAllowedSteamTransferUrl('https://steamcommunity.com/login/settoken')).toBe(true);
    expect(isAllowedSteamTransferUrl('https://store.steampowered.com/login/settoken')).toBe(true);
    expect(isAllowedSteamTransferUrl('https://help.steampowered.com/login/settoken')).toBe(true);
    expect(isAllowedSteamTransferUrl('https://steam.tv/login/settoken')).toBe(true);
  });

  it('rejects non-HTTPS and non-Steam or spoofed URLs', () => {
    expect(isAllowedSteamTransferUrl('http://steamcommunity.com/login/settoken')).toBe(false);
    expect(isAllowedSteamTransferUrl('https://evil.com/login/settoken')).toBe(false);
    expect(isAllowedSteamTransferUrl('https://steamcommunity.com.evil.com/login/settoken')).toBe(false);
    expect(isAllowedSteamTransferUrl('https://evil.com/?r=https://steamcommunity.com')).toBe(false);
    expect(isAllowedSteamTransferUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedSteamTransferUrl('not-a-url')).toBe(false);
  });
});
