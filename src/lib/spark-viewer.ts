/** Read-only Spark viewer key custody and SDK adapter. */

import {
  SparkReadonlyClient,
  deriveViewerIdentityPublicKey,
  type QueryTokenTransactionsParams,
} from '@buildonspark/spark-sdk';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { openAesGcmEnvelope, sealAesGcmEnvelope } from '@/lib/aes-gcm-envelope';
import type { SqlClient } from '@/lib/auth/sql';
import { NOSTR_ENVELOPE_VERSION, zeroizeSecret } from '@/lib/nostr/keys';
import { bytesToHex, kekIdOf } from '@/lib/nostr/kek';

/** Spark mainnet configuration shared by derivation and read-only clients. */
const SPARK_MAINNET = { network: 'MAINNET' } as const;

/** AAD that binds the deployment viewer mnemonic to its one-row table. */
const VIEWER_AAD = new TextEncoder().encode('spark_viewer_key');

/** Fixed advisory-lock namespace for the single deployment viewer key. */
const SPARK_VIEWER_KEY_LOCK = 21_499_021;

/** Hard process-local bound for token owner lookups that are still in progress. */
const MAX_TOKEN_OWNER_RESOLUTIONS = 128;

/** One transfer returned by the SDK adapter. */
export interface SparkViewerTransfer {
  id: string;
  senderIdentityPublicKey: Uint8Array;
  receiverIdentityPublicKey: Uint8Array;
  status: number;
  totalValue: number;
  createdTime: Date | undefined;
  updatedTime: Date | undefined;
  /**
   * When the operator may end a transfer whose sender did not complete it. A
   * transfer without such a time carries 1970-01-01.
   */
  expiryTime?: Date | undefined;
  type: number;
  sparkInvoice: string;
  senders: Array<{ id: string; identityPublicKey: Uint8Array }>;
  receivers: Array<{
    id: string;
    identityPublicKey: Uint8Array;
    amountSats: number;
    status: number;
  }>;
  leaves: Array<{ value: number; senderId: string; receiverId: string }>;
}

/** Allow-listed non-secret facts from one token transaction. */
export interface SparkViewerTokenTransaction {
  hash: string;
  tokenIdentifier: string | null;
  direction: 'in' | 'out';
  amount: string;
  counterpartyPubkeys: string[];
  inputCount: number;
  resolvedInputCount: number;
  sparkInvoices: string[];
  type: 'create' | 'mint' | 'transfer' | 'unknown';
  status: number;
  createdTime: Date | undefined;
  expiryTime: Date | undefined;
}

/** One best-effort page of token-input owner enrichment. */
export interface SparkViewerTokenOwnerPage {
  transactions: SparkViewerTokenTransaction[];
  done: boolean;
}

/** Stateful, process-local token-input owner lookup for one history page. */
export interface SparkViewerTokenOwnerResolution {
  next(): Promise<SparkViewerTokenOwnerPage>;
}

/** One event of {@link SparkViewer.watchTransfers}. */
export type SparkViewerEvent =
  /** The stream is open: every transfer that becomes final from now on is told. */
  | { kind: 'connected' }
  /** Sign of life of an open stream; the operators send one every 5 s. */
  | { kind: 'heartbeat' }
  /** An incoming transfer became final (its sender cannot take it back). */
  | { kind: 'transfer'; transferId: string };

/** Read-only operator access used by the wallet transfer worker. */
export interface SparkViewer {
  transfers(input: {
    sparkAddress: string;
    limit: number;
    offset: number;
    createdAfter?: Date;
  }): Promise<{ transfers: SparkViewerTransfer[]; offset: number; rawCount: number }>;
  tokenTransactions(input: {
    sparkAddress: string;
    walletPubkey: string;
    pageSize: number;
    cursor?: string;
  }): Promise<{
    transactions: SparkViewerTokenTransaction[];
    hasNextPage: boolean;
    nextCursor: string | null;
    rawCount: number;
    ownerResolution?: SparkViewerTokenOwnerResolution;
  }>;
  balance(sparkAddress: string): Promise<number>;
  /**
   * Hear of the incoming transfers of a wallet from the operator's event
   * stream. The operator lets a viewer the wallet granted subscribe
   * (`HasReadAccessToWallet` in its `SubscribeToEvents`), repeats no missed
   * event, and tells only the sender of a returned transfer.
   *
   * @param input - Wallet key, the signal that ends the stream, and the
   *   listener.
   * @returns Resolves when the operator ends the stream; rejects when it
   *   refuses or breaks it.
   */
  watchTransfers?(input: {
    walletPubkey: string;
    signal: AbortSignal;
    onEvent: (event: SparkViewerEvent) => void;
  }): Promise<void>;
}

/** A retired viewer KEK rotation kept, and when it was retired. */
export interface RetiredSparkViewer {
  viewer: SparkViewer;
  /** `spark_viewer_retired_key.retired_at`. */
  retiredAt: Date;
}

/** One wallet (previous or current) the reader chooses a viewer for. */
export interface PreviousWalletTarget {
  sparkAddress: string;
  walletPubkey: string;
  /** When the wallet was replaced (`previous_wallet.replaced_at`), if known. */
  replacedAt?: Date | undefined;
  /**
   * `true` for a current wallet: the current viewer is probed first, then the
   * retired viewers newest first, and a remembered retired viewer is replaced
   * by the current one as soon as the current one returns data.
   */
  current?: boolean | undefined;
}

/**
 * Chooses the viewer a wallet granted ({@link previousWalletSparkViewer}).
 * The Spark SDK does not throw for a viewer a wallet never granted (or
 * replaced): it reads a balance of 0 and empty pages. So "no error" never
 * means "granted"; only a viewer that returns data is chosen.
 */
export interface PreviousWalletReader {
  /** `true` when KEK rotation kept at least one retired viewer. */
  readonly hasRetiredViewers: boolean;
  /**
   * `retired_at` of the newest retired viewer; `undefined` without retired
   * viewers. A current wallet is still read through the reader; when no
   * viewer returns data and the wallet became current (verified or
   * recovered) after this time, the worker stores its 0 read through the
   * current viewer.
   */
  readonly newestRetiredAt?: Date | undefined;
  /**
   * The viewer to read `wallet` with: the remembered one, else the first in
   * the chain that returns data. For a current wallet that remembered a
   * retired viewer, the current viewer once it returns data. Without retired
   * viewers, the current one.
   *
   * @returns The viewer, or `null` when retired viewers exist and no viewer
   *   in the chain returned data.
   * @throws The error of the first viewer that failed, when no viewer
   *   returned data and at least one failed.
   */
  viewerFor(wallet: PreviousWalletTarget): Promise<SparkViewer | null>;
  /** Drop the remembered viewer of `sparkAddress`; the next read probes the chain again. */
  forget(sparkAddress: string): void;
}

/** Viewer material retained only in process memory. */
export interface SparkViewerKey {
  publicKey: string;
  /** The current viewer; without retired viewers the only one the worker uses. */
  viewer: SparkViewer;
  /**
   * Reader for every wallet while retired viewers exist: chooses, per wallet,
   * the retired viewer it granted or the current viewer
   * ({@link previousWalletSparkViewer}); current wallets probe the current
   * viewer first. When no viewer returns data for a current wallet that
   * became current after `newestRetiredAt`, the worker stores its 0 read
   * through `viewer`. The same object as `viewer` when no retired viewer
   * exists.
   */
  previousWalletViewer: SparkViewer | PreviousWalletReader;
}

/**
 * Idempotent DDL for the one encrypted deployment viewer key and the retired
 * viewer keys KEK rotation keeps (`spark_viewer_retired_key`, matches
 * `docs/schema/spark_viewer_retired_key.sql`). The third step replaces an
 * older `viewer_kek_id` CHECK (`= 1`) with
 * `spark_viewer_key_viewer_kek_id_check` (`>= 1`) so KEK rotation can store
 * another id; it changes nothing on a database that already has it.
 */
export const SPARK_VIEWER_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS spark_viewer_key (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  viewer_identity_public_key text NOT NULL UNIQUE
    CHECK (viewer_identity_public_key ~ '^0[23][0-9a-f]{64}$'),
  viewer_mnemonic_ciphertext bytea NOT NULL,
  viewer_kek_id integer NOT NULL CHECK (viewer_kek_id >= 1),
  created_at timestamptz NOT NULL
)`,
  `DO $spark_viewer_columns$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'spark_viewer_key'
      AND column_name = 'nostr_nsec_ciphertext'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'spark_viewer_key'
      AND column_name = 'viewer_mnemonic_ciphertext'
  ) THEN
    ALTER TABLE spark_viewer_key RENAME COLUMN nostr_nsec_ciphertext TO viewer_mnemonic_ciphertext;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'spark_viewer_key'
      AND column_name = 'nostr_kek_id'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'spark_viewer_key'
      AND column_name = 'viewer_kek_id'
  ) THEN
    ALTER TABLE spark_viewer_key RENAME COLUMN nostr_kek_id TO viewer_kek_id;
  END IF;
END;
$spark_viewer_columns$`,
  `DO $spark_viewer_kek_id$
DECLARE
  c record;
BEGIN
  PERFORM pg_advisory_xact_lock(${String(SPARK_VIEWER_KEY_LOCK)});
  FOR c IN
    SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid = 'public.spark_viewer_key'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%viewer_kek_id%'
  LOOP
    IF c.conname <> 'spark_viewer_key_viewer_kek_id_check' OR c.def NOT LIKE '%viewer_kek_id >= 1%' THEN
      EXECUTE format('ALTER TABLE spark_viewer_key DROP CONSTRAINT %I', c.conname);
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.spark_viewer_key'::regclass
      AND conname = 'spark_viewer_key_viewer_kek_id_check'
  ) THEN
    ALTER TABLE spark_viewer_key
      ADD CONSTRAINT spark_viewer_key_viewer_kek_id_check CHECK (viewer_kek_id >= 1);
  END IF;
END;
$spark_viewer_kek_id$`,
  `CREATE TABLE IF NOT EXISTS spark_viewer_retired_key (
  identity_public_key text PRIMARY KEY CHECK (identity_public_key ~ '^0[23][0-9a-f]{64}$'),
  mnemonic_ciphertext bytea NOT NULL,
  kek_id integer NOT NULL CHECK (kek_id >= 1),
  retired_at timestamptz NOT NULL DEFAULT now()
)`,
];

/**
 * Apply the Spark viewer-key table DDL before `migrateDbChangeSchema`.
 *
 * @param sql - Parameter-bound SQL client.
 * @returns Resolves after every statement succeeds.
 */
export async function migrateSparkViewerSchema(sql: SqlClient): Promise<void> {
  for (const statement of SPARK_VIEWER_SCHEMA_SQL) {
    await sql.execute(statement);
  }
}

interface ViewerKeyRow {
  viewer_identity_public_key: string;
  viewer_mnemonic_ciphertext: Uint8Array;
  viewer_kek_id: number;
}

type SdkTransferPage = {
  transfers?: unknown;
  offset?: unknown;
};

type SdkTokenPage = {
  transactions?: unknown;
  pageResponse?: unknown;
};

const ALL_TRANSFER_TYPES = [0, 1, 2, 3, 4, 5, 30, 40] as const;

type SdkViewer = {
  getTransfers(input: {
    sparkAddress: string;
    limit: number;
    offset: number;
    types: readonly number[];
    createdAfter?: Date;
  }): Promise<SdkTransferPage>;
  getTokenTransactions(input: QueryTokenTransactionsParams): Promise<SdkTokenPage>;
  getOwnedBalance(sparkAddress: string): Promise<unknown>;
  // Protected members of `SparkReadonlyClient`: its own `subscribeToEvents`
  // names only the key of its signer, not a wallet that granted it access.
  config: { getCoordinatorAddress(): string };
  connectionManager: {
    createSparkStreamClient(address: string): Promise<{
      subscribe_to_events(
        input: { identityPublicKey: Uint8Array },
        options: { signal: AbortSignal },
      ): AsyncIterable<{ event?: SdkEvent | undefined }>;
    }>;
    /** Names the channel an address is reached over; the SDK shares channels by this name. */
    makeChannelKey(address: string, stream?: boolean): string;
  };
};

/**
 * Event streams one connection carries. A server should allow at least 100 on
 * one HTTP/2 connection (RFC 9113, 6.5.2); the next ones get a connection of
 * their own, so the number of wallets followed at once has no limit here.
 */
const STREAMS_PER_CONNECTION = 50;

/** One connection to the coordinator and the event streams it carries. */
interface StreamConnection {
  sdk: Promise<SdkViewer>;
  streams: number;
}

/** `SubscribeToEventsResponse.event` of the SDK, as far as it is read. */
type SdkEvent = {
  $case: string;
  receiverTransfer?: { transfer?: { id: string } | undefined };
};

function participantOf(value: unknown): { id: string; identityPublicKey: Uint8Array } | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Record<string, unknown>;
  return typeof row['id'] === 'string' && row['identityPublicKey'] instanceof Uint8Array
    ? { id: row['id'], identityPublicKey: new Uint8Array(row['identityPublicKey']) }
    : null;
}

function receiverOf(value: unknown): SparkViewerTransfer['receivers'][number] | null {
  const participant = participantOf(value);
  const row = value as Record<string, unknown>;
  return participant !== null &&
    typeof row['amountSats'] === 'number' &&
    typeof row['status'] === 'number'
    ? { ...participant, amountSats: row['amountSats'], status: row['status'] }
    : null;
}

function leafOf(value: unknown): SparkViewerTransfer['leaves'][number] | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Record<string, unknown>;
  const leaf = row['leaf'];
  if (
    typeof leaf !== 'object' ||
    leaf === null ||
    typeof (leaf as Record<string, unknown>)['value'] !== 'number' ||
    typeof row['transferSenderId'] !== 'string' ||
    typeof row['transferReceiverId'] !== 'string'
  ) {
    return null;
  }
  return {
    value: (leaf as Record<string, unknown>)['value'] as number,
    senderId: row['transferSenderId'],
    receiverId: row['transferReceiverId'],
  };
}

function transferOf(value: unknown): SparkViewerTransfer | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const row = value as Record<string, unknown>;
  if (
    typeof row['id'] !== 'string' ||
    typeof row['status'] !== 'number' ||
    typeof row['totalValue'] !== 'number' ||
    typeof row['type'] !== 'number'
  ) {
    return null;
  }
  const createdTime = row['createdTime'];
  const updatedTime = row['updatedTime'];
  const expiryTime = row['expiryTime'];
  return {
    id: row['id'],
    senderIdentityPublicKey:
      row['senderIdentityPublicKey'] instanceof Uint8Array
        ? new Uint8Array(row['senderIdentityPublicKey'])
        : new Uint8Array(),
    receiverIdentityPublicKey:
      row['receiverIdentityPublicKey'] instanceof Uint8Array
        ? new Uint8Array(row['receiverIdentityPublicKey'])
        : new Uint8Array(),
    status: row['status'],
    totalValue: row['totalValue'],
    createdTime: createdTime instanceof Date ? new Date(createdTime.getTime()) : undefined,
    updatedTime: updatedTime instanceof Date ? new Date(updatedTime.getTime()) : undefined,
    expiryTime: expiryTime instanceof Date ? new Date(expiryTime.getTime()) : undefined,
    type: row['type'],
    sparkInvoice: typeof row['sparkInvoice'] === 'string' ? row['sparkInvoice'] : '',
    senders: Array.isArray(row['senders'])
      ? row['senders']
          .map(participantOf)
          .filter(
            (sender): sender is { id: string; identityPublicKey: Uint8Array } => sender !== null,
          )
      : [],
    receivers: Array.isArray(row['receivers'])
      ? row['receivers']
          .map(receiverOf)
          .filter(
            (receiver): receiver is SparkViewerTransfer['receivers'][number] => receiver !== null,
          )
      : [],
    leaves: Array.isArray(row['leaves'])
      ? row['leaves']
          .map(leafOf)
          .filter((leaf): leaf is SparkViewerTransfer['leaves'][number] => leaf !== null)
      : [],
  };
}

function uint128Decimal(value: unknown): bigint | null {
  if (!(value instanceof Uint8Array) || value.length > 16) return null;
  let amount = 0n;
  for (const byte of value) amount = (amount << 8n) | BigInt(byte);
  return amount;
}

function compressedPublicKey(value: unknown): string | null {
  if (!(value instanceof Uint8Array)) return null;
  const key = bytesToHex(value);
  return /^0[23][0-9a-f]{64}$/.test(key) ? key : null;
}

function transactionHashOf(row: Record<string, unknown>): string | null {
  const hash = row['tokenTransactionHash'];
  return hash instanceof Uint8Array ? bytesToHex(hash) : null;
}

function tokenOutputOwners(values: readonly unknown[]): Array<{
  vout: number;
  id: string | null;
  owner: string;
  amount: bigint;
  tokenIdentifier: string | null;
}> {
  return values.flatMap((output, vout) => {
    if (typeof output !== 'object' || output === null) return [];
    const candidate = output as Record<string, unknown>;
    const owner = compressedPublicKey(candidate['ownerPublicKey']);
    const amount = uint128Decimal(candidate['tokenAmount']);
    if (owner === null || amount === null) return [];
    return [
      {
        vout,
        id: typeof candidate['id'] === 'string' && candidate['id'] !== '' ? candidate['id'] : null,
        owner,
        amount,
        tokenIdentifier:
          candidate['tokenIdentifier'] instanceof Uint8Array
            ? bytesToHex(candidate['tokenIdentifier'])
            : null,
      },
    ];
  });
}

function inputReferences(
  row: Record<string, unknown>,
  transaction: Record<string, unknown>,
): Array<{ outpoint: string; outputId: string | null }> {
  const tokenInputs = transaction['tokenInputs'];
  if (typeof tokenInputs !== 'object' || tokenInputs === null) return [];
  const input = tokenInputs as Record<string, unknown>;
  if (input['$case'] !== 'transferInput') return [];
  const transferInput = input['transferInput'];
  const outputsToSpend =
    typeof transferInput === 'object' && transferInput !== null
      ? (transferInput as Record<string, unknown>)['outputsToSpend']
      : null;
  const metadata = row['confirmationMetadata'];
  const spentMetadata =
    typeof metadata === 'object' && metadata !== null
      ? (metadata as Record<string, unknown>)['spentTokenOutputsMetadata']
      : null;
  if (!Array.isArray(outputsToSpend)) return [];
  return outputsToSpend.flatMap((reference, index) => {
    if (typeof reference !== 'object' || reference === null) return [];
    const ref = reference as Record<string, unknown>;
    const previousHash = ref['prevTokenTransactionHash'];
    const previousVout = ref['prevTokenTransactionVout'];
    if (
      !(previousHash instanceof Uint8Array) ||
      !Number.isSafeInteger(previousVout) ||
      (previousVout as number) < 0
    ) {
      return [];
    }
    const spent = Array.isArray(spentMetadata) ? spentMetadata[index] : undefined;
    const spentOutputId =
      typeof spent === 'object' && spent !== null
        ? (spent as Record<string, unknown>)['outputId']
        : null;
    const outputId =
      typeof spentOutputId === 'string' && spentOutputId !== '' ? spentOutputId : null;
    return [
      {
        outpoint: `${bytesToHex(previousHash)}:${String(previousVout)}`,
        outputId,
      },
    ];
  });
}

/** Non-secret transaction facts retained while input owners are resolved. */
interface TokenTransactionProjection {
  hash: string;
  status: number;
  type: SparkViewerTokenTransaction['type'];
  outputs: ReturnType<typeof tokenOutputOwners>;
  inputs: Array<{ outpoint: string; outputId: string | null }>;
  issuerPublicKey: string | null;
  mintTokenIdentifier: string | null;
  sparkInvoices: string[];
  createdTime: Date | undefined;
  expiryTime: Date | undefined;
}

/**
 * Copy the allow-listed token facts plus the outpoints/output ids needed for
 * owner lookup. SDK rows, confirmation metadata, and output secrets are
 * discarded before a process-local resolution can retain anything.
 */
function tokenTransactionProjection(value: unknown): TokenTransactionProjection | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Record<string, unknown>;
  const hash = transactionHashOf(row);
  const transaction = row['tokenTransaction'];
  if (
    hash === null ||
    typeof row['status'] !== 'number' ||
    typeof transaction !== 'object' ||
    transaction === null
  ) {
    return null;
  }
  const tx = transaction as Record<string, unknown>;
  const tokenInputs =
    typeof tx['tokenInputs'] === 'object' && tx['tokenInputs'] !== null
      ? (tx['tokenInputs'] as Record<string, unknown>)
      : {};
  const inputCase = tokenInputs['$case'];
  const type =
    inputCase === 'createInput'
      ? 'create'
      : inputCase === 'mintInput'
        ? 'mint'
        : inputCase === 'transferInput'
          ? 'transfer'
          : 'unknown';
  const mintInput =
    inputCase === 'mintInput' && typeof tokenInputs['mintInput'] === 'object'
      ? (tokenInputs['mintInput'] as Record<string, unknown>)
      : {};
  const createInput =
    inputCase === 'createInput' && typeof tokenInputs['createInput'] === 'object'
      ? (tokenInputs['createInput'] as Record<string, unknown>)
      : {};
  const createdTime = tx['clientCreatedTimestamp'];
  const expiryTime = tx['expiryTime'];
  return {
    hash,
    status: row['status'],
    type,
    outputs: tokenOutputOwners(Array.isArray(tx['tokenOutputs']) ? tx['tokenOutputs'] : []),
    inputs: inputReferences(row, tx),
    issuerPublicKey: compressedPublicKey(
      inputCase === 'mintInput' ? mintInput['issuerPublicKey'] : createInput['issuerPublicKey'],
    ),
    mintTokenIdentifier:
      mintInput['tokenIdentifier'] instanceof Uint8Array
        ? bytesToHex(mintInput['tokenIdentifier'])
        : null,
    sparkInvoices: Array.isArray(tx['invoiceAttachments'])
      ? tx['invoiceAttachments'].flatMap((attachment) => {
          if (typeof attachment !== 'object' || attachment === null) return [];
          const invoice = (attachment as Record<string, unknown>)['sparkInvoice'];
          return typeof invoice === 'string' && invoice !== '' ? [invoice] : [];
        })
      : [],
    createdTime: createdTime instanceof Date ? new Date(createdTime.getTime()) : undefined,
    expiryTime: expiryTime instanceof Date ? new Date(expiryTime.getTime()) : undefined,
  };
}

function tokenTransactionProjections(values: readonly unknown[]): TokenTransactionProjection[] {
  return values
    .map(tokenTransactionProjection)
    .filter((row): row is TokenTransactionProjection => row !== null);
}

function inputOwnerIndexes(values: readonly TokenTransactionProjection[]): {
  byOutpoint: Map<string, string>;
  byOutputId: Map<string, string>;
} {
  const byOutpoint = new Map<string, string>();
  const byOutputId = new Map<string, string>();
  for (const value of values) {
    value.outputs.forEach((output) => {
      byOutpoint.set(`${value.hash}:${String(output.vout)}`, output.owner);
      if (output.id !== null) byOutputId.set(output.id, output.owner);
    });
  }
  return { byOutpoint, byOutputId };
}

function mergeInputOwnerIndexes(
  target: { byOutpoint: Map<string, string>; byOutputId: Map<string, string> },
  source: { byOutpoint: ReadonlyMap<string, string>; byOutputId: ReadonlyMap<string, string> },
): void {
  for (const [outpoint, owner] of source.byOutpoint) target.byOutpoint.set(outpoint, owner);
  for (const [outputId, owner] of source.byOutputId) target.byOutputId.set(outputId, owner);
}

function unresolvedInputReferences(
  transactions: readonly TokenTransactionProjection[],
  owners: { byOutpoint: ReadonlyMap<string, string>; byOutputId: ReadonlyMap<string, string> },
): Array<{ outpoint: string; outputId: string | null }> {
  return transactions.flatMap((transaction) =>
    transaction.inputs.filter(
      (reference) =>
        !owners.byOutpoint.has(reference.outpoint) &&
        (reference.outputId === null || !owners.byOutputId.has(reference.outputId)),
    ),
  );
}

function tokenTransactionOf(
  row: TokenTransactionProjection,
  walletPubkey: string,
  inputOwners: readonly string[],
): SparkViewerTokenTransaction {
  const externalOutputs = row.outputs.filter((output) => output.owner !== walletPubkey);
  const ownOutputs = row.outputs.filter((output) => output.owner === walletPubkey);
  const direction = row.type === 'transfer' && inputOwners.includes(walletPubkey) ? 'out' : 'in';
  const attributedOutputs = direction === 'out' ? externalOutputs : ownOutputs;
  const amount = attributedOutputs.reduce((sum, output) => sum + output.amount, 0n);
  const tokenIdentifier =
    row.outputs.find((output) => output.tokenIdentifier !== null)?.tokenIdentifier ??
    row.mintTokenIdentifier;
  const counterpartyPubkeys =
    row.type === 'create' || row.type === 'mint'
      ? row.issuerPublicKey === null
        ? []
        : [row.issuerPublicKey]
      : direction === 'out'
        ? externalOutputs.map((output) => output.owner)
        : inputOwners;
  return {
    hash: row.hash,
    tokenIdentifier,
    direction,
    amount: amount.toString(),
    counterpartyPubkeys: [...new Set(counterpartyPubkeys)].sort(),
    inputCount: row.inputs.length,
    resolvedInputCount: inputOwners.length,
    sparkInvoices: [...row.sparkInvoices],
    type: row.type,
    status: row.status,
    createdTime: row.createdTime === undefined ? undefined : new Date(row.createdTime.getTime()),
    expiryTime: row.expiryTime === undefined ? undefined : new Date(row.expiryTime.getTime()),
  };
}

function tokenTransactionsOf(
  transactions: readonly TokenTransactionProjection[],
  walletPubkey: string,
  owners: { byOutpoint: ReadonlyMap<string, string>; byOutputId: ReadonlyMap<string, string> },
): SparkViewerTokenTransaction[] {
  return transactions.map((transaction) => {
    const inputOwners = transaction.inputs.flatMap((reference) => {
      const owner =
        owners.byOutpoint.get(reference.outpoint) ??
        (reference.outputId === null ? undefined : owners.byOutputId.get(reference.outputId));
      return owner === undefined ? [] : [owner];
    });
    return tokenTransactionOf(transaction, walletPubkey, inputOwners);
  });
}

interface CachedTokenOwnerResolution extends SparkViewerTokenOwnerResolution {
  current(): SparkViewerTokenTransaction[];
  finished(): boolean;
  update(transactions: readonly TokenTransactionProjection[], historyCursor: string | null): void;
}

function tokenOwnerResolution(
  sdk: SdkViewer,
  input: { sparkAddress: string; walletPubkey: string; pageSize: number },
  transactions: readonly TokenTransactionProjection[],
  owners: ReturnType<typeof inputOwnerIndexes>,
  historyCursor: string | null,
  onFailure: () => void,
): CachedTokenOwnerResolution {
  let currentProjections = transactions;
  let unresolved = unresolvedInputReferences(currentProjections, owners);
  let unresolvedKey = unresolved
    .map((reference) => `${reference.outpoint}\u0000${reference.outputId ?? ''}`)
    .sort()
    .join('\u0001');
  let unresolvedOutputIds = [
    ...new Set(
      unresolved.flatMap((reference) => (reference.outputId === null ? [] : [reference.outputId])),
    ),
  ];
  let lookupCursor: string | undefined;
  let outputLookupDone = unresolvedOutputIds.length === 0;
  const seenLookupCursors = new Set<string>();
  const seenHistoryCursors = new Set<string>();
  let inFlight: Promise<SparkViewerTokenOwnerPage> | undefined;

  const current = (): SparkViewerTokenTransaction[] =>
    tokenTransactionsOf(currentProjections, input.walletPubkey, owners);
  const done = (): boolean =>
    unresolvedInputReferences(currentProjections, owners).length === 0 ||
    (outputLookupDone && historyCursor === null);

  const advance = async (): Promise<SparkViewerTokenOwnerPage> => {
    if (done()) return { transactions: current(), done: true };
    if (!outputLookupDone) {
      const lookup = await sdk.getTokenTransactions({
        outputIds: unresolvedOutputIds,
        pageSize: input.pageSize,
        ...(lookupCursor === undefined ? {} : { cursor: lookupCursor }),
        direction: 'NEXT',
      });
      mergeInputOwnerIndexes(
        owners,
        inputOwnerIndexes(
          tokenTransactionProjections(
            Array.isArray(lookup.transactions) ? lookup.transactions : [],
          ),
        ),
      );
      const lookupResponse =
        typeof lookup.pageResponse === 'object' && lookup.pageResponse !== null
          ? (lookup.pageResponse as Record<string, unknown>)
          : {};
      if (lookupResponse['hasNextPage'] === true) {
        const nextCursor = lookupResponse['nextCursor'];
        if (
          typeof nextCursor !== 'string' ||
          nextCursor === '' ||
          seenLookupCursors.has(nextCursor)
        ) {
          throw new Error('Spark viewer token input cursor did not advance');
        }
        seenLookupCursors.add(nextCursor);
        lookupCursor = nextCursor;
      } else {
        outputLookupDone = true;
      }
      return { transactions: current(), done: done() };
    }
    const cursor = historyCursor as string;
    const history = await sdk.getTokenTransactions({
      sparkAddresses: [input.sparkAddress],
      pageSize: input.pageSize,
      cursor,
      direction: 'PREVIOUS',
    });
    mergeInputOwnerIndexes(
      owners,
      inputOwnerIndexes(
        tokenTransactionProjections(
          Array.isArray(history.transactions) ? history.transactions : [],
        ),
      ),
    );
    const historyResponse =
      typeof history.pageResponse === 'object' && history.pageResponse !== null
        ? (history.pageResponse as Record<string, unknown>)
        : {};
    if (historyResponse['hasPreviousPage'] === true) {
      const previousCursor = historyResponse['previousCursor'];
      if (
        typeof previousCursor !== 'string' ||
        previousCursor === '' ||
        previousCursor === cursor ||
        seenHistoryCursors.has(previousCursor)
      ) {
        throw new Error('Spark viewer token input history cursor did not advance');
      }
      seenHistoryCursors.add(previousCursor);
      historyCursor = previousCursor;
    } else {
      historyCursor = null;
    }
    return { transactions: current(), done: done() };
  };

  return {
    current,
    finished: done,
    update(nextTransactions, nextHistoryCursor) {
      currentProjections = nextTransactions;
      mergeInputOwnerIndexes(owners, inputOwnerIndexes(nextTransactions));
      unresolved = unresolvedInputReferences(currentProjections, owners);
      const nextUnresolvedKey = unresolved
        .map((reference) => `${reference.outpoint}\u0000${reference.outputId ?? ''}`)
        .sort()
        .join('\u0001');
      if (nextUnresolvedKey !== unresolvedKey) {
        unresolvedKey = nextUnresolvedKey;
        unresolvedOutputIds = [
          ...new Set(
            unresolved.flatMap((reference) =>
              reference.outputId === null ? [] : [reference.outputId],
            ),
          ),
        ];
        lookupCursor = undefined;
        outputLookupDone = unresolvedOutputIds.length === 0;
        seenLookupCursors.clear();
        historyCursor = nextHistoryCursor;
        seenHistoryCursors.clear();
      }
    },
    next() {
      inFlight ??= advance()
        .catch((error: unknown) => {
          onFailure();
          throw error;
        })
        .finally(() => {
          inFlight = undefined;
        });
      return inFlight;
    },
  };
}

function balanceSats(value: unknown): number {
  const raw =
    typeof value === 'object' && value !== null && 'balance' in value
      ? (value as { balance: unknown }).balance
      : value;
  const amount = typeof raw === 'bigint' ? Number(raw) : raw;
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) {
    throw new Error('Spark viewer returned an invalid balance');
  }
  return amount;
}

/**
 * The SDK shares one channel per address in the whole process, so a further
 * client alone would use the same connection. A client whose channels carry
 * another name opens its own.
 */
async function clientOnOwnConnection(mnemonic: string, name: number): Promise<SdkViewer> {
  const sdk = (await SparkReadonlyClient.createWithViewerKey(
    SPARK_MAINNET,
    mnemonic,
  )) as unknown as SdkViewer;
  const manager = sdk.connectionManager;
  const channelKey = manager.makeChannelKey.bind(manager);
  manager.makeChannelKey = (address, stream) => `${channelKey(address, stream)}|${String(name)}`;
  return sdk;
}

async function viewerFromMnemonic(mnemonic: string): Promise<SparkViewer> {
  const sdk = (await SparkReadonlyClient.createWithViewerKey(
    SPARK_MAINNET,
    mnemonic,
  )) as unknown as SdkViewer;
  const connections: StreamConnection[] = [{ sdk: Promise.resolve(sdk), streams: 0 }];
  let named = 0;
  /** A connection with room for one more stream. */
  const connectionWithRoom = (): StreamConnection => {
    const known = connections.find((connection) => connection.streams < STREAMS_PER_CONNECTION);
    if (known !== undefined) {
      return known;
    }
    named += 1;
    const opened = { sdk: clientOnOwnConnection(mnemonic, named), streams: 0 };
    connections.push(opened);
    // A connection that could not be made takes no further stream.
    opened.sdk.catch(() => connections.splice(connections.indexOf(opened), 1));
    return opened;
  };
  const ownerResolutions = new Map<string, CachedTokenOwnerResolution>();
  const waitingOwnerResolutions = new Set<string>();
  return {
    async transfers(input) {
      const page = await sdk.getTransfers({ ...input, types: ALL_TRANSFER_TYPES });
      const rawCount = Array.isArray(page.transfers) ? page.transfers.length : 0;
      const transfers = Array.isArray(page.transfers)
        ? page.transfers.map(transferOf).filter((row): row is SparkViewerTransfer => row !== null)
        : [];
      return { transfers, offset: typeof page.offset === 'number' ? page.offset : -1, rawCount };
    },
    async tokenTransactions(input) {
      const page = await sdk.getTokenTransactions({
        sparkAddresses: [input.sparkAddress],
        pageSize: input.pageSize,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        direction: 'PREVIOUS',
      });
      const rawCount = Array.isArray(page.transactions) ? page.transactions.length : 0;
      const rawTransactions = Array.isArray(page.transactions) ? page.transactions : [];
      const projectedTransactions = tokenTransactionProjections(rawTransactions);
      const localOwners = inputOwnerIndexes(projectedTransactions);
      const pageResponse =
        typeof page.pageResponse === 'object' && page.pageResponse !== null
          ? (page.pageResponse as Record<string, unknown>)
          : {};
      const historyCursor =
        pageResponse['hasPreviousPage'] === true &&
        typeof pageResponse['previousCursor'] === 'string' &&
        pageResponse['previousCursor'] !== ''
          ? pageResponse['previousCursor']
          : null;
      const pagePrefix = `${input.sparkAddress}\u0000${input.walletPubkey}\u0000${input.cursor ?? ''}\u0000`;
      const pageKey = `${pagePrefix}${projectedTransactions
        .map((transaction) => transaction.hash)
        .join(',')}`;
      const needsOwnerResolution =
        unresolvedInputReferences(projectedTransactions, localOwners).length > 0;
      for (const key of waitingOwnerResolutions) {
        if (key.startsWith(pagePrefix) && key !== pageKey) {
          waitingOwnerResolutions.delete(key);
        }
      }
      let ownerResolution = ownerResolutions.get(pageKey);
      if (ownerResolution === undefined) {
        for (const [key, cached] of ownerResolutions) {
          if (key.startsWith(pagePrefix)) {
            ownerResolutions.delete(key);
            ownerResolutions.set(pageKey, cached);
            ownerResolution = cached;
            break;
          }
        }
      }
      let transactions: SparkViewerTokenTransaction[];
      if (needsOwnerResolution) {
        if (ownerResolution === undefined) {
          const wasWaiting = waitingOwnerResolutions.has(pageKey);
          if (
            ownerResolutions.size < MAX_TOKEN_OWNER_RESOLUTIONS &&
            (waitingOwnerResolutions.size === 0 || wasWaiting)
          ) {
            waitingOwnerResolutions.delete(pageKey);
            const removeCreated = (): void => {
              for (const [key, cached] of ownerResolutions) {
                if (cached === created) {
                  ownerResolutions.delete(key);
                  break;
                }
              }
            };
            const created = tokenOwnerResolution(
              sdk,
              input,
              projectedTransactions,
              localOwners,
              historyCursor,
              removeCreated,
            );
            ownerResolution = created;
            ownerResolutions.set(pageKey, ownerResolution);
            transactions = ownerResolution.current();
          } else {
            waitingOwnerResolutions.add(pageKey);
            transactions = tokenTransactionsOf(
              projectedTransactions,
              input.walletPubkey,
              localOwners,
            );
          }
        } else {
          waitingOwnerResolutions.delete(pageKey);
          ownerResolutions.delete(pageKey);
          ownerResolutions.set(pageKey, ownerResolution);
          ownerResolution.update(projectedTransactions, historyCursor);
          transactions = ownerResolution.current();
          if (ownerResolution.finished()) {
            ownerResolutions.delete(pageKey);
            ownerResolution = undefined;
          }
        }
      } else {
        waitingOwnerResolutions.delete(pageKey);
        ownerResolutions.delete(pageKey);
        transactions = tokenTransactionsOf(projectedTransactions, input.walletPubkey, localOwners);
      }
      return {
        transactions,
        hasNextPage: pageResponse['hasPreviousPage'] === true,
        nextCursor:
          typeof pageResponse['previousCursor'] === 'string' &&
          pageResponse['previousCursor'] !== ''
            ? pageResponse['previousCursor']
            : null,
        rawCount,
        ...(ownerResolution === undefined ? {} : { ownerResolution }),
      };
    },
    async balance(sparkAddress) {
      return balanceSats(await sdk.getOwnedBalance(sparkAddress));
    },
    async watchTransfers({ walletPubkey, signal, onEvent }) {
      const connection = connectionWithRoom();
      connection.streams += 1;
      try {
        const { connectionManager, config } = await connection.sdk;
        const client = await connectionManager.createSparkStreamClient(
          config.getCoordinatorAddress(),
        );
        const identityPublicKey = new Uint8Array(Buffer.from(walletPubkey, 'hex'));
        for await (const { event } of client.subscribe_to_events(
          { identityPublicKey },
          { signal },
        )) {
          const transferId = event?.receiverTransfer?.transfer?.id;
          if (event?.$case === 'connected' || event?.$case === 'heartbeat') {
            onEvent({ kind: event.$case });
          } else if (event?.$case === 'receiverTransfer' && transferId !== undefined) {
            onEvent({ kind: 'transfer', transferId });
          }
        }
      } finally {
        connection.streams -= 1;
      }
    },
  };
}

async function publicKeyFromMnemonic(mnemonic: string): Promise<string> {
  const derived = (await deriveViewerIdentityPublicKey(SPARK_MAINNET, mnemonic)) as unknown;
  const publicKey =
    typeof derived === 'string'
      ? derived.toLowerCase()
      : derived instanceof Uint8Array
        ? bytesToHex(derived)
        : '';
  if (!/^0[23][0-9a-f]{64}$/.test(publicKey)) {
    throw new Error('Spark viewer returned an invalid identity public key');
  }
  return publicKey;
}

async function openEnvelope(envelope: Uint8Array, kek: Uint8Array): Promise<Uint8Array> {
  if (envelope.length < 33 || envelope[0] !== NOSTR_ENVELOPE_VERSION) {
    throw new Error('Spark viewer envelope is invalid');
  }
  const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  if (view.getUint32(1, false) !== kekIdOf(kek) || kek.length !== 32) {
    throw new Error('Spark viewer envelope key is invalid');
  }
  const nonce = envelope.subarray(5, 17);
  const ciphertext = envelope.subarray(17);
  const key = await crypto.subtle.importKey('raw', kek, { name: 'AES-GCM' }, false, ['decrypt']);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: VIEWER_AAD },
      key,
      ciphertext,
    ),
  );
}

/**
 * Generate a fresh viewer mnemonic and seal it under `kek` and its KEK id.
 * The mnemonic bytes are zeroed before this returns; only the envelope and
 * the derived public key leave it.
 *
 * @param kek - Current `NOSTR_NSEC_KEK`.
 * @returns The row to store.
 */
async function freshViewerRow(kek: Uint8Array): Promise<ViewerKeyRow> {
  const mnemonic = generateMnemonic(wordlist, 128);
  const plain = new TextEncoder().encode(mnemonic);
  try {
    const publicKey = await publicKeyFromMnemonic(mnemonic);
    const kekId = kekIdOf(kek);
    return {
      viewer_identity_public_key: publicKey,
      viewer_mnemonic_ciphertext: await sealAesGcmEnvelope(plain, kek, VIEWER_AAD, kekId),
      viewer_kek_id: kekId,
    };
  } finally {
    zeroizeSecret(plain);
  }
}

/**
 * AES-GCM additional data of a retired viewer mnemonic: it binds the
 * envelope to the viewer's identity public key, so it never opens as the
 * current viewer (`spark_viewer_key`) nor as another retired viewer.
 *
 * @param identityPublicKey - 66 hex identity public key of the retired viewer.
 * @returns `spark_viewer_retired_key:<identityPublicKey>` as UTF-8 bytes.
 */
export function sparkViewerRetiredKeyAad(identityPublicKey: string): Uint8Array {
  return new TextEncoder().encode(`spark_viewer_retired_key:${identityPublicKey}`);
}

/**
 * KEK rotation of the deployment viewer key: when the stored row is under
 * another KEK id than `kek`, open its mnemonic with `previousKek`, keep it as
 * a retired viewer (`spark_viewer_retired_key`: the same identity public key,
 * the mnemonic sealed under `kek` with {@link sparkViewerRetiredKeyAad}), and
 * replace the row in place with a freshly generated mnemonic sealed under
 * `kek`. Previous wallets cannot grant a new viewer, and current wallets grant
 * it only when the member next opens the app, so the retired viewer keeps
 * them readable ({@link previousWalletSparkViewer}). Runs in one
 * transaction under the viewer-key advisory lock, the lock
 * {@link ensureSparkViewer} holds; the UPDATE is conditional on the old id
 * and the retired row is written only when it succeeded, so concurrent boots
 * replace it once. The opened mnemonic is zeroed. Wallets then see the new
 * `walletViewerPublicKey` in `GET /me` and grant it.
 *
 * @param sql - SQL client with transactions.
 * @param kek - Current `NOSTR_NSEC_KEK` (bound to `NOSTR_NSEC_KEK_ID`).
 * @param previousKek - `NOSTR_NSEC_KEK_PREVIOUS`, or `undefined` when unset.
 * @returns `true` when the row was replaced, `false` when there is no row,
 *   it is already under the id of `kek`, or another boot replaced it first.
 * @throws Error('Spark viewer key custody is unavailable') without
 *   transactions; Error('NOSTR_NSEC_KEK_PREVIOUS is required to retire the
 *   Spark viewer key') when the row is under another id and `previousKek` is
 *   unset; the Web Crypto error when `previousKek` does not open it (nothing
 *   is written); key generation, sealing, or SQL errors.
 */
export async function rotateSparkViewerKey(
  sql: SqlClient,
  kek: Uint8Array,
  previousKek: Uint8Array | undefined,
): Promise<boolean> {
  if (sql.transaction === undefined) {
    throw new Error('Spark viewer key custody is unavailable');
  }
  return sql.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [SPARK_VIEWER_KEY_LOCK]);
    const stored = (
      await tx.query<ViewerKeyRow>(
        `SELECT viewer_identity_public_key, viewer_mnemonic_ciphertext, viewer_kek_id
         FROM spark_viewer_key WHERE singleton = true`,
      )
    )[0];
    if (stored === undefined || Number(stored.viewer_kek_id) === kekIdOf(kek)) {
      return false;
    }
    if (previousKek === undefined) {
      throw new Error('NOSTR_NSEC_KEK_PREVIOUS is required to retire the Spark viewer key');
    }
    const old = await openAesGcmEnvelope(
      new Uint8Array(stored.viewer_mnemonic_ciphertext),
      previousKek,
      VIEWER_AAD,
    );
    try {
      const row = await freshViewerRow(kek);
      const updated = await tx.query<{ singleton: boolean }>(
        `UPDATE spark_viewer_key
         SET viewer_identity_public_key = $1, viewer_mnemonic_ciphertext = $2,
             viewer_kek_id = $3, created_at = now()
         WHERE singleton = true AND viewer_kek_id = $4
         RETURNING singleton`,
        [
          row.viewer_identity_public_key,
          row.viewer_mnemonic_ciphertext,
          row.viewer_kek_id,
          Number(stored.viewer_kek_id),
        ],
      );
      if (updated.length === 0) return false;
      const identity = stored.viewer_identity_public_key;
      const kekId = kekIdOf(kek);
      const retired = await sealAesGcmEnvelope(old, kek, sparkViewerRetiredKeyAad(identity), kekId);
      await tx.execute(
        `INSERT INTO spark_viewer_retired_key (identity_public_key, mnemonic_ciphertext, kek_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (identity_public_key) DO NOTHING`,
        [identity, retired, kekId],
      );
      return true;
    } finally {
      zeroizeSecret(old);
    }
  });
}

/**
 * Whether `viewer` returns any data for `wallet`: a balance above 0, at least
 * one transfer, or at least one token transaction (first unfiltered page of
 * one entry each, counted before normalization).
 *
 * @param viewer - Viewer to probe.
 * @param wallet - Wallet to probe.
 * @returns `true` on the first read that returns data.
 * @throws SDK errors of the probe reads.
 */
async function viewerHasData(viewer: SparkViewer, wallet: PreviousWalletTarget): Promise<boolean> {
  if ((await viewer.balance(wallet.sparkAddress)) > 0) return true;
  const transfers = await viewer.transfers({
    sparkAddress: wallet.sparkAddress,
    limit: 1,
    offset: 0,
  });
  if (transfers.rawCount > 0) return true;
  const tokens = await viewer.tokenTransactions({
    sparkAddress: wallet.sparkAddress,
    walletPubkey: wallet.walletPubkey,
    pageSize: 1,
  });
  return tokens.rawCount > 0;
}

/**
 * Reader for every wallet while retired viewers exist. A previous wallet
 * cannot grant a new viewer, so after a KEK rotation only the viewer it
 * granted while it was current can read it; a current wallet grants the new
 * viewer only when the member next opens the app. The Spark SDK reads 0 and
 * empty pages (no error) through any viewer the wallet did not grant. For a
 * previous wallet it probes, in this order:
 * 1. when `replacedAt` is known, the viewer that was current when the wallet
 *    was replaced: the oldest retired viewer retired after `replacedAt`, or
 *    the current viewer when none was;
 * 2. the other retired viewers, newest first;
 * 3. the current viewer.
 * For a current wallet (`current: true`) it probes the current viewer first,
 * then the retired viewers, newest first.
 * The first viewer that returns data (a balance above 0, a transfer, or a
 * token transaction) is chosen and remembered per Spark address. A probe
 * error counts as no data for that viewer. While a current wallet is read
 * through a remembered retired viewer, each read probes the current viewer
 * first and switches to it once it returns data (the app granted it); a
 * failed probe keeps the retired viewer. While a current wallet is read
 * through the remembered current viewer, each read probes the current viewer
 * again: with data it stays; without, a retired viewer that returns data is
 * chosen instead (the grant moved back to it, so no empty read is stored as
 * 0), and when none does the current viewer stays (a wallet emptied after it
 * granted that viewer). A failed probe of the current viewer throws; a failed
 * probe of a retired viewer throws only when no retired viewer returns data.
 *
 * @param current - The current deployment viewer.
 * @param retired - Retired viewers with their retirement time, newest first.
 * @returns The reader, with `newestRetiredAt` set to the `retiredAt` of
 *   `retired[0]`. Without retired viewers it always chooses `current` and
 *   `newestRetiredAt` is `undefined`.
 */
export function previousWalletSparkViewer(
  current: SparkViewer,
  retired: readonly RetiredSparkViewer[],
): PreviousWalletReader {
  const chain = [...retired.map((item) => item.viewer), current];
  const chosen = new Map<string, SparkViewer>();
  const order = (wallet: PreviousWalletTarget): SparkViewer[] => {
    if (wallet.current === true) return [current, ...retired.map((item) => item.viewer)];
    const replacedAt = wallet.replacedAt;
    if (replacedAt === undefined) return chain;
    const after = retired.filter((item) => item.retiredAt.getTime() > replacedAt.getTime());
    const granted = after[after.length - 1]?.viewer ?? current;
    return [granted, ...chain.filter((viewer) => viewer !== granted)];
  };
  return {
    hasRetiredViewers: retired.length > 0,
    newestRetiredAt: retired[0]?.retiredAt,
    async viewerFor(wallet) {
      if (retired.length === 0) return current;
      const remembered = chosen.get(wallet.sparkAddress);
      if (remembered !== undefined) {
        if (wallet.current !== true) return remembered;
        if (remembered === current) {
          // An empty read through the current viewer is stored as a real 0,
          // so check the grant again: the current viewer still returns data,
          // or no retired viewer does (a wallet emptied after granting it).
          // A retired viewer with data means the grant moved back to it. A
          // failed probe of the current viewer throws, and a failed retired
          // probe throws when no retired viewer has data, so the worker
          // stores nothing for this read.
          if (await viewerHasData(current, wallet)) return current;
          const failures: unknown[] = [];
          for (const item of retired) {
            try {
              if (await viewerHasData(item.viewer, wallet)) {
                chosen.set(wallet.sparkAddress, item.viewer);
                return item.viewer;
              }
            } catch (error) {
              failures.push(error);
            }
          }
          if (failures.length > 0) throw failures[0];
          return current;
        }
        const granted = await viewerHasData(current, wallet).catch(() => false);
        if (!granted) return remembered;
        chosen.set(wallet.sparkAddress, current);
        return current;
      }
      const failures: unknown[] = [];
      for (const viewer of order(wallet)) {
        try {
          if (await viewerHasData(viewer, wallet)) {
            chosen.set(wallet.sparkAddress, viewer);
            return viewer;
          }
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) throw failures[0];
      return null;
    },
    forget(sparkAddress) {
      chosen.delete(sparkAddress);
    },
  };
}

/**
 * Open every retired viewer under the KEK id of `kek`, newest first. Each
 * mnemonic must derive the identity public key it is stored under; the
 * plaintext bytes are zeroed.
 *
 * @param sql - SQL client.
 * @param kek - Current `NOSTR_NSEC_KEK`.
 * @returns Read-only viewers with their retirement time, newest retired first.
 * @throws When an envelope does not open or a mnemonic derives another key.
 */
async function retiredSparkViewers(sql: SqlClient, kek: Uint8Array): Promise<RetiredSparkViewer[]> {
  const rows = await sql.query<{
    identity_public_key: string;
    mnemonic_ciphertext: Uint8Array;
    retired_at: Date | string;
  }>(
    `SELECT identity_public_key, mnemonic_ciphertext, retired_at FROM spark_viewer_retired_key
     WHERE kek_id = $1
     ORDER BY retired_at DESC, identity_public_key`,
    [kekIdOf(kek)],
  );
  const viewers: RetiredSparkViewer[] = [];
  for (const row of rows) {
    const plain = await openAesGcmEnvelope(
      new Uint8Array(row.mnemonic_ciphertext),
      kek,
      sparkViewerRetiredKeyAad(row.identity_public_key),
    );
    try {
      const mnemonic = new TextDecoder().decode(plain);
      if ((await publicKeyFromMnemonic(mnemonic)) !== row.identity_public_key) {
        throw new Error('Retired Spark viewer key does not match its public key');
      }
      viewers.push({
        viewer: await viewerFromMnemonic(mnemonic),
        retiredAt: new Date(row.retired_at),
      });
    } finally {
      zeroizeSecret(plain);
    }
  }
  return viewers;
}

/**
 * Load or create the deployment viewer key, or create an ephemeral memory key.
 *
 * The durable path holds a transaction advisory lock across the absent-row
 * check and insert. The mnemonic is encrypted before insertion and is never
 * returned. The caller receives only its public key and a read-only adapter.
 * The row is created and opened under the KEK id of `kek`; a row under
 * another id is refused (the boot runs {@link rotateSparkViewerKey} first).
 * After the transaction, every retired viewer under the id of `kek`
 * (`spark_viewer_retired_key`, newest first) is opened and checked against
 * its identity public key. With at least one, `previousWalletViewer` is the
 * reader that chooses per wallet (previous and current) the viewer it granted
 * ({@link previousWalletSparkViewer}); without any, it is the current viewer.
 * An ephemeral key has no retired viewer.
 *
 * @param sql - SQL client for durable custody, or undefined for an ephemeral key.
 * @param kek - `NOSTR_NSEC_KEK` bytes for durable custody.
 * @returns `{ publicKey, viewer, previousWalletViewer }`: the public
 *   identity, the current read-only viewer, and the reader for every wallet
 *   (the same object as `viewer` without retired viewers).
 * @throws When key generation, encryption, decryption, derivation, or SDK
 *   creation fails, also for a retired viewer.
 */
export async function ensureSparkViewer(
  sql: SqlClient | undefined,
  kek: Uint8Array | undefined,
): Promise<SparkViewerKey> {
  if (sql === undefined) {
    const mnemonic = generateMnemonic(wordlist, 128);
    const viewer = await viewerFromMnemonic(mnemonic);
    return {
      publicKey: await publicKeyFromMnemonic(mnemonic),
      viewer,
      previousWalletViewer: viewer,
    };
  }
  if (kek === undefined || sql.transaction === undefined) {
    throw new Error('Spark viewer key custody is unavailable');
  }
  const material = await sql.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [SPARK_VIEWER_KEY_LOCK]);
    let row = (
      await tx.query<ViewerKeyRow>(
        `SELECT viewer_identity_public_key, viewer_mnemonic_ciphertext, viewer_kek_id
         FROM spark_viewer_key WHERE singleton = true`,
      )
    )[0];
    if (row === undefined) {
      row = await freshViewerRow(kek);
      await tx.execute(
        `INSERT INTO spark_viewer_key
           (singleton, viewer_identity_public_key, viewer_mnemonic_ciphertext, viewer_kek_id, created_at)
         VALUES (true, $1, $2, $3, now())`,
        [row.viewer_identity_public_key, row.viewer_mnemonic_ciphertext, row.viewer_kek_id],
      );
    }
    return row;
  });
  const plain = await openEnvelope(new Uint8Array(material.viewer_mnemonic_ciphertext), kek);
  let current: { publicKey: string; viewer: SparkViewer };
  try {
    const mnemonic = new TextDecoder().decode(plain);
    const publicKey = await publicKeyFromMnemonic(mnemonic);
    if (
      publicKey !== material.viewer_identity_public_key ||
      material.viewer_kek_id !== kekIdOf(kek)
    ) {
      throw new Error('Spark viewer key does not match its public key');
    }
    current = { publicKey, viewer: await viewerFromMnemonic(mnemonic) };
  } finally {
    zeroizeSecret(plain);
  }
  const retired = await retiredSparkViewers(sql, kek);
  return {
    ...current,
    previousWalletViewer:
      retired.length === 0 ? current.viewer : previousWalletSparkViewer(current.viewer, retired),
  };
}
