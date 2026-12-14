import { describe, expect, it } from 'vitest';
import { classifyConfirmationType } from './steamClient';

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
