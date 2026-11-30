/**
 * Satoshi / BTC / USD / fiat money helpers.
 *
 * All USD and fiat math uses BigInt scaled integers — no IEEE division for money.
 */

/** Satoshis in one bitcoin. */
export const SATS_PER_BTC = 100_000_000;

/** Positive decimal text accepted for a USD amount and a BTC-USD spot. */
const POSITIVE_DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** Split decimal text into an integer numerator and a power-of-ten scale. */
function decimalParts(text: string): { numerator: bigint; scale: number } | null {
  const value = text.trim();
  if (!POSITIVE_DECIMAL_RE.test(value)) {
    return null;
  }
  const dot = value.indexOf('.');
  const whole = dot < 0 ? value : value.slice(0, dot);
  const fraction = dot < 0 ? '' : value.slice(dot + 1);
  return { numerator: BigInt(`${whole}${fraction}`), scale: fraction.length };
}

/** Round a non-negative fraction half up, using integer division only. */
function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  return (numerator % denominator) * 2n >= denominator ? quotient + 1n : quotient;
}

/**
 * Convert a USD decimal amount at a BTC-USD spot to millisatoshis.
 *
 * @param amountUsd - Positive USD decimal text.
 * @param spot - Positive USD-per-BTC decimal text.
 * @returns Whole-satoshi, half-up conversion in millisatoshis, or `null` for
 * unusable input or overflow.
 */
export function usdToMsat(amountUsd: string, spot: string): number | null {
  const usd = decimalParts(amountUsd);
  const btc = decimalParts(spot);
  if (usd === null || btc === null || usd.numerator <= 0n || btc.numerator <= 0n) {
    return null;
  }
  const scale = Math.max(usd.scale, btc.scale);
  const usdScaled = usd.numerator * 10n ** BigInt(scale - usd.scale);
  const spotScaled = btc.numerator * 10n ** BigInt(scale - btc.scale);
  const sats = roundHalfUp(usdScaled * BigInt(SATS_PER_BTC), spotScaled);
  const amountMsat = sats * 1000n;
  if (amountMsat > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(amountMsat);
}

/** `sats * usd_scaled_8 / 10^14` yields USD cents before rounding. */
const CENTS_DIVISOR = 100_000_000_000_000n; // 10^14

/** `usdCents * rate_scaled_8 / 10^8` yields quote cents before rounding. */
const FIAT_CENTS_DIVISOR = 100_000_000n; // 10^8

/**
 * Format whole satoshis as a BTC string with eight decimal places.
 *
 * @param sats - Non-negative integer satoshis.
 * @returns BTC amount, e.g. `"0.00001000"`.
 * @throws If `sats` is not a non-negative integer.
 */
export function satsToBtcString(sats: number): string {
  if (!Number.isInteger(sats) || sats < 0) {
    throw new Error('sats must be a non-negative integer');
  }
  const whole = Math.floor(sats / SATS_PER_BTC);
  const frac = sats % SATS_PER_BTC;
  return `${whole}.${String(frac).padStart(8, '0')}`;
}

/**
 * Parse a USD-per-BTC rate string into an 8-decimal scaled integer.
 *
 * Extra fractional digits beyond eight are rounded half-up. Values `<= 0`
 * and non-decimal shapes throw.
 *
 * @param rate - Decimal string, e.g. `"95000.12"`.
 * @returns `rate * 10^8` as `bigint`.
 * @throws If the rate is invalid or not strictly positive.
 */
export function parseUsdPerBtc(rate: string): bigint {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(rate)) {
    throw new Error('invalid usd per btc rate');
  }
  const dot = rate.indexOf('.');
  const intPart = dot < 0 ? rate : rate.slice(0, dot);
  const fracRaw = dot < 0 ? '' : rate.slice(dot + 1);

  let scaled: bigint;
  if (fracRaw.length <= 8) {
    scaled = BigInt(intPart + fracRaw.padEnd(8, '0'));
  } else {
    const keep = fracRaw.slice(0, 8);
    const ninth = fracRaw.charCodeAt(8) - 48;
    scaled = BigInt(intPart + keep);
    if (ninth >= 5) {
      scaled += 1n;
    }
  }

  if (scaled <= 0n) {
    throw new Error('invalid usd per btc rate');
  }
  return scaled;
}

/**
 * Convert satoshis to USD cents at a given USD-per-BTC rate (half-up).
 *
 * Formula: `round_half_up(sats * usd_scaled_8 / 10^14)` using BigInt only.
 *
 * @param sats - Non-negative integer satoshis.
 * @param usdPerBtc - USD per BTC decimal string.
 * @returns USD cents as a number.
 * @throws If `sats` is invalid, the rate cannot be parsed, or rounded cents exceed `Number.MAX_SAFE_INTEGER`.
 */
export function satsToUsdCents(sats: number, usdPerBtc: string): number {
  if (!Number.isInteger(sats) || sats < 0) {
    throw new Error('sats must be a non-negative integer');
  }
  const usdScaled8 = parseUsdPerBtc(usdPerBtc);
  const numer = BigInt(sats) * usdScaled8;
  const quot = numer / CENTS_DIVISOR;
  const rem = numer % CENTS_DIVISOR;
  const rounded = rem * 2n >= CENTS_DIVISOR ? quot + 1n : quot;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('usd cents overflow');
  }
  return Number(rounded);
}

/**
 * Convert USD cents to quote cents at a quote-per-USD rate (half-up).
 *
 * Formula: `round_half_up(usdCents * rate_scaled_8 / 10^8)` using BigInt
 * only. `rate_scaled_8` is {@link parseUsdPerBtc} (same decimal grammar).
 *
 * @param usdCents - Non-negative integer USD cents.
 * @param quotePerUsd - Quote per 1 USD decimal string (e.g. `"0.80"` CHF).
 * @returns Quote cents as a number.
 * @throws If `usdCents` is invalid, the rate cannot be parsed, or rounded
 *   cents exceed `Number.MAX_SAFE_INTEGER`.
 */
export function usdCentsToFiatCents(usdCents: number, quotePerUsd: string): number {
  if (!Number.isInteger(usdCents) || usdCents < 0) {
    throw new Error('cents must be a non-negative integer');
  }
  const rateScaled8 = parseUsdPerBtc(quotePerUsd);
  const numer = BigInt(usdCents) * rateScaled8;
  const quot = numer / FIAT_CENTS_DIVISOR;
  const rem = numer % FIAT_CENTS_DIVISOR;
  const rounded = rem * 2n >= FIAT_CENTS_DIVISOR ? quot + 1n : quot;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('fiat cents overflow');
  }
  return Number(rounded);
}

/**
 * Format integer USD cents as a dollar string with two decimal places.
 *
 * Also used for CHF/EUR/PHP display strings (all two decimal places).
 *
 * @param cents - Non-negative integer cents.
 * @returns Dollar amount, e.g. `"1234.56"`.
 * @throws If `cents` is not a non-negative integer.
 */
export function usdCentsToString(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) {
    throw new Error('cents must be a non-negative integer');
  }
  const dollars = Math.floor(cents / 100);
  const rem = cents % 100;
  return `${dollars}.${String(rem).padStart(2, '0')}`;
}

/**
 * USD plus optional CHF/EUR/PHP strings stored at payment time.
 *
 * `usd` is a two-decimal string, or `null` when nothing was stored. A missing cross is `null`, not `"0.00"`.
 */
export interface FiatAmounts {
  /** Already-normalized USD, two decimals (e.g. `"5.00"`), or `null` when none was stored. */
  usd: string | null;
  /** CHF at the stored USD, or `null` when that cross is missing. */
  chf: string | null;
  /** EUR at the stored USD, or `null` when that cross is missing. */
  eur: string | null;
  /** PHP at the stored USD, or `null` when that cross is missing. */
  php: string | null;
}

/** Quote-per-USD crosses used when freezing a snapshot. Missing keys stay null. */
export interface FiatCrossRates {
  /** CHF per 1 USD. */
  CHF?: string;
  /** EUR per 1 USD. */
  EUR?: string;
  /** PHP per 1 USD. */
  PHP?: string;
}

const PAYMENT_RATE_QUOTES = ['CHF', 'EUR', 'PHP'] as const;

/** How many UTC days, including the payment day, a missing quote may look back. */
const PAYMENT_RATE_LOOKBACK = 10;

/**
 * UTC days to load when freezing a payment, newest first.
 *
 * The first day is `day`. Each following day is the previous UTC date, up to
 * ten days in all. An invalid calendar day returns an empty list.
 *
 * @param day - Payment UTC day (`YYYY-MM-DD`).
 * @param count - How many days to return, clamped to 1..10. Default 10.
 * @returns Newest-first days, or an empty list.
 */
export function paymentRateDays(day: string, count = PAYMENT_RATE_LOOKBACK): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return [];
  }
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const start = Date.UTC(year, month - 1, date);
  const check = new Date(start);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== date
  ) {
    return [];
  }
  const span = Math.min(
    PAYMENT_RATE_LOOKBACK,
    Math.max(1, Number.isFinite(count) ? Math.trunc(count) : PAYMENT_RATE_LOOKBACK),
  );
  const days: string[] = [];
  for (let i = 0; i < span; i += 1) {
    days.push(new Date(start - i * 86_400_000).toISOString().slice(0, 10));
  }
  return days;
}

/**
 * Fill each of CHF, EUR, and PHP from the nearest day on or before `day`.
 *
 * A quote missing on the payment day is taken from an earlier day in `book`.
 * Quotes are filled independently. A day after `day` is ignored. A quote that
 * is not a positive decimal is skipped, the same as a missing quote.
 *
 * @param book - Day → crosses already loaded for the payment window.
 * @param day - Payment UTC day.
 * @returns Crosses that could be filled. Missing quotes are omitted.
 */
export function crossForPaymentDay(
  book: ReadonlyMap<string, FiatCrossRates>,
  day: string,
): FiatCrossRates {
  const days = [...book.entries()]
    .filter(([key]) => key <= day)
    .sort((a, b) => b[0].localeCompare(a[0]));
  const out: FiatCrossRates = {};
  for (const quote of PAYMENT_RATE_QUOTES) {
    for (const [, row] of days) {
      const rate = row[quote];
      if (!usablePaymentQuote(rate)) {
        continue;
      }
      out[quote] = rate;
      break;
    }
  }
  return out;
}

/** A stored quote can price a payment only when it is a positive decimal. */
function usablePaymentQuote(rate: string | undefined): rate is string {
  if (rate === undefined) {
    return false;
  }
  try {
    parseUsdPerBtc(rate);
    return true;
  } catch {
    return false;
  }
}

const AMOUNT_USD_RE = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;
const MAX_AMOUNT_USD_CENTS = 10_000_000;

/**
 * Parse a two-decimal money string into integer cents without IEEE float.
 *
 * @param raw - Decimal text (`"5.00"`, `"5.1"`, `"5"`).
 * @returns Integer cents, or `null` when the shape is not integer cents.
 */
function centsFromAmount(raw: string): number | null {
  if (!AMOUNT_USD_RE.test(raw)) {
    return null;
  }
  const dot = raw.indexOf('.');
  const dollars = dot < 0 ? raw : raw.slice(0, dot);
  const frac = (dot < 0 ? '' : raw.slice(dot + 1)).padEnd(2, '0');
  return Number(dollars) * 100 + Number(frac);
}

/**
 * Scale a quote from the largest usable same-day gift onto `amountUsd`.
 *
 * The rate is `refQuote / refUsd`, rounded half up to integer cents:
 * `round(usdCents * refQuoteCents / refUsdCents)`. A zero, missing, or
 * unusable amount is skipped. Nothing is thrown.
 *
 * @param amountUsd - USD of the gift that lacks this quote.
 * @param refs - Same-day gifts that already store USD and this quote.
 * @returns Two-decimal quote, or `null` when nothing can scale.
 */
export function quoteFromLargestSibling(
  amountUsd: string,
  refs: readonly { usd: string; quote: string }[],
): string | null {
  let bestUsdCents = 0;
  let bestQuoteCents = 0;
  for (const ref of refs) {
    const usdCents = centsFromAmount(ref.usd);
    const quoteCents = centsFromAmount(ref.quote);
    if (usdCents === null || quoteCents === null || usdCents <= 0 || quoteCents <= 0) {
      continue;
    }
    if (usdCents <= bestUsdCents) {
      continue;
    }
    bestUsdCents = usdCents;
    bestQuoteCents = quoteCents;
  }
  const amountCents = centsFromAmount(amountUsd);
  if (amountCents === null || amountCents <= 0 || bestUsdCents <= 0) {
    return null;
  }
  const numer = BigInt(amountCents) * BigInt(bestQuoteCents);
  const den = BigInt(bestUsdCents);
  const quot = numer / den;
  const rem = numer % den;
  const rounded = rem * 2n >= den ? quot + 1n : quot;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return usdCentsToString(Number(rounded));
}

/**
 * Normalize a decided payout USD amount to two decimals.
 *
 * Accepts `"5"` / `"5.1"` / `"5.00"` with value `> 0` and `<= 100000`.
 * Integer cents only — no IEEE float.
 *
 * @param raw - Caller-supplied USD text.
 * @returns `"5.00"`-style string, or `null` when the value is unusable.
 */
export function normalizeAmountUsd(raw: string): string | null {
  const cents = centsFromAmount(raw);
  if (cents === null || cents <= 0 || cents > MAX_AMOUNT_USD_CENTS) {
    return null;
  }
  return usdCentsToString(cents);
}

/** Two-decimal shown CHF/EUR/PHP. Not capped at the payout USD ceiling. */
function normalizeShownCross(raw: string): string | null {
  const cents = centsFromAmount(raw);
  if (cents === null || cents <= 0 || !Number.isSafeInteger(cents)) {
    return null;
  }
  return usdCentsToString(cents);
}

/** Optional shown amounts on an invoice body. A missing key is not the same as null. */
export interface ShownFiatBody {
  amountUsd?: string | null | undefined;
  amountChf?: string | null | undefined;
  amountEur?: string | null | undefined;
  amountPhp?: string | null | undefined;
}

/**
 * Read the four amounts the payer was shown.
 *
 * No key present means the client did not pin a price. Any present key pins
 * all four: a missing sibling is null, and a bad string is rejected.
 *
 * @param body - Parsed invoice fields.
 * @returns Pinned snapshot, an unpinned marker, or `null` when a string is unusable.
 */
export function shownFiatFromBody(
  body: ShownFiatBody,
): { pinned: false } | { pinned: true; fiat: FiatAmounts } | null {
  const pinned =
    body.amountUsd !== undefined ||
    body.amountChf !== undefined ||
    body.amountEur !== undefined ||
    body.amountPhp !== undefined;
  if (!pinned) {
    return { pinned: false };
  }
  const one = (value: string | null | undefined, usd: boolean): string | null | 'bad' => {
    if (value === undefined || value === null) {
      return null;
    }
    if (value === '0' || value === '0.0' || value === '0.00') {
      return '0.00';
    }
    return (usd ? normalizeAmountUsd(value) : normalizeShownCross(value)) ?? 'bad';
  };
  const usd = one(body.amountUsd, true);
  const chf = one(body.amountChf, false);
  const eur = one(body.amountEur, false);
  const php = one(body.amountPhp, false);
  if (usd === 'bad' || chf === 'bad' || eur === 'bad' || php === 'bad') {
    return null;
  }
  return { pinned: true, fiat: { usd, chf, eur, php } };
}

/**
 * How far a shown amount may sit above the server's spot value of the same
 * sats. It absorbs spot movement between the payer's price and the server's
 * stored quote (the same 10 % as the welcome exception in `routes/invoices.ts`).
 */
export const SHOWN_FIAT_SPOT_TOLERANCE_PERCENT = 10;

/** Result of {@link checkShownFiatAgainstSpot}. */
export type ShownFiatSpotCheck = 'within' | 'above' | 'unchecked';

/**
 * Check the amounts a payer was shown against the server's spot value of the
 * invoice sats.
 *
 * A shown amount of 0 or null claims nothing and needs no rate. Any other
 * amount, in cents, may be at most the exact spot value of `sats` in that
 * currency plus {@link SHOWN_FIAT_SPOT_TOLERANCE_PERCENT}. The limit is not
 * rounded to a cent in the payer's favour, so a gift worth less than a cent
 * may only show 0.00, and many tiny gifts cannot add up to more than their
 * sats are worth plus the tolerance. Integer math only.
 *
 * @param fiat - Normalized shown amounts ({@link shownFiatFromBody}).
 * @param sats - Invoice sats.
 * @param rates - Fiat per 1 BTC from the stored spot quote, or null without a
 *   usable quote.
 * @returns `above` when any amount is over that limit; otherwise `unchecked`
 *   when any amount that claims something has no usable rate (or no quote);
 *   otherwise `within`.
 */
export function checkShownFiatAgainstSpot(
  fiat: FiatAmounts,
  sats: number,
  rates: Partial<Record<'USD' | 'CHF' | 'EUR' | 'PHP', string>> | null,
): ShownFiatSpotCheck {
  const shown = [
    [fiat.usd, 'USD'],
    [fiat.chf, 'CHF'],
    [fiat.eur, 'EUR'],
    [fiat.php, 'PHP'],
  ] as const;
  let unchecked = false;
  for (const [amount, code] of shown) {
    const cents = amount === null ? null : centsFromAmount(amount);
    if (cents === null || cents <= 0) {
      continue;
    }
    const rate = rates?.[code];
    const parts = rate === undefined ? null : decimalParts(rate);
    if (parts === null || parts.numerator <= 0n) {
      unchecked = true;
      continue;
    }
    // Exact limit in cents: sats * rate * (100 + tolerance) / 10^8, rate = numerator / 10^scale.
    // Over it exactly when cents * 10^8 * 10^scale > sats * numerator * (100 + tolerance).
    if (
      BigInt(cents) * BigInt(SATS_PER_BTC) * 10n ** BigInt(parts.scale) >
      BigInt(sats) * parts.numerator * BigInt(100 + SHOWN_FIAT_SPOT_TOLERANCE_PERCENT)
    ) {
      return 'above';
    }
  }
  return unchecked ? 'unchecked' : 'within';
}

/**
 * Price invoice sats at the stored spot quote, for a gift whose amounts the
 * server pins itself because the payer sent none.
 *
 * Each currency is the exact spot value of `sats` in cents, rounded down
 * (`floor(sats × fiatPerBtc × 100 / 10^8)`), so it never favours the payer
 * and always passes {@link checkShownFiatAgainstSpot} at the same rates. A
 * currency without a usable rate is null. Integer math only.
 *
 * @param sats - Invoice sats (non-negative whole number).
 * @param rates - Fiat per 1 BTC from a fresh stored spot quote.
 * @returns The four amounts as two-decimal strings, or null per currency.
 */
export function spotFiatFromSats(
  sats: number,
  rates: Partial<Record<'USD' | 'CHF' | 'EUR' | 'PHP', string>>,
): FiatAmounts {
  const price = (code: 'USD' | 'CHF' | 'EUR' | 'PHP'): string | null => {
    const rate = rates[code];
    const parts = rate === undefined ? null : decimalParts(rate);
    if (parts === null || parts.numerator <= 0n) {
      return null;
    }
    const value = BigInt(sats) * parts.numerator * 100n;
    const cents = value / (BigInt(SATS_PER_BTC) * 10n ** BigInt(parts.scale));
    return `${String(cents / 100n)}.${String(cents % 100n).padStart(2, '0')}`;
  };
  return { usd: price('USD'), chf: price('CHF'), eur: price('EUR'), php: price('PHP') };
}

/**
 * Convert one quote, or `null` when that cross is missing.
 *
 * @param usdCents - Integer USD cents.
 * @param rate - Quote-per-USD decimal, or `undefined`.
 * @returns Two-decimal quote string, or `null`.
 */
function quoteFromUsdCents(usdCents: number, rate: string | undefined): string | null {
  if (rate === undefined) {
    return null;
  }
  return usdCentsToString(usdCentsToFiatCents(usdCents, rate));
}

/**
 * Freeze CHF/EUR/PHP from an already-normalized USD amount.
 *
 * The USD string is the value stored at payment time (the caller-supplied
 * amount), not a later UTC-day close. A missing cross is `null`; this
 * function does not throw when a cross is missing.
 *
 * @param amountUsd - Already-normalized two-decimal USD (e.g. `"5.00"`).
 * @param crosses - Optional CHF/EUR/PHP per 1 USD.
 * @returns Snapshot whose `usd` is `amountUsd`.
 */
export function fiatFromUsd(amountUsd: string, crosses: FiatCrossRates): FiatAmounts {
  const usdCents = centsFromAmount(amountUsd);
  if (usdCents === null) {
    throw new Error('amountUsd must be normalized');
  }
  return {
    usd: amountUsd,
    chf: quoteFromUsdCents(usdCents, crosses.CHF),
    eur: quoteFromUsdCents(usdCents, crosses.EUR),
    php: quoteFromUsdCents(usdCents, crosses.PHP),
  };
}

/**
 * Freeze USD/CHF/EUR/PHP from sats at one Coinbase spot.
 *
 * The USD is the spot conversion stored at payment time, not a later UTC-day
 * close. Zero sats is not called. A missing cross is `null`; this function
 * does not throw when a cross is missing.
 *
 * @param sats - Whole sats (`> 0`).
 * @param usdPerBtc - Coinbase `data.amount` decimal text.
 * @param crosses - Optional CHF/EUR/PHP per 1 USD.
 * @returns Snapshot at this spot.
 */
export function fiatFromSats(
  sats: number,
  usdPerBtc: string,
  crosses: FiatCrossRates,
): FiatAmounts {
  const usdCents = satsToUsdCents(sats, usdPerBtc);
  const usd = usdCentsToString(usdCents);
  return {
    usd,
    chf: quoteFromUsdCents(usdCents, crosses.CHF),
    eur: quoteFromUsdCents(usdCents, crosses.EUR),
    php: quoteFromUsdCents(usdCents, crosses.PHP),
  };
}
