/**
 * Runs the conformance set of the OpenCryptoPay v2 draft against this api as
 * a parallel provider (v1 and v2 on one QR code).
 *
 * The set is a copy, byte for byte, of `spec/v2-conformance.json` of
 * `openCryptoPay/landingPage` at commit
 * `177520d08058ab464aadecf53dda595f68a70916` (pull request 115, set 0.6.2). A newer set replaces the file
 * and the hash below.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCase, type ConformanceCase, type ConformanceSet } from './runner';
import { openWorld, type EvmPair } from './world';

const SET_SHA256 = 'ef030e5142f24a738d4e156ec606cbb01e5955df97eb5d1379fddc418bf226d2';
const file = readFileSync(
  fileURLToPath(new URL('./opencryptopay-v2-conformance.json', import.meta.url)),
);
const set = JSON.parse(file.toString('utf8')) as ConformanceSet;

/** Fixtures this provider cannot offer. */
const MISSING_FIXTURES: Record<string, string> = {
  'evm-native': 'the shop takes no native coin',
  'utxo-method': 'the shop takes no on-chain Bitcoin or Firo',
  binancepay: 'the shop takes no BinancePay',
  'payer-data-refund': 'the pay request lists no payer data',
};
/** Cases whose fixture or hook has no counterpart here. */
const MISSING_HOOKS: Record<string, string> = {
  'V2-ERR-009': 'the pay request lists no payer data',
  'V2-ERR-013':
    'the limit per payment counts new details; the case repeats a request, which returns the same details',
  'V2-SIMPLE-003': 'the callback always has the origin of the pay URL',
};
/**
 * The case reads the status right after the register cancels. Section 12 lets
 * `Pending` last until the final settlement read, because the BOLT11 can still
 * be paid; here the case reads the status after that read.
 */
const FINAL_STATUS_CASE = 'V2-STATUS-005';
/** The one SHOULD this api does not meet: a payment has one BOLT11 for every scan. */
const WARNINGS: Record<string, RegExp> = { 'PAR-006': /"pr".* notEqual / };

const profiles = set.providerKinds['parallel']!;
const cases = set.cases.filter(
  (row) =>
    row.profiles.some((profile) => profiles.includes(profile)) &&
    row.providerKinds?.includes('parallel') !== false,
);

function missing(row: ConformanceCase): string | null {
  const fixture = row.needs.find((need) => MISSING_FIXTURES[need] !== undefined);
  return MISSING_HOOKS[row.id] ?? (fixture === undefined ? null : MISSING_FIXTURES[fixture]!);
}

describe('OpenCryptoPay v2 conformance set', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('is the pinned set, unchanged', () => {
    expect(createHash('sha256').update(file).digest('hex')).toBe(SET_SHA256);
    expect(set.version).toBe('0.6.2');
    const ids = new Set(cases.map((row) => row.id));
    expect(Object.keys({ ...MISSING_HOOKS, ...WARNINGS }).filter((id) => !ids.has(id))).toEqual([]);
    expect(ids).toContain(FINAL_STATUS_CASE);
    expect(Object.keys(MISSING_FIXTURES).filter((name) => !(name in set.fixtures))).toEqual([]);
  });

  /** Tokens with 6 decimals, then with 18. */
  const pairs: EvmPair[] = [
    { method: 'Polygon', asset: 'USDT' },
    { method: 'BinanceSmartChain', asset: 'USDC' },
  ];
  describe.each(pairs)('with $asset on $method', (pair) => {
    const usesPair = (row: ConformanceCase): boolean =>
      row.needs.includes('evm-token') || row.needs.includes('onchain-v1');
    for (const row of cases.filter((entry) => pair === pairs[0] || usesPair(entry))) {
      const reason = missing(row);
      if (reason !== null) {
        it.skip(`${row.id} ${row.title} (skipped: ${reason})`);
        continue;
      }
      it(`${row.id} ${row.title}`, async () => {
        const warnings = await runCase(
          set,
          row,
          await openWorld(pair, {
            cancelIsFinal: row.id === FINAL_STATUS_CASE,
            // `payUrlBtc` names a price in Bitcoin; every other case runs with a fiat price.
            isFiat: !JSON.stringify(row).includes('payUrlBtc'),
          }),
        );
        const known = WARNINGS[row.id];
        expect(warnings).toEqual(known === undefined ? [] : [expect.stringMatching(known)]);
      });
    }
  });
});
