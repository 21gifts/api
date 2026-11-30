import { describe, expect, it } from 'vitest';
import {
  SATS_PER_BTC,
  SHOWN_FIAT_SPOT_TOLERANCE_PERCENT,
  checkShownFiatAgainstSpot,
  crossForPaymentDay,
  type FiatAmounts,
  fiatFromSats,
  fiatFromUsd,
  normalizeAmountUsd,
  paymentRateDays,
  quoteFromLargestSibling,
  shownFiatFromBody,
  spotFiatFromSats,
  parseUsdPerBtc,
  satsToBtcString,
  satsToUsdCents,
  usdCentsToFiatCents,
  usdCentsToString,
  usdToMsat,
} from '@/lib/money';

describe('usdToMsat', () => {
  it('uses the Fond whole-satoshi half-up conversion', () => {
    expect(usdToMsat('1.00', '100000')).toBe(1_000_000);
    expect(usdToMsat('1.005', '67000000')).toBe(2000);
    expect(usdToMsat('0.004', '100000')).toBe(4000);
  });

  it('returns null for unusable, non-positive, or overflowing values', () => {
    expect(usdToMsat('nope', '100000')).toBeNull();
    expect(usdToMsat('1.00', 'nope')).toBeNull();
    expect(usdToMsat('0', '100000')).toBeNull();
    expect(usdToMsat('1.00', '0')).toBeNull();
    expect(usdToMsat('999999999999999999', '0.000000000001')).toBeNull();
  });
});

describe('normalizeAmountUsd', () => {
  it('normalizes integer-cent USD values and rejects unusable values', () => {
    expect(normalizeAmountUsd('5')).toBe('5.00');
    expect(normalizeAmountUsd('5.1')).toBe('5.10');
    expect(normalizeAmountUsd('0')).toBeNull();
    expect(normalizeAmountUsd('100000.01')).toBeNull();
    expect(normalizeAmountUsd('5.001')).toBeNull();
  });
});

describe('shownFiatFromBody', () => {
  it('stays unpinned when the client sends no fiat keys', () => {
    expect(shownFiatFromBody({})).toEqual({ pinned: false });
  });

  it('pins the shown amounts and treats a missing sibling as null', () => {
    expect(shownFiatFromBody({ amountUsd: '5', amountChf: null })).toEqual({
      pinned: true,
      fiat: { usd: '5.00', chf: null, eur: null, php: null },
    });
  });

  it('accepts a zero shown amount and rejects an unusable string', () => {
    expect(shownFiatFromBody({ amountUsd: '0.00' })).toEqual({
      pinned: true,
      fiat: { usd: '0.00', chf: null, eur: null, php: null },
    });
    expect(shownFiatFromBody({ amountUsd: 'nope' })).toBeNull();
  });

  it('accepts a large peso and rejects an over-cap dollar or an unsafe cross', () => {
    expect(shownFiatFromBody({ amountUsd: '5.00', amountPhp: '500000.00' })).toEqual({
      pinned: true,
      fiat: { usd: '5.00', chf: null, eur: null, php: '500000.00' },
    });
    expect(shownFiatFromBody({ amountUsd: '100000.01' })).toBeNull();
    expect(shownFiatFromBody({ amountChf: '1.001' })).toBeNull();
    expect(shownFiatFromBody({ amountEur: '9007199254740993' })).toBeNull();
  });
});

describe('checkShownFiatAgainstSpot', () => {
  const rates = { USD: '50000.00', CHF: '45000', EUR: '46000.0', PHP: '2800000.00' };
  const fiat = (over: Partial<FiatAmounts>): FiatAmounts => ({
    usd: null,
    chf: null,
    eur: null,
    php: null,
    ...over,
  });

  it('uses a 10 percent tolerance', () => {
    expect(SHOWN_FIAT_SPOT_TOLERANCE_PERCENT).toBe(10);
  });

  it('allows each currency up to the exact spot value plus the tolerance, never rounded up', () => {
    // 1000 sats: 0.50 USD, 0.45 CHF, 0.46 EUR, 28.00 PHP; plus 10 %:
    // 55 cents, 49.5 cents, 50.6 cents, 3080 centavos.
    expect(
      checkShownFiatAgainstSpot(
        fiat({ usd: '0.55', chf: '0.49', eur: '0.50', php: '30.80' }),
        1000,
        rates,
      ),
    ).toBe('within');
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.56' }), 1000, rates)).toBe('above');
    // 49.5 cents is not rounded up to 50.
    expect(checkShownFiatAgainstSpot(fiat({ chf: '0.50' }), 1000, rates)).toBe('above');
    expect(checkShownFiatAgainstSpot(fiat({ eur: '0.51' }), 1000, rates)).toBe('above');
    expect(checkShownFiatAgainstSpot(fiat({ php: '30.81' }), 1000, rates)).toBe('above');
  });

  it('flags 1 sat that claims a large amount or even one cent', () => {
    // 1 sat = 0.0005 USD; plus 10 % is 0.055 cents, so only 0.00 fits.
    expect(checkShownFiatAgainstSpot(fiat({ php: '999999.00' }), 1, rates)).toBe('above');
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.01' }), 1, rates)).toBe('above');
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.00' }), 1, rates)).toBe('within');
  });

  it('checks a cent against the exact sats at the smallest amounts', () => {
    // 1 cent = 20 sats at 50 000 USD/BTC. 18 sats * 1.10 = 0.99 cents; 19 sats = 1.045 cents.
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.01' }), 18, rates)).toBe('above');
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.01' }), 19, rates)).toBe('within');
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.01' }), 20, rates)).toBe('within');
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.02' }), 20, rates)).toBe('above');
  });

  it('lets many tiny gifts claim no more than their sats are worth plus the tolerance', () => {
    // 500 gifts of 1 sat are worth 0.25 USD. None may show a cent, so together
    // they claim 0.00 toward a 5.00 goal instead of 5.00.
    let claimedCents = 0;
    for (let i = 0; i < 500; i += 1) {
      if (checkShownFiatAgainstSpot(fiat({ usd: '0.01' }), 1, rates) === 'within') {
        claimedCents += 1;
      }
    }
    expect(claimedCents).toBe(0);
    // The smallest gift that may show a cent is 19 sats (0.95 cents), so 500
    // such gifts claim 5.00 for 4.75 USD of sats, within 4.75 * 1.10 = 5.225.
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.01' }), 19, rates)).toBe('within');
  });

  it('needs no rate for an amount that claims nothing', () => {
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.00' }), 1, null)).toBe('within');
    expect(checkShownFiatAgainstSpot(fiat({}), 1, null)).toBe('within');
    expect(checkShownFiatAgainstSpot(fiat({ usd: 'nope' }), 1, null)).toBe('within');
  });

  it('is unchecked without a quote, without a rate, or with an unusable rate', () => {
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.50' }), 1000, null)).toBe('unchecked');
    expect(checkShownFiatAgainstSpot(fiat({ php: '28.00' }), 1000, { USD: '50000' })).toBe(
      'unchecked',
    );
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.50' }), 1000, { USD: '050000' })).toBe(
      'unchecked',
    );
    expect(checkShownFiatAgainstSpot(fiat({ usd: '0.50' }), 1000, { USD: '0' })).toBe('unchecked');
  });

  it('reports above even when another currency is unchecked', () => {
    expect(
      checkShownFiatAgainstSpot(fiat({ usd: '0.50', php: '999999.00' }), 1000, { PHP: '2800000' }),
    ).toBe('above');
  });
});

describe('spotFiatFromSats', () => {
  const rates = { USD: '50000.00', CHF: '45000', EUR: '46000.5', PHP: '2800000' };

  it('prices sats at the spot, rounded down to a cent', () => {
    expect(spotFiatFromSats(1000, rates)).toEqual({
      usd: '0.50',
      chf: '0.45',
      eur: '0.46',
      php: '28.00',
    });
    // 19 sats = 0.95 US cents; 1 sat = 2.8 PHP cents.
    expect(spotFiatFromSats(19, rates)).toMatchObject({ usd: '0.00' });
    expect(spotFiatFromSats(1, rates)).toMatchObject({ php: '0.02' });
    expect(spotFiatFromSats(10_000_000, rates)).toMatchObject({ php: '280000.00' });
  });

  it('is never above what the shown-amount check accepts', () => {
    for (const sats of [1, 18, 19, 20, 999, 1000, 123_457]) {
      expect(checkShownFiatAgainstSpot(spotFiatFromSats(sats, rates), sats, rates)).toBe('within');
    }
  });

  it('leaves a currency without a usable rate null', () => {
    expect(spotFiatFromSats(1000, { USD: '50000', CHF: '0', EUR: 'nope' })).toEqual({
      usd: '0.50',
      chf: null,
      eur: null,
      php: null,
    });
  });
});

describe('paymentRateDays', () => {
  it('returns the payment day and the previous nine', () => {
    const days = paymentRateDays('2026-10-08');
    expect(days).toHaveLength(10);
    expect(days[0]).toBe('2026-10-08');
    expect(days[1]).toBe('2026-10-07');
    expect(days[9]).toBe('2026-09-29');
  });

  it('clamps the window and rejects a day that is not a calendar date', () => {
    expect(paymentRateDays('2026-10-08', 3)).toEqual(['2026-10-08', '2026-10-07', '2026-10-06']);
    expect(paymentRateDays('2026-10-08', 0)).toEqual(['2026-10-08']);
    expect(paymentRateDays('2026-10-08', 40)).toHaveLength(10);
    expect(paymentRateDays('2026-10-08', Number.NaN)).toHaveLength(10);
    expect(paymentRateDays('nope')).toEqual([]);
    expect(paymentRateDays('2026-02-31')).toEqual([]);
    expect(paymentRateDays('2026-02-29')).toEqual([]);
    expect(paymentRateDays('2024-02-29')).toEqual([
      '2024-02-29',
      '2024-02-28',
      '2024-02-27',
      '2024-02-26',
      '2024-02-25',
      '2024-02-24',
      '2024-02-23',
      '2024-02-22',
      '2024-02-21',
      '2024-02-20',
    ]);
  });
});

describe('crossForPaymentDay', () => {
  it('fills each quote from the nearest day on or before the payment', () => {
    const book = new Map([
      ['2026-10-08', { CHF: '0.80' }],
      ['2026-10-07', { EUR: '0.90', PHP: '50' }],
      ['2026-10-09', { PHP: '99' }],
    ]);
    expect(crossForPaymentDay(book, '2026-10-08')).toEqual({
      CHF: '0.80',
      EUR: '0.90',
      PHP: '50',
    });
    expect(crossForPaymentDay(new Map(), '2026-10-08')).toEqual({});
    expect(
      crossForPaymentDay(
        new Map([
          ['2026-10-08', { PHP: 'nope', CHF: '0' }],
          ['2026-10-07', { PHP: '50', CHF: '0.80' }],
        ]),
        '2026-10-08',
      ),
    ).toEqual({ PHP: '50', CHF: '0.80' });
  });
});

describe('quoteFromLargestSibling', () => {
  it('scales from the largest positive reference and rounds half up', () => {
    const refs = [
      { usd: '1.00', quote: '60.00' },
      { usd: '3.00', quote: '188.43' },
      { usd: '0.00', quote: '999.00' },
      { usd: '10.00', quote: '0.00' },
    ];
    expect(quoteFromLargestSibling('1.00', refs)).toBe('62.81');
    expect(quoteFromLargestSibling('1.00', [{ usd: '3.00', quote: '2.50' }])).toBe('0.83');
    expect(quoteFromLargestSibling('1.00', [{ usd: '2.00', quote: '0.01' }])).toBe('0.01');
    expect(quoteFromLargestSibling('3.00', [{ usd: '3.00', quote: '2.68' }])).toBe('2.68');
  });

  it('returns null for an unusable amount and does not throw', () => {
    expect(quoteFromLargestSibling('1.00', [])).toBeNull();
    expect(quoteFromLargestSibling('0.00', [{ usd: '3.00', quote: '1.00' }])).toBeNull();
    expect(quoteFromLargestSibling('nope', [{ usd: '3.00', quote: '1.00' }])).toBeNull();
    expect(quoteFromLargestSibling('1.00', [{ usd: 'nope', quote: '1.00' }])).toBeNull();
    expect(
      quoteFromLargestSibling('90071992547409.91', [{ usd: '1.00', quote: '90071992547409.91' }]),
    ).toBeNull();
  });

  it('keeps the first reference when two have the same USD amount', () => {
    expect(
      quoteFromLargestSibling('1.00', [
        { usd: '3.00', quote: '188.43' },
        { usd: '3.00', quote: '180.00' },
      ]),
    ).toBe('62.81');
  });
});

describe('fiatFromUsd', () => {
  it('freezes USD and available crosses', () => {
    expect(fiatFromUsd('5.00', { CHF: '0.80', EUR: '0.90', PHP: '50' })).toEqual({
      usd: '5.00',
      chf: '4.00',
      eur: '4.50',
      php: '250.00',
    });
  });

  it('keeps missing crosses null', () => {
    expect(fiatFromUsd('5.00', {})).toEqual({ usd: '5.00', chf: null, eur: null, php: null });
  });

  it('rejects a non-normalized amount', () => {
    expect(() => fiatFromUsd('nope', {})).toThrow('amountUsd must be normalized');
  });
});

describe('fiatFromSats', () => {
  it('freezes spot USD and available crosses', () => {
    expect(fiatFromSats(1000, '100000', { CHF: '0.80' })).toEqual({
      usd: '1.00',
      chf: '0.80',
      eur: null,
      php: null,
    });
  });
});

describe('SATS_PER_BTC', () => {
  it('is 100 million', () => {
    expect(SATS_PER_BTC).toBe(100_000_000);
  });
});

describe('satsToBtcString', () => {
  it('formats zero and small amounts with eight decimals', () => {
    expect(satsToBtcString(0)).toBe('0.00000000');
    expect(satsToBtcString(1000)).toBe('0.00001000');
    expect(satsToBtcString(1)).toBe('0.00000001');
  });

  it('formats whole bitcoins', () => {
    expect(satsToBtcString(SATS_PER_BTC)).toBe('1.00000000');
    expect(satsToBtcString(SATS_PER_BTC + 50)).toBe('1.00000050');
  });

  it('rejects non-integers and negatives', () => {
    expect(() => satsToBtcString(1.5)).toThrow(/non-negative integer/);
    expect(() => satsToBtcString(-1)).toThrow(/non-negative integer/);
    expect(() => satsToBtcString(Number.NaN)).toThrow(/non-negative integer/);
  });
});

describe('parseUsdPerBtc', () => {
  it('scales rates with up to eight fractional digits', () => {
    expect(parseUsdPerBtc('95000')).toBe(9_500_000_000_000n);
    expect(parseUsdPerBtc('95000.12')).toBe(9_500_012_000_000n);
    expect(parseUsdPerBtc('0.00000001')).toBe(1n);
  });

  it('rounds half-up when more than eight fractional digits', () => {
    expect(parseUsdPerBtc('1.123456784')).toBe(112_345_678n);
    expect(parseUsdPerBtc('1.123456785')).toBe(112_345_679n);
  });

  it('rejects invalid or non-positive rates', () => {
    expect(() => parseUsdPerBtc('')).toThrow(/invalid/);
    expect(() => parseUsdPerBtc('0')).toThrow(/invalid/);
    expect(() => parseUsdPerBtc('0.0')).toThrow(/invalid/);
    expect(() => parseUsdPerBtc('-1')).toThrow(/invalid/);
    expect(() => parseUsdPerBtc('1e5')).toThrow(/invalid/);
    expect(() => parseUsdPerBtc('00.1')).toThrow(/invalid/);
    expect(() => parseUsdPerBtc('.5')).toThrow(/invalid/);
  });
});

describe('satsToUsdCents', () => {
  it('converts at a round USD-per-BTC rate', () => {
    // 1000 sats at $100_000/BTC → $1.00 → 100 cents
    expect(satsToUsdCents(1000, '100000')).toBe(100);
    // 1 BTC at $95_000.12 → 9_500_012 cents
    expect(satsToUsdCents(SATS_PER_BTC, '95000.12')).toBe(9_500_012);
  });

  it('rounds half-up to the nearest cent', () => {
    // Choose sats * rate so fractional cents are exactly .5
    // 1 sat at $50_000/BTC = $0.0005 = 0.05 cents → rounds to 0
    expect(satsToUsdCents(1, '50000')).toBe(0);
    // 1 sat at $150_000/BTC = $0.0015 = 0.15 cents → rounds to 0
    expect(satsToUsdCents(1, '150000')).toBe(0);
    // 5 sats at $100_000/BTC = $0.005 = 0.5 cents → half-up to 1
    expect(satsToUsdCents(5, '100000')).toBe(1);
  });

  it('rejects bad sats', () => {
    expect(() => satsToUsdCents(-1, '100000')).toThrow(/non-negative integer/);
    expect(() => satsToUsdCents(1.2, '100000')).toThrow(/non-negative integer/);
  });

  it('throws when cents exceed MAX_SAFE_INTEGER', () => {
    expect(() => satsToUsdCents(100_000_000, '100000000000000')).toThrow(/usd cents overflow/);
  });
});

describe('usdCentsToFiatCents', () => {
  it('converts USD cents at CHF, EUR, and PHP rates', () => {
    expect(usdCentsToFiatCents(100, '0.80')).toBe(80);
    expect(usdCentsToFiatCents(100, '0.90')).toBe(90);
    expect(usdCentsToFiatCents(100, '50')).toBe(5000);
  });

  it('rounds half-up to the nearest quote cent', () => {
    expect(usdCentsToFiatCents(1, '0.5')).toBe(1);
    expect(usdCentsToFiatCents(1, '0.4')).toBe(0);
  });

  it('rejects negative / non-integer cents', () => {
    expect(() => usdCentsToFiatCents(-1, '0.80')).toThrow(/non-negative integer/);
    expect(() => usdCentsToFiatCents(1.2, '0.80')).toThrow(/non-negative integer/);
    expect(() => usdCentsToFiatCents(Number.NaN, '0.80')).toThrow(/non-negative integer/);
  });

  it('rejects an invalid rate', () => {
    expect(() => usdCentsToFiatCents(100, '0')).toThrow(/invalid/);
    expect(() => usdCentsToFiatCents(100, '-1')).toThrow(/invalid/);
  });

  it('throws when rounded cents exceed MAX_SAFE_INTEGER', () => {
    expect(() => usdCentsToFiatCents(Number.MAX_SAFE_INTEGER, '2')).toThrow(/fiat cents overflow/);
  });
});

describe('usdCentsToString', () => {
  it('formats cents with two decimals', () => {
    expect(usdCentsToString(0)).toBe('0.00');
    expect(usdCentsToString(1)).toBe('0.01');
    expect(usdCentsToString(123_456)).toBe('1234.56');
  });

  it('rejects non-integers and negatives', () => {
    expect(() => usdCentsToString(-1)).toThrow(/non-negative integer/);
    expect(() => usdCentsToString(1.5)).toThrow(/non-negative integer/);
  });
});
