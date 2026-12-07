import { describe, it, expect } from 'vitest';
import {
  MESSAGE_INBOUND_REPLY_MAX_LENGTH,
  MESSAGE_MAX_LENGTH,
  MESSAGE_PHOTO_MAX_BASE64_LENGTH,
  MESSAGE_PHOTO_MAX_BYTES,
  decodeForumPhoto,
  decodeMessageFeedCursor,
  detectImageContentType,
  encodeMessageFeedCursor,
  forumContentFingerprint,
  forumPhotoResponse,
  messagePay,
  NOT_PAYABLE,
  normalizeForumText,
  normalizePhotoTakenAt,
  serializeDebugMessage,
  serializeHiddenMessage,
  serializeMessage,
  truncatePubkeyDisplay,
  unsignedNostrDefaults,
  type MessageRow,
} from '@/lib/message';
import { LNURL_SERVER } from '@/__tests__/helpers/wallet-lnurl';

const PAYABLE = { payable: true, authorCanReceive: true };

describe('normalizeForumText', () => {
  it('trims surrounding whitespace', () => {
    expect(normalizeForumText('  hello  ')).toBe('hello');
  });

  it('keeps internal spaces', () => {
    expect(normalizeForumText('hello world')).toBe('hello world');
  });

  it('keeps a newline', () => {
    expect(normalizeForumText('hello\nworld')).toBe('hello\nworld');
  });

  it('keeps a carriage return', () => {
    expect(normalizeForumText('hello\rworld')).toBe('hello\rworld');
  });

  it('accepts text at the maximum length', () => {
    const text = 'A'.repeat(MESSAGE_MAX_LENGTH);
    expect(normalizeForumText(text)).toBe(text);
  });

  it('returns empty string for an empty input', () => {
    expect(normalizeForumText('')).toBe('');
  });

  it('returns empty string for whitespace-only input', () => {
    expect(normalizeForumText('   ')).toBe('');
  });

  it('rejects text longer than the maximum', () => {
    expect(normalizeForumText('A'.repeat(MESSAGE_MAX_LENGTH + 1))).toBeNull();
  });

  it('accepts a string one over the member cap when maxLength is the inbound reply cap', () => {
    const text = 'A'.repeat(MESSAGE_MAX_LENGTH + 1);
    expect(normalizeForumText(text, MESSAGE_INBOUND_REPLY_MAX_LENGTH)).toBe(text);
  });

  it('rejects text longer than the inbound reply cap', () => {
    expect(
      normalizeForumText(
        'A'.repeat(MESSAGE_INBOUND_REPLY_MAX_LENGTH + 1),
        MESSAGE_INBOUND_REPLY_MAX_LENGTH,
      ),
    ).toBeNull();
  });

  it('rejects a tab', () => {
    expect(normalizeForumText('hello\tworld')).toBeNull();
  });

  it('rejects a DEL character', () => {
    expect(normalizeForumText(`hello${String.fromCharCode(127)}`)).toBeNull();
  });
});

describe('normalizePhotoTakenAt', () => {
  it('keeps valid offset and naive civil times unchanged', () => {
    expect(normalizePhotoTakenAt('2024-02-29T23:59:59+05:30')).toBe('2024-02-29T23:59:59+05:30');
    expect(normalizePhotoTakenAt('2025-06-07T08:09:10')).toBe('2025-06-07T08:09:10');
  });

  it('returns null for invalid dates, years, types, and a Z suffix', () => {
    expect(normalizePhotoTakenAt('2026-02-31T12:00:00')).toBeNull();
    expect(normalizePhotoTakenAt('1989-12-31T23:59:59')).toBeNull();
    expect(normalizePhotoTakenAt(20250607)).toBeNull();
    expect(normalizePhotoTakenAt('2025-06-07T08:09:10Z')).toBeNull();
  });

  it('returns null for missing values and out-of-range date-time fields', () => {
    const futureYear = new Date().getUTCFullYear() + 2;
    expect(normalizePhotoTakenAt(null)).toBeNull();
    expect(normalizePhotoTakenAt(undefined)).toBeNull();
    expect(normalizePhotoTakenAt('')).toBeNull();
    expect(normalizePhotoTakenAt(`${futureYear}-01-01T00:00:00`)).toBeNull();
    expect(normalizePhotoTakenAt('2025-00-01T00:00:00')).toBeNull();
    expect(normalizePhotoTakenAt('2025-13-01T00:00:00')).toBeNull();
    expect(normalizePhotoTakenAt('2025-01-01T24:00:00')).toBeNull();
    expect(normalizePhotoTakenAt('2025-01-01T23:60:00')).toBeNull();
    expect(normalizePhotoTakenAt('2025-01-01T23:59:60')).toBeNull();
    expect(normalizePhotoTakenAt('2025-01-01T00:00:00+24:00')).toBeNull();
    expect(normalizePhotoTakenAt('2025-01-01T00:00:00+23:60')).toBeNull();
  });
});

describe('truncatePubkeyDisplay', () => {
  it('returns npub for empty input', () => {
    expect(truncatePubkeyDisplay('')).toBe('npub');
    expect(truncatePubkeyDisplay('   ')).toBe('npub');
  });

  it('returns the whole string when length is at most 12', () => {
    expect(truncatePubkeyDisplay('AbCdEf123456')).toBe('abcdef123456');
  });

  it('truncates longer hex with an ellipsis', () => {
    const hex = 'aabbccddeeff00112233445566778899';
    expect(truncatePubkeyDisplay(hex)).toBe('aabbccdd…8899');
  });
});

describe('forumContentFingerprint', () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

  it('returns the same 64-char hex for the same text and bytes', () => {
    const a = forumContentFingerprint('hello', bytes);
    const b = forumContentFingerprint('hello', bytes);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs when the text differs', () => {
    expect(forumContentFingerprint('hello', bytes)).not.toBe(
      forumContentFingerprint('hello!', bytes),
    );
  });

  it('differs when the media bytes differ', () => {
    const other = new Uint8Array([0xff, 0xd8, 0xff, 0x00]);
    expect(forumContentFingerprint('hello', bytes)).not.toBe(
      forumContentFingerprint('hello', other),
    );
  });

  it('matches two-arg when extras are omitted or empty', () => {
    const twoArg = forumContentFingerprint('hello', bytes);
    expect(forumContentFingerprint('hello', bytes, [])).toBe(twoArg);
    expect(forumContentFingerprint('hello', bytes)).toBe(twoArg);
  });

  it('differs when extra stills differ in count or order', () => {
    const extraA = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const extraB = new Uint8Array([0xff, 0xd8, 0xff, 0x00]);
    const oneExtra = forumContentFingerprint('hello', bytes, [extraA]);
    const twoExtras = forumContentFingerprint('hello', bytes, [extraA, extraB]);
    expect(twoExtras).not.toBe(oneExtra);
    expect(forumContentFingerprint('hello', bytes, [extraA, extraB])).not.toBe(
      forumContentFingerprint('hello', bytes, [extraB, extraA]),
    );
  });
});

describe('messagePay', () => {
  const author = {
    username: 'ada',
    sparkPubkey: `02${'a'.repeat(64)}`,
    sparkPubkeyVerifiedAt: 1,
  };

  it('is payable when the note is signed and the author can receive', () => {
    expect(messagePay({ eventId: 'e'.repeat(64) }, author, LNURL_SERVER)).toEqual({
      payable: true,
      authorCanReceive: true,
    });
  });

  it('keeps authorCanReceive on an unsigned note', () => {
    expect(messagePay({ eventId: null }, author, LNURL_SERVER)).toEqual({
      payable: false,
      authorCanReceive: true,
    });
    expect(messagePay({ eventId: '' }, author, LNURL_SERVER)).toEqual({
      payable: false,
      authorCanReceive: true,
    });
  });

  it('is false for both without a verified wallet, an author, or the LNURL server', () => {
    const signed = { eventId: 'e'.repeat(64) };
    expect(messagePay(signed, { ...author, sparkPubkeyVerifiedAt: null }, LNURL_SERVER)).toEqual(
      NOT_PAYABLE,
    );
    expect(messagePay(signed, undefined, LNURL_SERVER)).toEqual(NOT_PAYABLE);
    expect(messagePay(signed, author, undefined)).toEqual(NOT_PAYABLE);
  });
});

describe('serializeMessage', () => {
  it('emits ISO createdAt, hasPhoto false, and omits accountId', () => {
    const row: MessageRow = {
      id: 'msg-1',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(row, PAYABLE, 'moderator')).toEqual({
      id: 'msg-1',
      name: 'Ada',
      text: 'hi',
      createdAt: '2026-08-28T12:00:00.000Z',
      sats: 0,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      payable: true,
      authorCanReceive: true,
      hasPhoto: false,
      photoCount: 0,
      photoTakenAts: [],
      hasVideo: false,
      videoContentType: null,
      shopNpub: null,
      role: 'moderator',
    });
    expect(serializeMessage(row, NOT_PAYABLE, 'basis')).not.toHaveProperty('accountId');
  });

  it('includes hasPhoto true', () => {
    const row: MessageRow = {
      id: 'msg-2',
      accountId: 'acc-1',
      name: 'Ada',
      text: '',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').hasPhoto).toBe(true);
  });

  it('includes hasVideo and videoContentType', () => {
    const row: MessageRow = {
      id: 'msg-3',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'clip',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      hasVideo: true,
      videoContentType: 'video/mp4',
      ...unsignedNostrDefaults(),
    };
    const publicMsg = serializeMessage(row, NOT_PAYABLE, 'basis');
    expect(publicMsg.hasVideo).toBe(true);
    expect(publicMsg.videoContentType).toBe('video/mp4');
  });

  it('includes replyCount when passed and omits role when undefined', () => {
    const row: MessageRow = {
      id: 'msg-4',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const withCount = serializeMessage(row, NOT_PAYABLE, undefined, 2);
    expect(withCount.replyCount).toBe(2);
    expect(withCount).not.toHaveProperty('role');
    const withoutCount = serializeMessage(row, NOT_PAYABLE, undefined);
    expect(withoutCount).not.toHaveProperty('replyCount');
  });

  it('includes accountId when requested for 21gifts authors and omits when null', () => {
    const withAuthor: MessageRow = {
      id: 'msg-5',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(withAuthor, NOT_PAYABLE, 'basis', undefined, true).accountId).toBe(
      'acc-1',
    );
    const damusOnly: MessageRow = {
      id: 'msg-6',
      accountId: null,
      name: 'aabbccdd…8899',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(damusOnly, NOT_PAYABLE, undefined, undefined, true)).not.toHaveProperty(
      'accountId',
    );
  });

  it('omits store-internal contentFp from public JSON', () => {
    const row: MessageRow = {
      id: 'msg-fp',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      contentFp: 'ab'.repeat(32),
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis', undefined, true)).not.toHaveProperty(
      'contentFp',
    );
  });

  it('coerces an empty name to a truncated author pubkey', () => {
    const authorPubkey = 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899';
    const row: MessageRow = {
      id: 'msg-empty-name',
      accountId: 'acc-1',
      name: '',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      authorPubkey,
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').name).toBe(
      truncatePubkeyDisplay(authorPubkey),
    );
  });

  it('coerces an empty name to npub when authorPubkey is null', () => {
    const row: MessageRow = {
      id: 'msg-empty-name-null-pubkey',
      accountId: 'acc-1',
      name: '',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').name).toBe('npub');
  });

  it('leaves a non-empty name unchanged', () => {
    const row: MessageRow = {
      id: 'msg-named',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').name).toBe('Ada');
  });

  it('includes parentId on replies and omits the key on top-level notes', () => {
    const top: MessageRow = {
      id: 'msg-top',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(top, NOT_PAYABLE, 'basis')).not.toHaveProperty('parentId');
    const reply: MessageRow = {
      id: 'msg-reply',
      accountId: 'acc-1',
      name: 'Ada',
      text: 're',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'msg-top',
    };
    expect(serializeMessage(reply, NOT_PAYABLE, 'basis').parentId).toBe('msg-top');
  });

  it('omits received keys on notes and includes zeros and nulls on replies', () => {
    const top: MessageRow = {
      id: 'msg-top',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const note = serializeMessage(top, NOT_PAYABLE, 'basis');
    expect(note).not.toHaveProperty('receivedSats');
    expect(note).not.toHaveProperty('receivedAmountUsd');
    expect(note).not.toHaveProperty('receivedAmountChf');
    expect(note).not.toHaveProperty('receivedAmountEur');
    expect(note).not.toHaveProperty('receivedAmountPhp');
    const reply: MessageRow = {
      id: 'msg-reply',
      accountId: 'acc-1',
      name: 'Ada',
      text: 're',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'msg-top',
    };
    const body = serializeMessage(reply, NOT_PAYABLE, 'basis');
    expect(body.receivedSats).toBe(0);
    expect(body.receivedAmountUsd).toBeNull();
    expect(body.receivedAmountChf).toBeNull();
    expect(body.receivedAmountEur).toBeNull();
    expect(body.receivedAmountPhp).toBeNull();
    const credited = serializeMessage(
      {
        ...reply,
        receivedSats: 100,
        receivedAmountUsd: '0.10',
        receivedAmountChf: null,
        receivedAmountEur: '0.09',
        receivedAmountPhp: null,
      },
      NOT_PAYABLE,
      'basis',
    );
    expect(credited.sats).toBe(0);
    expect(credited.receivedSats).toBe(100);
    expect(credited.receivedAmountUsd).toBe('0.10');
    expect(credited.receivedAmountChf).toBeNull();
    expect(credited.receivedAmountEur).toBe('0.09');
    expect(credited.receivedAmountPhp).toBeNull();
  });

  it('serializes a reply without receivedSats as 0', () => {
    const reply: MessageRow = {
      id: 'msg-reply-omit',
      accountId: 'acc-1',
      name: 'Ada',
      text: 're',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      parentId: 'msg-top',
    };
    delete (reply as { receivedSats?: number }).receivedSats;
    expect(serializeMessage(reply, NOT_PAYABLE, 'basis').receivedSats).toBe(0);
  });

  it('emits photoCount 0 when the row omits photoCount and hasPhoto is false', () => {
    const row: MessageRow = {
      id: 'msg-pc-0',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const body = serializeMessage(row, NOT_PAYABLE, 'basis');
    expect(body.photoCount).toBe(0);
    expect(body.photoTakenAts).toEqual([]);
    expect(body).not.toHaveProperty('photoTakenAt');
  });

  it('emits photoCount 1 when the row omits photoCount and hasPhoto is true', () => {
    const row: MessageRow = {
      id: 'msg-pc-1',
      accountId: 'acc-1',
      name: 'Ada',
      text: '',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    const body = serializeMessage(row, NOT_PAYABLE, 'basis');
    expect(body.photoCount).toBe(1);
    expect(body.photoTakenAts).toEqual([null]);
    expect(body.photoTakenAt).toBeNull();
  });

  it('emits an explicit photoCount of 3 when hasPhoto is true', () => {
    const row: MessageRow = {
      id: 'msg-pc-3',
      accountId: 'acc-1',
      name: 'Ada',
      text: '',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      photoCount: 3,
      photoTakenAts: ['2025-06-07T08:09:10', null, '2025-06-07T10:09:10+02:00'],
      ...unsignedNostrDefaults(),
    };
    const body = serializeMessage(row, NOT_PAYABLE, 'basis');
    expect(body.photoCount).toBe(3);
    expect(body.photoTakenAts).toEqual(['2025-06-07T08:09:10', null, '2025-06-07T10:09:10+02:00']);
    expect(body).not.toHaveProperty('photoTakenAt');
  });

  it('includes goalSats when the stored value is a positive integer', () => {
    const row: MessageRow = {
      id: 'msg-goal',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').goalSats).toBe(21000);
    expect(serializeMessage(row, NOT_PAYABLE, 'basis')).not.toHaveProperty('goalRepayable');
    expect(serializeMessage(row, NOT_PAYABLE, 'basis')).not.toHaveProperty('goalTermDays');
  });

  it('includes goalRepayable only when the stored column is true', () => {
    const row: MessageRow = {
      id: 'msg-repay',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
      goalRepayable: true,
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').goalRepayable).toBe(true);
    expect(
      serializeMessage({ ...row, goalRepayable: null }, NOT_PAYABLE, 'basis'),
    ).not.toHaveProperty('goalRepayable');
    expect(serializeDebugMessage(row)['goalRepayable']).toBe(true);
    expect(serializeDebugMessage({ ...row, goalRepayable: null })).not.toHaveProperty(
      'goalRepayable',
    );
    expect(
      serializeHiddenMessage(row, { id: 'staff', name: 'Mod', role: 'moderator' })['goalRepayable'],
    ).toBe(true);
    expect(
      serializeHiddenMessage(
        { ...row, goalRepayable: null },
        { id: 'staff', name: 'Mod', role: 'moderator' },
      ),
    ).not.toHaveProperty('goalRepayable');
  });

  it('includes goalClosedAt as ISO only when the stored timestamp is set', () => {
    const closedAt = new Date('2026-11-12T09:10:11.000Z');
    const row: MessageRow = {
      id: 'msg-closed',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'closed ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
      goalRepayable: true,
      goalClosedAt: closedAt,
    };
    const deletedBy = { id: 'staff', name: 'Mod', role: 'moderator' as const };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').goalClosedAt).toBe(closedAt.toISOString());
    expect(serializeDebugMessage(row)['goalClosedAt']).toBe(closedAt.toISOString());
    expect(serializeHiddenMessage(row, deletedBy)['goalClosedAt']).toBe(closedAt.toISOString());
    expect(
      serializeMessage({ ...row, goalClosedAt: null }, NOT_PAYABLE, 'basis'),
    ).not.toHaveProperty('goalClosedAt');
    expect(serializeDebugMessage({ ...row, goalClosedAt: null })).not.toHaveProperty(
      'goalClosedAt',
    );
    expect(serializeHiddenMessage({ ...row, goalClosedAt: null }, deletedBy)).not.toHaveProperty(
      'goalClosedAt',
    );
  });

  it('includes goalFundedAt as ISO only when the stored goal_funded_at is set', () => {
    const fundedAt = new Date('2026-11-10T08:09:10.123Z');
    const row: MessageRow = {
      id: 'msg-funded',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'funded fiat ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
      goalCurrency: 'USD',
      goalAmount: '10.00',
      goalRepayable: true,
      goalTermDays: 30,
      goalFundedAt: fundedAt,
    };
    const deletedBy = { id: 'staff', name: 'Mod', role: 'moderator' as const };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').goalFundedAt).toBe(fundedAt.toISOString());
    expect(serializeDebugMessage(row)['goalFundedAt']).toBe(fundedAt.toISOString());
    expect(serializeHiddenMessage(row, deletedBy)['goalFundedAt']).toBe(fundedAt.toISOString());

    // Still collecting (null, or a fixture without the field): the key is absent, not null.
    const withoutFundedAt: MessageRow = { ...row };
    delete withoutFundedAt.goalFundedAt;
    const unfundedRows: MessageRow[] = [{ ...row, goalFundedAt: null }, withoutFundedAt];
    for (const unfunded of unfundedRows) {
      expect(serializeMessage(unfunded, NOT_PAYABLE, 'basis')).not.toHaveProperty('goalFundedAt');
      expect(serializeDebugMessage(unfunded)).not.toHaveProperty('goalFundedAt');
      expect(serializeHiddenMessage(unfunded, deletedBy)).not.toHaveProperty('goalFundedAt');
    }

    // A note without an ask and a reply never carry the key, even when a reply
    // row arrives with a stray stamp.
    const noAsk: MessageRow = {
      id: 'msg-plain',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'plain note',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const reply: MessageRow = {
      ...noAsk,
      id: 'msg-reply',
      parentId: row.id,
      sats: 21,
      goalFundedAt: fundedAt,
    };
    for (const other of [noAsk, reply]) {
      expect(serializeMessage(other, NOT_PAYABLE, 'basis')).not.toHaveProperty('goalFundedAt');
      expect(serializeDebugMessage(other)).not.toHaveProperty('goalFundedAt');
      expect(serializeHiddenMessage(other, deletedBy)).not.toHaveProperty('goalFundedAt');
    }
  });

  it('includes goalTermDays only when the stored column is not null', () => {
    const row: MessageRow = {
      id: 'msg-term',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
      goalRepayable: true,
      goalTermDays: 30,
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').goalTermDays).toBe(30);
    expect(
      serializeMessage({ ...row, goalTermDays: null }, NOT_PAYABLE, 'basis'),
    ).not.toHaveProperty('goalTermDays');
    expect(serializeDebugMessage(row)['goalTermDays']).toBe(30);
    expect(serializeDebugMessage({ ...row, goalTermDays: null })).not.toHaveProperty(
      'goalTermDays',
    );
    expect(
      serializeHiddenMessage(row, { id: 'staff', name: 'Mod', role: 'moderator' })['goalTermDays'],
    ).toBe(30);
    expect(
      serializeHiddenMessage(
        { ...row, goalTermDays: null },
        { id: 'staff', name: 'Mod', role: 'moderator' },
      ),
    ).not.toHaveProperty('goalTermDays');
  });

  it('omits goalSats when unset, null, zero, or on a reply', () => {
    const base: MessageRow = {
      id: 'msg-nogoal',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(base, NOT_PAYABLE, 'basis')).not.toHaveProperty('goalSats');
    expect(serializeMessage({ ...base, goalSats: null }, NOT_PAYABLE, 'basis')).not.toHaveProperty(
      'goalSats',
    );
    expect(serializeMessage({ ...base, goalSats: 0 }, NOT_PAYABLE, 'basis')).not.toHaveProperty(
      'goalSats',
    );
    expect(
      serializeMessage({ ...base, parentId: 'msg-top', goalSats: 21000 }, NOT_PAYABLE, 'basis'),
    ).not.toHaveProperty('goalSats');
  });

  it('omits currency keys when goalCurrency or goalAmount is missing', () => {
    const base: MessageRow = {
      id: 'msg-legacy',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
    };
    expect(serializeMessage(base, NOT_PAYABLE, 'basis')).not.toHaveProperty('goalCurrency');
    expect(serializeMessage(base, NOT_PAYABLE, 'basis').goalSats).toBe(21000);
    const missingAmount = serializeMessage(
      { ...base, goalCurrency: 'USD', goalAmount: null },
      NOT_PAYABLE,
      'basis',
    );
    expect(missingAmount).not.toHaveProperty('goalCurrency');
    expect(missingAmount).not.toHaveProperty('goalAmount');
    const debug = serializeDebugMessage({ ...base, goalCurrency: 'CHF' });
    expect(debug).not.toHaveProperty('goalCurrency');
    expect(debug['goalSats']).toBe(21000);
  });

  it('includes frozen currency keys even when a snapshot is null', () => {
    const row: MessageRow = {
      id: 'msg-usd',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 2000,
      goalCurrency: 'USD',
      goalAmount: '1.5',
      goalAmountUsd: '1.50',
      goalAmountChf: null,
      goalAmountEur: '1.40',
      goalAmountPhp: null,
    };
    const body = serializeMessage(row, NOT_PAYABLE, 'basis');
    expect(body.goalCurrency).toBe('USD');
    expect(body.goalAmount).toBe('1.5');
    expect(body.goalSats).toBe(2000);
    expect(body.goalAmountUsd).toBe('1.50');
    expect(body.goalAmountChf).toBeNull();
    expect(body.goalAmountEur).toBe('1.40');
    expect(body.goalAmountPhp).toBeNull();
    const hidden = serializeHiddenMessage(row, { id: 's', name: 'Sam', role: 'moderator' });
    expect(hidden['goalAmount']).toBe('1.5');
    expect(hidden['goalAmountChf']).toBeNull();
    const debug = serializeDebugMessage(row);
    expect(debug['goalCurrency']).toBe('USD');
    expect(debug['goalAmount']).toBe('1.5');
    expect(debug['goalAmountChf']).toBeNull();
    expect(debug['goalAmountUsd']).toBe('1.50');
  });

  it('omits place when unset or null', () => {
    const row: MessageRow = {
      id: 'msg-noplace',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis')).not.toHaveProperty('place');
    expect(serializeMessage({ ...row, place: null }, NOT_PAYABLE, 'basis')).not.toHaveProperty(
      'place',
    );
  });

  it('includes place when set, including a null label', () => {
    const row: MessageRow = {
      id: 'msg-place',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: null },
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis').place).toEqual({
      lat: 47.3,
      lng: 8.5,
      label: 'Zürich',
      address: null,
    });
    expect(
      serializeMessage(
        { ...row, place: { lat: 1, lng: 2, label: null, address: null } },
        NOT_PAYABLE,
        'basis',
      ).place,
    ).toEqual({ lat: 1, lng: 2, label: null, address: null });
    expect(
      serializeMessage(
        {
          ...row,
          place: {
            lat: 47.3,
            lng: 8.5,
            label: 'Cafe',
            address: {
              street: 'Bahnhofstrasse',
              houseNumber: '1',
              postalCode: '8001',
              city: 'Zürich',
              country: 'CH',
            },
          },
        },
        NOT_PAYABLE,
        'basis',
      ).place,
    ).toEqual({
      lat: 47.3,
      lng: 8.5,
      label: 'Cafe',
      address: {
        street: 'Bahnhofstrasse',
        houseNumber: '1',
        postalCode: '8001',
        city: 'Zürich',
        country: 'CH',
      },
    });
  });

  it('omits shopAccount when unset, null, or without a username', () => {
    const row: MessageRow = {
      id: 'msg-noshop',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(row, NOT_PAYABLE, 'basis', undefined, false)).not.toHaveProperty(
      'shopAccount',
    );
    expect(
      serializeMessage({ ...row, shopAccount: null }, NOT_PAYABLE, 'basis', undefined, false),
    ).not.toHaveProperty('shopAccount');
    expect(
      serializeMessage(
        { ...row, shopAccount: { id: 'shop-acc', username: null, name: 'Ada' } },
        NOT_PAYABLE,
        'basis',
        undefined,
        false,
      ),
    ).not.toHaveProperty('shopAccount');
  });

  it('includes shopAccount when set, even without accountId, and allows an empty name', () => {
    const row: MessageRow = {
      id: 'msg-shop',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      shopAccount: { id: 'shop-acc', username: 'ada', name: 'Ada' },
    };
    const body = serializeMessage(row, NOT_PAYABLE, 'basis', undefined, false);
    expect(body.shopAccount).toEqual({ id: 'shop-acc', username: 'ada', name: 'Ada' });
    expect(body).not.toHaveProperty('accountId');
    expect(
      serializeMessage(
        { ...row, shopAccount: { id: 'shop-acc', username: 'ada', name: '' } },
        NOT_PAYABLE,
        'basis',
        undefined,
        true,
      ).shopAccount,
    ).toEqual({ id: 'shop-acc', username: 'ada', name: '' });
  });

  it('stamps deletedAt / deletedBy and forces payable false when hidden is set', () => {
    const row: MessageRow = {
      id: 'msg-hidden-opt',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hidden',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const deletedAt = new Date('2026-09-01T12:00:00.000Z');
    const deletedBy = { id: 'staff-1', name: 'Ada', role: 'moderator' as const };
    const body = serializeMessage(row, PAYABLE, 'basis', undefined, true, {
      deletedAt,
      deletedBy,
    });
    expect(body.deletedAt).toBe('2026-09-01T12:00:00.000Z');
    expect(body.deletedBy).toEqual(deletedBy);
    expect(body.payable).toBe(false);
    expect(body.authorCanReceive).toBe(false);
  });

  it('omits deletedAt and deletedBy when hidden is not passed', () => {
    const row: MessageRow = {
      id: 'msg-live-opt',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'live',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const body = serializeMessage(row, PAYABLE, 'basis');
    expect(body).not.toHaveProperty('deletedAt');
    expect(body).not.toHaveProperty('deletedBy');
    expect(body.payable).toBe(true);
    expect(body.authorCanReceive).toBe(true);
  });

  it('keeps authorCanReceive true on an unsigned note that is not payable yet', () => {
    const row: MessageRow = {
      id: 'msg-unsigned',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'live',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const body = serializeMessage(row, { payable: false, authorCanReceive: true }, 'basis');
    expect(body.payable).toBe(false);
    expect(body.authorCanReceive).toBe(true);
  });

  it('carries the developer badge in role only', () => {
    const row: MessageRow = {
      id: 'msg-staff-tag',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeMessage(row, PAYABLE, 'basis').role).toBe('basis');
    expect(serializeMessage(row, PAYABLE, 'software_developer').role).toBe('software_developer');
  });
});

describe('serializeDebugMessage', () => {
  it('includes hide stamps, null accountId, nostrEvent, and contentFp', () => {
    const deletedAt = new Date('2026-09-01T12:00:00.000Z');
    const row: MessageRow = {
      id: 'msg-debug',
      accountId: null,
      name: 'Ada',
      text: 'hidden',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      hasVideo: true,
      videoContentType: 'video/mp4',
      contentFp: 'ab'.repeat(32),
      ...unsignedNostrDefaults(),
      parentId: 'parent-1',
      eventId: 'ee'.repeat(32),
      nostrPublishState: 'published',
      sats: 21,
      nostrEvent: { id: 'ee'.repeat(32) },
      deletedAt,
      deletedBy: 'staff',
      authorPubkey: 'aa'.repeat(32),
      nostrAttempts: 2,
    };
    expect(serializeDebugMessage(row)).toEqual({
      id: 'msg-debug',
      name: 'Ada',
      text: 'hidden',
      createdAt: '2026-08-28T12:00:00.000Z',
      sats: 21,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      hasPhoto: true,
      photoCount: 1,
      photoTakenAts: [null],
      photoTakenAt: null,
      hasVideo: true,
      videoContentType: 'video/mp4',
      parentId: 'parent-1',
      eventId: 'ee'.repeat(32),
      nostrPublishState: 'published',
      nostrEvent: { id: 'ee'.repeat(32) },
      claimedUntil: null,
      nostrFirstAttemptAt: null,
      nostrPublishEpoch: null,
      contentFp: 'ab'.repeat(32),
      deletedAt: '2026-09-01T12:00:00.000Z',
      deletedBy: 'staff',
      authorPubkey: 'aa'.repeat(32),
      nostrAttempts: 2,
      accountId: null,
      goalSats: null,
      placeLat: null,
      placeLng: null,
      placeLabel: null,
      placeStreet: null,
      placeHouseNumber: null,
      placePostalCode: null,
      placeCity: null,
      placeCountry: null,
      shopAccountId: null,
      photoContentType: null,
      photoBytes: 0,
      extraPhotos: [],
    });
  });

  it('emits live null deletedAt and a string accountId', () => {
    const row: MessageRow = {
      id: 'msg-live',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const body = serializeDebugMessage(row);
    expect(body['accountId']).toBe('acc-1');
    expect(body['deletedAt']).toBeNull();
    expect(body['deletedBy']).toBeNull();
    expect(body['hasVideo']).toBe(false);
    expect(body['parentId']).toBeNull();
  });

  it('emits photoCount 0 when the row omits photoCount and hasPhoto is false', () => {
    const row: MessageRow = {
      id: 'msg-debug-pc-0',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const body = serializeDebugMessage(row);
    expect(body['photoCount']).toBe(0);
    expect(body['photoTakenAts']).toEqual([]);
    expect(body).not.toHaveProperty('photoTakenAt');
  });

  it('emits photoCount 1 when the row omits photoCount and hasPhoto is true', () => {
    const row: MessageRow = {
      id: 'msg-debug-pc-1',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'pic',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    const body = serializeDebugMessage(row);
    expect(body['photoCount']).toBe(1);
    expect(body['photoTakenAts']).toEqual([null]);
    expect(body['photoTakenAt']).toBeNull();
  });

  it('emits an explicit photoCount of 3 when hasPhoto is true', () => {
    const row: MessageRow = {
      id: 'msg-debug-pc-3',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'pic',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      photoCount: 3,
      photoTakenAts: ['2025-06-07T08:09:10', null, null],
      ...unsignedNostrDefaults(),
    };
    const body = serializeDebugMessage(row);
    expect(body['photoCount']).toBe(3);
    expect(body['photoTakenAts']).toEqual(['2025-06-07T08:09:10', null, null]);
    expect(body).not.toHaveProperty('photoTakenAt');
  });

  it('includes goalSats when the stored value is a positive integer', () => {
    const row: MessageRow = {
      id: 'msg-debug-goal',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
    };
    expect(serializeDebugMessage(row)['goalSats']).toBe(21000);
  });

  it('always includes stored goalSats, JSON null when unset', () => {
    const row: MessageRow = {
      id: 'msg-debug-nogoal',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeDebugMessage(row)['goalSats']).toBeNull();
    expect(serializeDebugMessage({ ...row, goalSats: null })['goalSats']).toBeNull();
    expect(serializeDebugMessage({ ...row, goalSats: 0 })['goalSats']).toBe(0);
    expect(
      serializeDebugMessage({ ...row, parentId: 'msg-top', goalSats: 21000 })['goalSats'],
    ).toBe(21000);
  });

  it('always includes placeLat, placeLng, placeLabel, and address fields, JSON null when unset', () => {
    const row: MessageRow = {
      id: 'msg-debug-place',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeDebugMessage(row)['placeLat']).toBeNull();
    expect(serializeDebugMessage(row)['placeLng']).toBeNull();
    expect(serializeDebugMessage(row)['placeLabel']).toBeNull();
    expect(serializeDebugMessage(row)['placeStreet']).toBeNull();
    expect(serializeDebugMessage({ ...row, place: null })['placeLat']).toBeNull();
    const pinned = serializeDebugMessage({
      ...row,
      place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: null },
    });
    expect(pinned['placeLat']).toBe(47.3);
    expect(pinned['placeLng']).toBe(8.5);
    expect(pinned['placeLabel']).toBe('Zürich');
    expect(pinned['placeStreet']).toBeNull();
    const unlabeled = serializeDebugMessage({
      ...row,
      place: { lat: 1, lng: 2, label: null, address: null },
    });
    expect(unlabeled['placeLat']).toBe(1);
    expect(unlabeled['placeLng']).toBe(2);
    expect(unlabeled['placeLabel']).toBeNull();
    const addressed = serializeDebugMessage({
      ...row,
      place: {
        lat: 47.3,
        lng: 8.5,
        label: 'Cafe',
        address: {
          street: 'Bahnhofstrasse',
          houseNumber: '1',
          postalCode: '8001',
          city: 'Zürich',
          country: 'CH',
        },
      },
    });
    expect(addressed['placeStreet']).toBe('Bahnhofstrasse');
    expect(addressed['placeHouseNumber']).toBe('1');
    expect(addressed['placePostalCode']).toBe('8001');
    expect(addressed['placeCity']).toBe('Zürich');
    expect(addressed['placeCountry']).toBe('CH');
  });

  it('always includes shopAccountId, JSON null when unset, and omits username', () => {
    const row: MessageRow = {
      id: 'msg-debug-shop',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    expect(serializeDebugMessage(row)['shopAccountId']).toBeNull();
    expect(serializeDebugMessage(row)).not.toHaveProperty('shopAccount');
    expect(serializeDebugMessage({ ...row, shopAccount: null })['shopAccountId']).toBeNull();
    const linked = serializeDebugMessage({
      ...row,
      shopAccount: { id: 'shop-acc', username: 'ada', name: 'Ada' },
    });
    expect(linked['shopAccountId']).toBe('shop-acc');
    expect(linked).not.toHaveProperty('shopAccount');
    expect(linked).not.toHaveProperty('username');
    expect(JSON.stringify(linked)).not.toContain('ada');
  });
});

describe('serializeHiddenMessage', () => {
  it('includes hide stamps, parentId, and stored name', () => {
    const deletedAt = new Date('2026-09-01T12:00:00.000Z');
    const row: MessageRow = {
      id: 'msg-hidden',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hidden',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      hasVideo: true,
      videoContentType: 'video/mp4',
      contentFp: 'ab'.repeat(32),
      ...unsignedNostrDefaults(),
      parentId: 'parent-1',
      eventId: 'ee'.repeat(32),
      nostrPublishState: 'published',
      sats: 21,
      nostrEvent: { id: 'ee'.repeat(32) },
      deletedAt,
      deletedBy: 'staff',
      authorPubkey: 'aa'.repeat(32),
      nostrAttempts: 2,
    };
    expect(serializeHiddenMessage(row, { id: 'staff', name: 'Mod', role: 'moderator' })).toEqual({
      id: 'msg-hidden',
      name: 'Ada',
      text: 'hidden',
      createdAt: '2026-08-28T12:00:00.000Z',
      sats: 21,
      amountUsd: null,
      amountChf: null,
      amountEur: null,
      amountPhp: null,
      hasPhoto: true,
      photoCount: 1,
      photoTakenAts: [null],
      photoTakenAt: null,
      hasVideo: true,
      videoContentType: 'video/mp4',
      parentId: 'parent-1',
      deletedAt: '2026-09-01T12:00:00.000Z',
      deletedBy: { id: 'staff', name: 'Mod', role: 'moderator' },
      accountId: 'acc-1',
    });
  });

  it('emits live null deletedAt and always includes parentId', () => {
    const row: MessageRow = {
      id: 'msg-live',
      accountId: 'acc-1',
      name: '',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      authorPubkey: 'aa'.repeat(32),
    };
    const body = serializeHiddenMessage(row, { id: null, name: null, role: null });
    expect(body['name']).toBe('');
    expect(body['deletedAt']).toBeNull();
    expect(body['parentId']).toBeNull();
    expect(body['hasPhoto']).toBe(false);
    expect(body['hasVideo']).toBe(false);
    expect(body['videoContentType']).toBeNull();
    expect(body['deletedBy']).toEqual({ id: null, name: null, role: null });
  });

  it('includes accountId for a 21.gifts author and omits store internals', () => {
    const row: MessageRow = {
      id: 'msg-hidden',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hidden',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      contentFp: 'ab'.repeat(32),
      ...unsignedNostrDefaults(),
      authorPubkey: 'aa'.repeat(32),
      eventId: 'ee'.repeat(32),
      nostrEvent: { id: 'ee'.repeat(32) },
      claimedUntil: 1,
      deletedAt: new Date('2026-09-01T12:00:00.000Z'),
      deletedBy: 'staff',
    };
    const body = serializeHiddenMessage(row, { id: 'staff', name: null, role: 'founder' });
    expect(body['accountId']).toBe('acc-1');
    expect(body).not.toHaveProperty('eventId');
    expect(body).not.toHaveProperty('nostrPublishState');
    expect(body).not.toHaveProperty('payable');
    expect(body).not.toHaveProperty('role');
    expect(body).not.toHaveProperty('nostrEvent');
    expect(body).not.toHaveProperty('claimedUntil');
    expect(body).not.toHaveProperty('contentFp');
    expect(body).not.toHaveProperty('authorPubkey');
    expect(body).not.toHaveProperty('nsec');
    expect(body).not.toHaveProperty('via');
  });

  it('marks external Nostr authors without exposing their pubkey', () => {
    const row: MessageRow = {
      id: 'msg-hidden-external',
      accountId: null,
      name: 'External',
      text: 'hidden',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      authorPubkey: 'aa'.repeat(32),
      deletedAt: new Date('2026-09-01T12:00:00.000Z'),
      deletedBy: 'staff',
    };
    const body = serializeHiddenMessage(row, {
      id: 'staff',
      name: 'Mod',
      role: 'moderator',
    });
    expect(body).toHaveProperty('via', 'nostr');
    expect(body).not.toHaveProperty('authorPubkey');
  });

  it('emits photoCount 0 when the row omits photoCount and hasPhoto is false', () => {
    const row: MessageRow = {
      id: 'msg-hidden-pc-0',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const body = serializeHiddenMessage(row, { id: null, name: null, role: null });
    expect(body['photoCount']).toBe(0);
    expect(body['photoTakenAts']).toEqual([]);
    expect(body).not.toHaveProperty('photoTakenAt');
  });

  it('emits photoCount 1 when the row omits photoCount and hasPhoto is true', () => {
    const row: MessageRow = {
      id: 'msg-hidden-pc-1',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'pic',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      ...unsignedNostrDefaults(),
    };
    const body = serializeHiddenMessage(row, {
      id: 'staff',
      name: 'Mod',
      role: 'moderator',
    });
    expect(body['photoCount']).toBe(1);
    expect(body['photoTakenAts']).toEqual([null]);
    expect(body['photoTakenAt']).toBeNull();
  });

  it('emits an explicit photoCount of 3 when hasPhoto is true', () => {
    const row: MessageRow = {
      id: 'msg-hidden-pc-3',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'pic',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: true,
      photoCount: 3,
      photoTakenAts: ['2025-06-07T08:09:10', null, null],
      ...unsignedNostrDefaults(),
    };
    const body = serializeHiddenMessage(row, {
      id: 'staff',
      name: 'Mod',
      role: 'moderator',
    });
    expect(body['photoCount']).toBe(3);
    expect(body['photoTakenAts']).toEqual(['2025-06-07T08:09:10', null, null]);
    expect(body).not.toHaveProperty('photoTakenAt');
  });

  it('includes goalSats when the stored value is a positive integer', () => {
    const row: MessageRow = {
      id: 'msg-hidden-goal',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'ask',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
      goalSats: 21000,
    };
    expect(
      serializeHiddenMessage(row, { id: 'staff', name: 'Mod', role: 'moderator' })['goalSats'],
    ).toBe(21000);
  });

  it('omits goalSats when unset, null, zero, or on a reply', () => {
    const row: MessageRow = {
      id: 'msg-hidden-nogoal',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const deletedBy = { id: null, name: null, role: null };
    expect(serializeHiddenMessage(row, deletedBy)).not.toHaveProperty('goalSats');
    expect(serializeHiddenMessage({ ...row, goalSats: null }, deletedBy)).not.toHaveProperty(
      'goalSats',
    );
    expect(serializeHiddenMessage({ ...row, goalSats: 0 }, deletedBy)).not.toHaveProperty(
      'goalSats',
    );
    expect(
      serializeHiddenMessage({ ...row, parentId: 'msg-top', goalSats: 21000 }, deletedBy),
    ).not.toHaveProperty('goalSats');
  });

  it('includes place only when set', () => {
    const row: MessageRow = {
      id: 'msg-hidden-place',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const deletedBy = { id: null, name: null, role: null };
    expect(serializeHiddenMessage(row, deletedBy)).not.toHaveProperty('place');
    expect(serializeHiddenMessage({ ...row, place: null }, deletedBy)).not.toHaveProperty('place');
    expect(
      serializeHiddenMessage(
        { ...row, place: { lat: 47.3, lng: 8.5, label: 'Zürich', address: null } },
        deletedBy,
      )['place'],
    ).toEqual({ lat: 47.3, lng: 8.5, label: 'Zürich', address: null });
    expect(
      serializeHiddenMessage(
        { ...row, place: { lat: 1, lng: 2, label: null, address: null } },
        deletedBy,
      )['place'],
    ).toEqual({ lat: 1, lng: 2, label: null, address: null });
  });

  it('includes shopAccount only when set', () => {
    const row: MessageRow = {
      id: 'msg-hidden-shop',
      accountId: 'acc-1',
      name: 'Ada',
      text: 'hi',
      createdAt: new Date('2026-08-28T12:00:00.000Z'),
      hasPhoto: false,
      ...unsignedNostrDefaults(),
    };
    const deletedBy = { id: null, name: null, role: null };
    expect(serializeHiddenMessage(row, deletedBy)).not.toHaveProperty('shopAccount');
    expect(serializeHiddenMessage({ ...row, shopAccount: null }, deletedBy)).not.toHaveProperty(
      'shopAccount',
    );
    expect(
      serializeHiddenMessage(
        { ...row, shopAccount: { id: 'shop-acc', username: 'ada', name: '' } },
        deletedBy,
      )['shopAccount'],
    ).toEqual({ id: 'shop-acc', username: 'ada', name: '' });
  });
});

describe('unsignedNostrDefaults', () => {
  it('supplies null parentId and authorPubkey', () => {
    expect(unsignedNostrDefaults()).toMatchObject({
      parentId: null,
      authorPubkey: null,
      eventId: null,
      nostrPublishState: 'pending',
      sats: 0,
      goalSats: null,
      goalRepayable: null,
      goalTermDays: null,
    });
  });
});

describe('detectImageContentType', () => {
  it('detects jpeg', () => {
    expect(detectImageContentType(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBe('image/jpeg');
  });

  it('detects png', () => {
    expect(
      detectImageContentType(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]),
      ),
    ).toBe('image/png');
  });

  it('detects webp', () => {
    const bytes = new Uint8Array(12);
    bytes.set([0x52, 0x49, 0x46, 0x46], 0);
    bytes.set([0x57, 0x45, 0x42, 0x50], 8);
    expect(detectImageContentType(bytes)).toBe('image/webp');
  });

  it('rejects gif, empty, and random bytes', () => {
    expect(detectImageContentType(new Uint8Array([0x47, 0x49, 0x46, 0x38]))).toBeNull();
    expect(detectImageContentType(new Uint8Array(0))).toBeNull();
    expect(detectImageContentType(new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });
});

describe('decodeForumPhoto', () => {
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const jpegB64 = Buffer.from(jpegBytes).toString('base64');

  it('decodes a tiny jpeg and copies bytes', () => {
    const photo = decodeForumPhoto('image/png', jpegB64);
    expect(photo).not.toBeNull();
    expect(photo?.contentType).toBe('image/jpeg');
    expect(photo?.bytes).toEqual(jpegBytes);
    if (photo !== null) {
      photo.bytes[0] = 0;
      const again = decodeForumPhoto('ignored', jpegB64);
      expect(again?.bytes[0]).toBe(0xff);
    }
  });

  it('rejects oversize payloads', () => {
    const big = new Uint8Array(MESSAGE_PHOTO_MAX_BYTES + 1);
    big[0] = 0xff;
    big[1] = 0xd8;
    big[2] = 0xff;
    expect(decodeForumPhoto('image/jpeg', Buffer.from(big).toString('base64'))).toBeNull();
  });

  it('rejects oversize encoded base64 before decode', () => {
    expect(
      decodeForumPhoto('image/jpeg', 'A'.repeat(MESSAGE_PHOTO_MAX_BASE64_LENGTH + 4)),
    ).toBeNull();
  });

  it('rejects base64 that is not a complete quartet', () => {
    expect(decodeForumPhoto('image/jpeg', '/9j/A')).toBeNull();
  });

  it('rejects bad base64', () => {
    expect(decodeForumPhoto('image/jpeg', '!!!not-base64!!!')).toBeNull();
  });

  it('rejects empty base64', () => {
    expect(decodeForumPhoto('image/jpeg', '')).toBeNull();
  });

  it('rejects base64 that decodes to empty bytes', () => {
    expect(decodeForumPhoto('image/jpeg', 'A')).toBeNull();
  });

  it('rejects wrong magic', () => {
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38]).toString('base64');
    expect(decodeForumPhoto('image/gif', gif)).toBeNull();
  });
});

describe('encodeMessageFeedCursor / decodeMessageFeedCursor', () => {
  it('round-trips a time cursor', () => {
    const cursor = { k: 't' as const, c: '2026-08-01T00:00:00.000Z', i: 'note-1' };
    expect(decodeMessageFeedCursor(encodeMessageFeedCursor(cursor))).toEqual(cursor);
  });

  it('round-trips a popular cursor', () => {
    const cursor = { k: 's' as const, s: 21, c: '2026-08-01T00:00:00.000Z', i: 'note-1' };
    expect(decodeMessageFeedCursor(encodeMessageFeedCursor(cursor))).toEqual(cursor);
  });

  it('returns null on garbage', () => {
    expect(decodeMessageFeedCursor('%%%')).toBeNull();
    expect(decodeMessageFeedCursor('not-json')).toBeNull();
    expect(decodeMessageFeedCursor('')).toBeNull();
  });

  it('returns null on a bad ISO createdAt', () => {
    expect(
      decodeMessageFeedCursor(encodeMessageFeedCursor({ k: 't', c: 'not-a-date', i: 'note-1' })),
    ).toBeNull();
  });

  it('returns null on a non-finite sats value', () => {
    const raw = Buffer.from(
      '{"k":"s","s":1e400,"c":"2026-08-01T00:00:00.000Z","i":"note-1"}',
      'utf8',
    ).toString('base64url');
    expect(decodeMessageFeedCursor(raw)).toBeNull();
  });

  it('returns null on an array payload, missing fields, or unknown k', () => {
    expect(decodeMessageFeedCursor(Buffer.from('[]', 'utf8').toString('base64url'))).toBeNull();
    expect(
      decodeMessageFeedCursor(
        Buffer.from('{"k":"t","c":1,"i":"note-1"}', 'utf8').toString('base64url'),
      ),
    ).toBeNull();
    expect(
      decodeMessageFeedCursor(
        Buffer.from('{"k":"x","c":"2026-08-01T00:00:00.000Z","i":"note-1"}', 'utf8').toString(
          'base64url',
        ),
      ),
    ).toBeNull();
  });
});

describe('forumPhotoResponse', () => {
  it('sets content-type and inline filename from stored mime', async () => {
    const cases = [
      { contentType: 'image/jpeg' as const, ext: 'jpg' },
      { contentType: 'image/png' as const, ext: 'png' },
      { contentType: 'image/webp' as const, ext: 'webp' },
    ];
    for (const { contentType, ext } of cases) {
      const bytes = new Uint8Array([1, 2, 3]);
      const res = forumPhotoResponse({ contentType, bytes });
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe(contentType);
      expect(res.headers.get('Content-Disposition')).toBe(`inline; filename="photo.${ext}"`);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    }
  });
});
