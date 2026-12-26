import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyConfirmationType, SteamClient } from './steamClient';
import type { AppSettings, StoredAccount } from './storage';

describe('classifyConfirmationType', () => {
  it('maps Steam EConfirmationType 2 to trade regardless of headline language', () => {
    expect(classifyConfirmationType(2, 'Takas Teklifi')).toBe('trade');
    expect(classifyConfirmationType(2, 'Trade Offer')).toBe('trade');
  });

  it('maps Steam EConfirmationType 3 (MarketListing) and 12 (BuyOrder) to market, never login', () => {
    expect(classifyConfirmationType(3, 'Market - Listing')).toBe('market');
    expect(classifyConfirmationType(3, 'Topluluk Pazarı - Listeleme')).toBe('market');
    expect(classifyConfirmationType(12, 'Buy Order')).toBe('market');
  });

  it('maps sensitive account change types (5, 6, 9) to other so auto-confirm never accepts them', () => {
    expect(classifyConfirmationType(5, 'Phone Number Change')).toBe('other');
    expect(classifyConfirmationType(6, 'Account Recovery')).toBe('other');
    expect(classifyConfirmationType(9, 'API Key')).toBe('other');
  });

  it('falls back to headline text when numeric type is generic or unknown', () => {
    expect(classifyConfirmationType(1, 'Sign in to Steam')).toBe('login');
    expect(classifyConfirmationType(1, 'Sell on Market')).toBe('market');
    expect(classifyConfirmationType(1, 'Trade Confirmation')).toBe('trade');
    expect(classifyConfirmationType(NaN, 'Unknown prompt')).toBe('other');
  });
});

describe('SteamClient.respondToLegacyConfirmationsBatch', () => {
  const client = new SteamClient();
  const account: StoredAccount = {
    id: 'acc_1',
    alias: 'Main',
    accountName: 'tester',
    steamid: '76561198000000001',
    sharedSecret: 'c2hhcmVkc2VjcmV0',
    identitySecret: 'aWRlbnRpdHlzZWNyZXQ=',
    session: {
      steamLoginSecure: '76561198000000001%7C%7Ctoken123',
      sessionid: 'abc123'
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  const settings: AppSettings = {
    theme: 'dark',
    language: 'tr',
    timeOffsetSec: 0,
    lastTimeSync: null,
    autoRefreshTradesSec: 30,
    vibrateOnCopy: false,
    compactView: false,
    corsProxyUrl: 'https://proxy.example.workers.dev/',
    corsProxySecret: 'secret-token'
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends multiple confirmations in one POST /mobileconf/multiajaxop request', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true })
    }));
    vi.stubGlobal('fetch', fetchMock);

    const ok = await client.respondToLegacyConfirmationsBatch(
      account,
      [
        { id: '101', nonce: 'n101' },
        { id: '102', nonce: 'n102' },
        { id: '103', nonce: 'n103' }
      ],
      true,
      settings
    );

    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://proxy.example.workers.dev/https://steamcommunity.com/mobileconf/multiajaxop');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect((init.headers as Record<string, string>)['X-Proxy-Secret']).toBe('secret-token');
    expect((init.headers as Record<string, string>)['X-Steam-Cookie']).toContain('steamLoginSecure=76561198000000001%7C%7Ctoken123');

    const params = new URLSearchParams(String(init.body));
    expect(params.get('op')).toBe('allow');
    expect(params.get('tag')).toBe('allow');
    expect(params.get('a')).toBe('76561198000000001');
    expect(params.getAll('cid[]')).toEqual(['101', '102', '103']);
    expect(params.getAll('ck[]')).toEqual(['n101', 'n102', 'n103']);
  });

  it('uses single GET /mobileconf/ajaxop when batch has 1 item', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true })
    }));
    vi.stubGlobal('fetch', fetchMock);

    const ok = await client.respondToLegacyConfirmationsBatch(
      account,
      [{ id: '201', nonce: 'n201' }],
      false,
      settings
    );

    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('https://steamcommunity.com/mobileconf/ajaxop?');
    expect(url).toContain('op=cancel');
    expect(url).toContain('cid=201');
    expect(init.method).toBe('GET');
  });
});
