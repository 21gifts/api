import { openAuthStore } from '@/lib/auth/open-store';
import type { MergeDb } from '@/lib/account-merge';
import type { SqlClient } from '@/lib/auth/sql';
import { parsePreviousRecoveryShareKek, parseRecoveryShareKek } from '@/lib/auth/recovery-share';
import type { AuthStore } from '@/lib/auth/store';
import { rotateKeks } from '@/lib/kek-rotation';
import { bindKekId, parseKekId, parseNostrKek, parsePreviousNostrKek } from '@/lib/nostr/kek';
import {
  migrateNostrRetiredKeySchema,
  PostgresNostrRetiredKeyStore,
  type NostrRetiredKeyStore,
} from '@/lib/nostr/retired-key';
import { forgetNostrAnnouncements } from '@/lib/nostr/worker';
import { WebsocketNostrQuerier, type NostrQuerier } from '@/lib/nostr/query';
import { resolveZapRelays } from '@/lib/nostr/relays';
import { backfillExternalZappers, backfillZapPayments } from '@/lib/nostr/zap-index';
import {
  InMemoryBtcUsdStore,
  PostgresBtcUsdStore,
  fillRatesForGiftRange,
  migrateBtcUsdSchema,
  type BtcUsdRateBook,
} from '@/lib/btc-usd-store';
import { resolveCandlesUrl, type FetchFn } from '@/lib/btc-usd-candles';
import { resolveFrankfurterUrl } from '@/lib/usd-fiat-candles';
import {
  InMemoryFiatStore,
  PostgresFiatStore,
  fillFiatRatesForGiftRange,
  migrateFiatSchema,
  type FiatRateBook,
} from '@/lib/usd-fiat-store';
import { holdDbChangeBootLock, listDbChanges, migrateDbChangeSchema } from '@/lib/db-change';
import { migrateShopPaymentSchema } from '@/lib/shop-payment-store';
import {
  InMemoryFxSpotStore,
  PostgresFxSpotStore,
  migrateFxSpotSchema,
  type FxSpotStore,
} from '@/lib/fx-spot-store';
import { migrateBannerSchema, PostgresBannerStore, type BannerStore } from '@/lib/banner-store';
import { mapGiftQueryRow } from '@/lib/gift';
import {
  migrateGiftSchema,
  repairGiftKind,
  QueryGiftStore,
  type GiftDebugRow,
  type GiftStore,
} from '@/lib/gift-store';
import { SqlGiftRecorder, type GiftRecorder } from '@/lib/gift-recorder';
import { logEvent, setDiagnosticSink } from '@/lib/log';
import { migrateApiLogSchema, PostgresApiLogStore, type ApiLogStore } from '@/lib/api-log';
import {
  migrateDiagnosticSchema,
  PostgresDiagnosticStore,
  type DiagnosticStore,
} from '@/lib/diagnostic-log';
import { migrateContactSchema, PostgresContactStore, type ContactStore } from '@/lib/contact-store';
import {
  migrateMemberHabitSchema,
  PostgresMemberHabitStore,
  type MemberHabitStore,
} from '@/lib/member-habit-store';
import {
  InMemoryPosStore,
  PostgresPosStore,
  migratePosSchema,
  type PosStore,
} from '@/lib/pos-store';
import {
  migrateConversationSchema,
  PostgresConversationStore,
  type ConversationStore,
} from '@/lib/conversation-store';
import { migrateMessageSchema, PostgresMessageStore, type MessageStore } from '@/lib/message-store';
import { PostgresTranslationStore, type TranslationStore } from '@/lib/translation-store';
import {
  migrateNotificationSchema,
  PostgresNotificationStore,
  type NotificationStore,
} from '@/lib/notification-store';
import { migratePushSchema, PostgresPushStore, type PushStore } from '@/lib/push-store';
import { removeUnadmittedDamusThreads } from '@/lib/conversation-push';
import { migrateTrustSchema, PostgresTrustStore, type TrustStore } from '@/lib/trust-store';
import { migrateFundingSchema, PostgresFundingStore, type FundingStore } from '@/lib/funding-store';
import {
  InMemoryDailyRosterStore,
  PostgresDailyRosterStore,
  migrateDailyRosterSchema,
  linkDailyRosterAccounts,
  type DailyRosterStore,
} from '@/lib/daily-roster-store';
import {
  InMemoryFondPayoutStore,
  PostgresFondPayoutStore,
  migrateFondPayoutSchema,
  type FondPayoutStore,
} from '@/lib/fond-payout-store';
import { resolveLnurlServerConfig, type LnurlServerConfig } from '@/lib/config';
import { PostgresDebugDbStore, type DebugDbStore } from '@/lib/debug-db';
import {
  migrateSparkInvoiceSchema,
  PostgresSparkInvoiceStore,
  type SparkInvoiceStore,
} from '@/lib/spark-invoice-store';
import { migrateSparkTransferClaimSchema } from '@/lib/spark-transfer-claim';
import {
  migrateWalletSchema,
  PostgresWalletStore,
  repairWalletPaymentPairs,
  type WalletStore,
} from '@/lib/wallet-store';
import { PostgresWalletUsageStore, type WalletUsageStore } from '@/lib/wallet-usage-store';
import {
  migrateOperatorLoginSchema,
  PostgresOperatorLoginStore,
  type OperatorLoginStore,
} from '@/lib/operator-login-store';
import {
  migrateLoginGateSchema,
  PostgresLoginGateStore,
  type LoginGateStore,
} from '@/lib/login-gate-store';
import {
  migrateMemberEventSchema,
  PostgresMemberEventStore,
  type MemberEventStore,
} from '@/lib/member-event-store';
import {
  migrateShopIdentitySchema,
  PostgresShopIdentityStore,
  type ShopIdentityStore,
} from '@/lib/shop-identity';
import {
  ensureSparkViewer,
  migrateSparkViewerSchema,
  type PreviousWalletReader,
  type SparkViewer,
} from '@/lib/spark-viewer';
import {
  PostgresWalletTransferStore,
  type ObservedCounterpartyStore,
  type ObservedPaymentStore,
  type TillReceiptStore,
  type WalletTransferStore,
} from '@/lib/wallet-transfer-store';
import {
  PostgresWelcomeInvoiceReservationStore,
  type WelcomeInvoiceReservationStore,
} from '@/lib/welcome-reservation';

/** Auth, gift, forum, contact, conversation, notification, push, trust, funding, and FX persistence produced from `DATABASE_URL`. */
export interface BootStores {
  /** Durable or in-memory account store. */
  authStore: AuthStore;
  /**
   * Postgres-backed gift stats, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  giftStore: GiftStore | undefined;
  /**
   * Inserts proven gifts into `gift`, or `undefined` when no SQL client was
   * opened. `src/index.ts` passes it to the Fond paid worker; without it,
   * `persistProvenGift` uses `NoopGiftRecorder`.
   */
  giftRecorder: GiftRecorder | undefined;
  /** BTC-USD rate book (memory when no SQL; Postgres otherwise). */
  btcUsdRates: BtcUsdRateBook;
  /** USD→CHF/EUR/PHP rate book (memory when no SQL; Postgres otherwise). */
  fiatRates: FiatRateBook;
  /** Last good BTC spot quote for `GET /fx/spot` (memory when no SQL; `btc_fiat_spot` otherwise). */
  fxSpotStore: FxSpotStore;
  /**
   * Postgres-backed forum store, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  messageStore: MessageStore | undefined;
  /** Postgres shop identities/outboxes, or `undefined` on memory boots. */
  shopIdentityStore: ShopIdentityStore | undefined;
  /**
   * Postgres-backed translation cache, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  translationStore: TranslationStore | undefined;
  /**
   * Postgres-backed conversation translation cache, or `undefined` when no
   * SQL client was opened so `conversationRoutes` constructs one
   * {@link InMemoryTranslationStore}. Aimed at `conversation_message_translation`.
   */
  conversationTranslationStore: TranslationStore | undefined;
  /** Parsed KEK when DATABASE_URL is set; `undefined` on memory boots. */
  nostrKek: Uint8Array | undefined;
  /**
   * Parsed `RECOVERY_SHARE_KEK` (distinct from `nostrKek`) when DATABASE_URL is
   * set; `undefined` on memory boots.
   */
  recoveryShareKek: Uint8Array | undefined;
  /**
   * Postgres-backed contact mailbox, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  contactStore: ContactStore | undefined;
  /**
   * Postgres-backed member habits, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  memberHabitStore: MemberHabitStore | undefined;
  /** POS charge store (memory when no SQL; Postgres otherwise). */
  posStore: PosStore;
  /**
   * Postgres-backed HTTP audit log, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  apiLogStore: ApiLogStore | undefined;
  /**
   * Postgres-backed diagnostic events, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  diagnosticStore: DiagnosticStore | undefined;
  /**
   * Postgres-backed private messaging store, or `undefined` when no SQL
   * client was opened so `createApp` keeps the empty in-memory default.
   */
  conversationStore: ConversationStore | undefined;
  /**
   * Postgres-backed in-app notifications, or `undefined` on memory boots.
   */
  notificationStore: NotificationStore | undefined;
  /**
   * Postgres-backed push store, or `undefined` when no SQL client was
   * opened so the entry point keeps an in-memory default.
   */
  pushStore: PushStore | undefined;
  /**
   * Postgres-backed trust-edge store, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  trustStore: TrustStore | undefined;
  /**
   * Postgres-backed funding-grant store, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  fundingStore: FundingStore | undefined;
  /**
   * Daily payout roster. Always present: in-memory when no SQL client was
   * opened, Postgres otherwise.
   */
  rosterStore: DailyRosterStore;
  /**
   * Durable `fond_payout` queue. Always present: in-memory when no SQL client
   * was opened, Postgres otherwise.
   */
  fondPayoutStore: FondPayoutStore;
  /** Operator dump of `db_change`, or `undefined` on memory boots. */
  listDbChange: ((limit: number) => Promise<unknown[]>) | undefined;
  /**
   * Postgres reader for `GET /debug/db`, or `undefined` when no SQL client
   * was opened so the route answers 503.
   */
  debugDbStore: DebugDbStore | undefined;
  /**
   * Profile photo and wide image, or `undefined` on a memory boot so the
   * entry point keeps one in-memory store shared by HTTP and the Nostr worker.
   * The About me photo is neither slot.
   */
  bannerStore: BannerStore | undefined;
  /**
   * Postgres-backed issued Spark invoices, or `undefined` on a memory boot so
   * the entry point keeps one in-memory store shared by HTTP and the Spark
   * invoice worker.
   */
  sparkInvoiceStore: SparkInvoiceStore | undefined;
  /**
   * Postgres-backed wallet reports, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default.
   */
  walletStore: WalletStore | undefined;
  /** Durable server-verified Spark transfer store, or undefined on memory boots. */
  walletTransferStore:
    | (WalletTransferStore & ObservedCounterpartyStore & ObservedPaymentStore & TillReceiptStore)
    | undefined;
  /** Durable atomic welcome-invoice entitlement reservations, or undefined on memory boots. */
  welcomeInvoiceReservationStore: WelcomeInvoiceReservationStore | undefined;
  /** Read-only Spark viewer, ephemeral on memory boots. */
  sparkViewer: SparkViewer | undefined;
  /**
   * Reader for previous wallets, and for current wallets while retired
   * viewers exist: chooses per wallet the retired viewer KEK rotation kept or
   * the current viewer, whichever returns data (`previousWalletSparkViewer`;
   * current wallets try the current viewer first). The same object as
   * `sparkViewer` on memory boots and when no viewer was retired.
   */
  previousWalletSparkViewer: SparkViewer | PreviousWalletReader | undefined;
  /**
   * Retired Nostr keys (`nostr_retired_key`) for NIP-09 deletions of notes
   * signed before a KEK rotation, or `undefined` on memory boots.
   */
  nostrRetiredKeyStore: NostrRetiredKeyStore | undefined;
  /** Public identity key wallets grant to the deployment viewer. */
  walletViewerPublicKey: string | null;
  /**
   * Postgres-backed wallet-usage reads, or `undefined` when no SQL client was
   * opened so `createApp` keeps the empty in-memory default. Read-only: the
   * store does not migrate.
   */
  usageStore: WalletUsageStore | undefined;
  /**
   * Postgres-backed member interaction-log events, or `undefined` when no
   * SQL client was opened so `createApp` keeps the empty in-memory default.
   */
  memberEventStore: MemberEventStore | undefined;
  /**
   * Postgres-backed login switch and allowlist (`app_setting`,
   * `login_allowlist`), or `undefined` when no SQL client was opened so
   * `createApp` keeps the empty in-memory default.
   */
  loginGateStore: LoginGateStore | undefined;
  /**
   * Postgres-backed challenges and tokens of the operator SSH key login
   * (`operator_challenge`, `operator_token`), or `undefined` when no SQL
   * client was opened so `createApp` keeps the in-memory default.
   */
  operatorLoginStore: OperatorLoginStore | undefined;
}

/** Optional boot wiring so tests never hit the network. */
export interface BootFxOptions {
  /** Injected fetch (default: `globalThis.fetch`). */
  fetchImpl?: FetchFn;
  /** Candles URL (default: `resolveCandlesUrl(process.env)`). */
  candlesUrl?: string;
  /** Frankfurter ECB rates URL (default: `resolveFrankfurterUrl(process.env)`). */
  frankfurterUrl?: string;
  /** Clock for boot range-fill (default: `Date.now`). */
  now?: () => number;
  /** Nostr querier for the external-zapper backfill. */
  nostrQuerier?: NostrQuerier;
  /** Relay URLs for the external-zapper backfill. */
  zapRelayUrls?: readonly string[];
  /** Per-relay timeout for the external-zapper backfill. */
  nostrRelayTimeoutMs?: number;
  /**
   * LNURL server config whose host `linkDailyRosterAccounts` matches, or
   * `null` to match the legacy `lightning_address` only
   * (default: `resolveLnurlServerConfig(process.env)`).
   */
  lnurlServer?: LnurlServerConfig | null;
  /**
   * Client for `api_log` and `diagnostic_event`.
   * Production passes a small pool with statement and lock timeouts.
   * Omitted in tests, which then use the primary client. Migrations always
   * use the primary client.
   */
  logSql?: SqlClient;
}

/**
 * Open auth, optional gift, forum, contact, conversation, notification,
 * push, trust, and funding persistence, and the BTC-USD and USD-fiat rate
 * books from `DATABASE_URL`.
 *
 * Blank or unset URL yields in-memory auth, `giftStore: undefined`,
 * `giftRecorder: undefined`, `messageStore: undefined`,
 * `translationStore: undefined`,
 * `conversationTranslationStore: undefined`,
 * `contactStore: undefined`, `memberHabitStore: undefined`,
 * a fresh {@link InMemoryPosStore} as `posStore`,
 * `apiLogStore: undefined`,
 * `diagnosticStore: undefined`,
 * `conversationStore: undefined`,
 * `notificationStore: undefined`, `pushStore: undefined`,
 * `trustStore: undefined`, `fundingStore: undefined`, a fresh
 * {@link InMemoryDailyRosterStore} as `rosterStore`, a fresh
 * {@link InMemoryFondPayoutStore} as `fondPayoutStore`, `bannerStore: undefined`,
 * `sparkInvoiceStore: undefined`,
 * `walletStore: undefined`,
 * `usageStore: undefined`,
 * `memberEventStore: undefined`,
 * `loginGateStore: undefined`, `operatorLoginStore: undefined`,
 * `listDbChange: undefined`,
 * `debugDbStore: undefined`, `shopIdentityStore: undefined`, `nostrKek: undefined`,
 * `recoveryShareKek: undefined`,
 * an empty {@link InMemoryBtcUsdStore}, an empty {@link InMemoryFiatStore}, and an
 * empty {@link InMemoryFxSpotStore}.
 * A set URL asks `createClient` for one `SqlClient`, migrates auth (via
 * `openAuthStore`) then the FX tables (`btc_usd_daily`, `usd_fiat_daily`, then
 * `btc_fiat_spot`, served by {@link PostgresFxSpotStore}),
 * `message`, `shop_identity` (via `migrateShopIdentitySchema`), `contact`,
 * `member_habit` (via `migrateMemberHabitSchema`),
 * `pos_charge` and `pos_charge_invoice` (via `migratePosSchema`), `conversation`, `push`, `notification`, `trust_edge`,
 * `funding_grant`, `daily_roster`, `fond_payout` / `fond_deposit_address`, `api_log`, `account_image`, `diagnostic_event`, `spark_invoice` / `member_spark_invoice`, wallet (`wallet_balance_snapshot` / `wallet_payment`), `member_event`, `app_setting` / `login_allowlist`, and `db_change` schemas (notification after push, trust
 * after notification, funding after trust, `api_log` then `account_image` via
 * `migrateBannerSchema`, then `diagnostic_event`, `spark_invoice` / `member_spark_invoice`, wallet, `member_event`, `app_setting`, and `login_allowlist` between `account_image` and `db_change` so `trg_db_change` attaches), builds a {@link QueryGiftStore},
 * {@link SqlGiftRecorder}, {@link PostgresMessageStore},
 * {@link PostgresShopIdentityStore},
 * {@link PostgresTranslationStore},
 * {@link PostgresContactStore}, {@link PostgresMemberHabitStore},
 * {@link PostgresPosStore}, {@link PostgresConversationStore},
 * {@link PostgresNotificationStore}, {@link PostgresPushStore},
 * {@link PostgresTrustStore}, {@link PostgresFundingStore},
 * {@link PostgresDailyRosterStore}, {@link PostgresFondPayoutStore},
 * {@link PostgresBannerStore},
 * {@link PostgresSparkInvoiceStore}, {@link PostgresWalletStore},
 * {@link PostgresWalletUsageStore} (read-only; no migration),
 * {@link PostgresMemberEventStore}, and {@link PostgresLoginGateStore}, parses
 * `NOSTR_NSEC_KEK` into `nostrKek` and `RECOVERY_SHARE_KEK` into
 * `recoveryShareKek` right after the auth migration, constructs {@link PostgresBtcUsdStore} and
 * {@link PostgresFiatStore}, and best-effort fills rates for the outbound gift
 * day range (BTC-USD failures log `gifts.fx.boot_fill.failed`; fiat failures
 * log `gifts.fx.fiat_boot_fill.failed`; neither throws). Once the Postgres
 * message store exists, it backfills zap-payment claims and best-effort
 * backfills external zappers after the `db_change` triggers are attached and
 * before the remaining Postgres stores are constructed. External-zapper
 * backfill failures log `nostr.zapper.backfill.failed` and do not abort boot.
 * Memory boots omit
 * `notificationStore`, `trustStore`, and `fundingStore`, leave `nostrKek` and
 * `recoveryShareKek` undefined, and do not run the `db_change` migrate. SQL boots return
 * {@link PostgresShopIdentityStore}, {@link PostgresNotificationStore}, {@link PostgresTrustStore},
 * {@link PostgresFundingStore}, {@link PostgresBannerStore},
 * {@link PostgresApiLogStore}, {@link PostgresDiagnosticStore},
 * {@link PostgresDebugDbStore}, {@link PostgresWalletStore},
 * {@link PostgresMemberEventStore}, {@link PostgresLoginGateStore}, and
 * {@link PostgresOperatorLoginStore}.
 * `migrateTrustSchema` then `migrateFundingSchema` then
 * `migrateDailyRosterSchema` then `migrateFondPayoutSchema` run after
 * auth/`account` exists and before `migrateApiLogSchema` /
 * `migrateDbChangeSchema` so `trg_db_change` attaches to `trust_edge`,
 * `funding_grant`, `daily_roster`, `daily_roster_entry`, `fond_payout`, and `fond_deposit_address`. `migrateShopIdentitySchema` runs right after
 * `migrateMessageSchema` and before `migrateDbChangeSchema`, so
 * `trg_db_change` attaches to `shop_identity`.
 * The auth schema also owns `welcome_invoice_reservation`, which every account
 * merge references.
 * The KEKs carry the ids `NOSTR_NSEC_KEK_ID` and `RECOVERY_SHARE_KEK_ID`
 * (default 1, {@link parseKekId}, bound with {@link bindKekId});
 * `RECOVERY_SHARE_KEK_PREVIOUS` is optional ({@link parsePreviousRecoveryShareKek}),
 * and so is `NOSTR_NSEC_KEK_PREVIOUS` ({@link parsePreviousNostrKek}) until
 * a Nostr key is stored under another id, when rotation requires it.
 * `migrateNostrRetiredKeySchema` runs right after `migrateShopIdentitySchema`
 * (`nostr_retired_key` and its cleanup triggers on `account` and
 * `shop_identity`), and `migrateSparkViewerSchema` also creates
 * `spark_viewer_retired_key`, both before `migrateDbChangeSchema`.
 * Right after `migrateDbChangeSchema` and the release of the db_change boot
 * lock ({@link holdDbChangeBootLock}), and before `ensureSparkViewer`,
 * {@link rotateKeks} renews everything stored under another KEK id (keeping
 * the old Nostr keys and the old viewer as retired keys) and the boot logs
 * `kek.rotation.done` with its counts only. SQL boots return
 * {@link PostgresNostrRetiredKeyStore} as `nostrRetiredKeyStore` and the
 * viewer's `previousWalletViewer` as `previousWalletSparkViewer`; memory
 * boots return `undefined` and the ephemeral viewer. The worker of the new
 * process starts with empty publish caches and announces every key, the
 * rotated ones included; once the shop store exists,
 * {@link forgetNostrAnnouncements} still drops the rotated ids, which is a
 * no-op at boot and only guards a later call in the same process.
 * After `migrateDbChangeSchema`,
 * `linkDailyRosterAccounts` links roster rows without an account (host of
 * `PUBLIC_BASE_URL` when the LNURL server resolves, else null) and logs
 * `daily_roster.accounts_linked` with `linked` and `unlinked`.
 * Once the Postgres conversation, push, and notification stores exist,
 * `removeUnadmittedDamusThreads` (only after a complete external-zapper
 * backfill: no throw and below its ceiling; otherwise it logs
 * `conversations.damus_cleanup.deferred` and a later boot runs it) removes,
 * once per database, the
 * `member_damus` threads that hold no message sent by the member and whose
 * counterpart is not an entitled external zapper, writes the dismiss pushes in
 * the same transaction (stores built on the transaction client), and logs
 * `conversations.damus_cleanup`; a memory boot holds no stored thread and
 * does not run it.
 * `migrateApiLogSchema` runs after `openAuthStore` (account exists).
 * `migrateBannerSchema` runs next, then `migrateDiagnosticSchema`, then
 * `migrateSparkInvoiceSchema`, then `migrateSparkTransferClaimSchema`
 * (`spark_transfer_claim` / `spark_transfer_refusal`), then `migrateWalletSchema`,
 * `migrateSparkViewerSchema`, `migrateMemberEventSchema`, then
 * `migrateLoginGateSchema`, then `migrateOperatorLoginSchema`, then
 * `migrateDbChangeSchema`, so
 * `diagnostic_event`, `spark_invoice` / `member_spark_invoice`, wallet tables,
 * `member_event`,
 * `app_setting`, `login_allowlist`, `operator_challenge`, and `operator_token` are migrated between `account_image`
 * and `db_change` and `trg_db_change` attaches to `api_log`,
 * `account_image`, `diagnostic_event`, `spark_invoice` / `member_spark_invoice`,
 * `wallet_balance_snapshot`, `wallet_payment`, `wallet_transfer`,
 * `wallet_token_transaction`, `wallet_transfer_sync`,
 * `spark_viewer_key`, `welcome_invoice_reservation`, `member_event`,
 * `app_setting`, `login_allowlist`, `operator_challenge`, and `operator_token`.
 *
 * @param databaseUrl - `postgres://` URL, or `undefined` / blank for memory.
 * @param createClient - SQL factory; required when `databaseUrl` is set.
 * @param fx - Optional network, URL, timeout, and clock overrides for tests.
 * @param transactions - Optional transaction port; the SQL funding store uses
 *   it for the locked admission count (`admitWithinPlaces`), the SQL
 *   point-of-sale store for the payment hash claim of `recordInvoice`, and the
 *   SQL auth store for the social recovery steps.
 * @returns Stores to inject into `createApp`.
 * @throws If `databaseUrl` is set and `createClient` is omitted, if the SQL
 *   path has a missing or malformed `NOSTR_NSEC_KEK` or `RECOVERY_SHARE_KEK`, or
 *   a `RECOVERY_SHARE_KEK` equal to `NOSTR_NSEC_KEK`, a KEK id that is not a
 *   positive integer, a malformed `RECOVERY_SHARE_KEK_PREVIOUS` or one equal
 *   to a current key, a malformed `NOSTR_NSEC_KEK_PREVIOUS` or one equal to
 *   another KEK, if KEK rotation fails (for example a previous recovery key
 *   that does not open a share, or Nostr keys under another id without a
 *   `NOSTR_NSEC_KEK_PREVIOUS` that opens them), or if a migration or
 *   zap-payment backfill store operation fails.
 */
export async function openBootStores(
  databaseUrl: string | undefined,
  createClient?: (url: string) => SqlClient,
  fx?: BootFxOptions,
  transactions?: MergeDb,
): Promise<BootStores> {
  let sqlClient: SqlClient | undefined;
  const authStore = await openAuthStore(
    databaseUrl,
    createClient === undefined
      ? undefined
      : (url) => {
          sqlClient = createClient(url);
          return sqlClient;
        },
    transactions,
  );
  if (sqlClient === undefined) {
    let memoryViewer: Awaited<ReturnType<typeof ensureSparkViewer>> | undefined;
    try {
      memoryViewer = await ensureSparkViewer(undefined, undefined);
    } catch {
      logEvent('spark_viewer.unavailable');
    }
    return {
      authStore,
      giftStore: undefined,
      giftRecorder: undefined,
      btcUsdRates: new InMemoryBtcUsdStore(),
      fiatRates: new InMemoryFiatStore(),
      fxSpotStore: new InMemoryFxSpotStore(),
      messageStore: undefined,
      shopIdentityStore: undefined,
      translationStore: undefined,
      conversationTranslationStore: undefined,
      nostrKek: undefined,
      recoveryShareKek: undefined,
      contactStore: undefined,
      memberHabitStore: undefined,
      posStore: new InMemoryPosStore(),
      apiLogStore: undefined,
      diagnosticStore: undefined,
      conversationStore: undefined,
      notificationStore: undefined,
      pushStore: undefined,
      trustStore: undefined,
      fundingStore: undefined,
      rosterStore: new InMemoryDailyRosterStore(),
      fondPayoutStore: new InMemoryFondPayoutStore(),
      listDbChange: undefined,
      debugDbStore: undefined,
      bannerStore: undefined,
      sparkInvoiceStore: undefined,
      walletStore: undefined,
      walletTransferStore: undefined,
      welcomeInvoiceReservationStore: undefined,
      sparkViewer: memoryViewer?.viewer,
      previousWalletSparkViewer: memoryViewer?.previousWalletViewer,
      nostrRetiredKeyStore: undefined,
      walletViewerPublicKey: memoryViewer?.publicKey ?? null,
      usageStore: undefined,
      memberEventStore: undefined,
      loginGateStore: undefined,
      operatorLoginStore: undefined,
    };
  }
  const sql: SqlClient = sqlClient;

  const nostrKek = bindKekId(
    parseNostrKek(process.env['NOSTR_NSEC_KEK']),
    parseKekId('NOSTR_NSEC_KEK_ID', process.env['NOSTR_NSEC_KEK_ID']),
  );
  const recoveryShareKek = bindKekId(
    parseRecoveryShareKek(process.env['RECOVERY_SHARE_KEK'], nostrKek),
    parseKekId('RECOVERY_SHARE_KEK_ID', process.env['RECOVERY_SHARE_KEK_ID']),
  );
  const previousRecoveryShareKek = parsePreviousRecoveryShareKek(
    process.env['RECOVERY_SHARE_KEK_PREVIOUS'],
    { recoveryShareKek, nostrKek },
  );
  const previousNostrKek = parsePreviousNostrKek(process.env['NOSTR_NSEC_KEK_PREVIOUS'], {
    nostrKek,
    recoveryShareKek,
    previousRecoveryShareKek,
  });

  // The db_change history cleanup holds locks this DDL would wait for, and
  // every write would queue behind the waiting DDL. Held in shared mode until
  // the DDL below is done, the key keeps the cleanup (exclusive) out meanwhile
  // and makes this boot wait while a cleanup of another process runs. A boot
  // that throws before the release ends the process (or loses the connection),
  // which ends the lock transaction.
  const releaseBootLock = await holdDbChangeBootLock(sqlClient);
  await migrateBtcUsdSchema(sqlClient);
  await migrateFiatSchema(sqlClient);
  await migrateFxSpotSchema(sqlClient);
  await migrateGiftSchema(sqlClient);
  await migrateMessageSchema(sqlClient);
  await migrateShopIdentitySchema(sqlClient);
  await migrateNostrRetiredKeySchema(sqlClient);
  await migrateContactSchema(sqlClient);
  const habitSql = {
    query: async (text: string, params?: unknown[]) => ({
      rows: await sql.query<Record<string, unknown>>(text, params),
    }),
  };
  await migrateMemberHabitSchema(habitSql);
  await migratePosSchema(sqlClient);
  await migrateShopPaymentSchema(sqlClient);
  await migrateConversationSchema(sqlClient);
  await migratePushSchema(sqlClient);
  await migrateNotificationSchema(sqlClient);
  await migrateTrustSchema(sqlClient);
  await migrateFundingSchema(sqlClient);
  await migrateDailyRosterSchema(sqlClient);
  await migrateFondPayoutSchema(sqlClient);
  await migrateApiLogSchema(sqlClient);
  await migrateBannerSchema(sqlClient);
  await migrateDiagnosticSchema(sqlClient);
  await migrateSparkInvoiceSchema(sqlClient);
  await migrateSparkTransferClaimSchema(sqlClient);
  await migrateWalletSchema(sqlClient);
  await migrateSparkViewerSchema(sqlClient);
  await migrateMemberEventSchema(sqlClient);
  await migrateLoginGateSchema(sqlClient);
  await migrateOperatorLoginSchema(sqlClient);
  const logSql = fx?.logSql ?? sqlClient;
  const diagnosticStore = new PostgresDiagnosticStore(logSql);
  setDiagnosticSink((event, fields) => {
    void diagnosticStore
      .append({
        id: crypto.randomUUID(),
        createdAt: new Date(),
        source: 'server',
        event,
        fields: { ...(fields ?? {}) },
      })
      .catch(() => {
        console.warn(
          JSON.stringify({ ts: new Date().toISOString(), event: 'diagnostic.write.failed' }),
        );
      });
  });
  // The one-time history cleanup runs in the background; the boot goes on.
  // It starts once the boot lock below is released, after the last DDL on
  // db_change or a table the cleanup reads (repairGiftKind's DDL on gift
  // follows and takes no lock the cleanup holds).
  await migrateDbChangeSchema(sqlClient, { compactHistory: true });
  await releaseBootLock();
  // KEK rotation writes rows only (no DDL); a cleanup running meanwhile copies
  // its db_change rows like those of any other writer.
  const rotation = await rotateKeks(sqlClient, {
    nostrKek,
    previousNostrKek,
    recoveryShareKek,
    previousRecoveryShareKek,
  });
  logEvent('kek.rotation.done', {
    accounts: rotation.accounts,
    shops: rotation.shops,
    sparkViewer: rotation.sparkViewer,
    retiredKeys: rotation.retiredKeys,
    recoveryShares: rotation.recoveryShares,
    recoverySharesPending: rotation.recoverySharesPending,
  });
  const sparkViewerKey = await ensureSparkViewer(sqlClient, nostrKek);
  await repairGiftKind(sqlClient);
  const rosterLnurlServer =
    fx?.lnurlServer === undefined ? resolveLnurlServerConfig(process.env) : fx.lnurlServer;
  const rosterLink = await linkDailyRosterAccounts(sqlClient, rosterLnurlServer?.host ?? null);
  logEvent('daily_roster.accounts_linked', {
    linked: rosterLink.linked,
    unlinked: rosterLink.unlinked,
  });
  const pairedPayments = await repairWalletPaymentPairs(sqlClient, new Date());
  logEvent('wallet_payment.pairs_repaired', { repaired: pairedPayments });

  const fetchImpl = fx?.fetchImpl ?? globalThis.fetch;
  const candlesUrl = fx?.candlesUrl ?? resolveCandlesUrl(process.env);
  const frankfurterUrl = fx?.frankfurterUrl ?? resolveFrankfurterUrl(process.env);
  const now = fx?.now ?? Date.now;
  const btcUsdRates = new PostgresBtcUsdStore({ sql: sqlClient, fetchImpl, candlesUrl });
  const fiatRates = new PostgresFiatStore({ sql: sqlClient, fetchImpl, ratesUrl: frankfurterUrl });

  try {
    await fillRatesForGiftRange(sqlClient, btcUsdRates, now());
  } catch {
    logEvent('gifts.fx.boot_fill.failed');
  }

  try {
    await fillFiatRatesForGiftRange(sqlClient, fiatRates, now());
  } catch {
    logEvent('gifts.fx.fiat_boot_fill.failed');
  }

  const giftSql = sqlClient;
  const giftStore = new QueryGiftStore(
    async () => {
      const rows = await giftSql.query<{
        paid_at: Date | string;
        amount_sats: number | string | bigint;
        recipient_wos_user: string;
        kind: string;
        description: string;
        fiat_usd: string | number | null;
        fiat_chf: string | number | null;
        fiat_eur: string | number | null;
        fiat_php: string | number | null;
      }>(
        `SELECT paid_at, amount_sats, recipient_wos_user, kind, description,
                fiat_usd::text AS fiat_usd, fiat_chf::text AS fiat_chf,
                fiat_eur::text AS fiat_eur, fiat_php::text AS fiat_php
             FROM gift
             WHERE direction = 'outbound'
             ORDER BY paid_at ASC`,
      );
      return rows.map((row) => mapGiftQueryRow(row));
    },
    async () => {
      const rows = await giftSql.query<{
        id: number | string;
        paid_at: Date | string;
        direction: string;
        currency: string;
        amount_sats: number | string | bigint;
        fee_sats: number | string | bigint;
        recipient_wos_user: string;
        kind: string;
        lightning_invoice: string;
        wos_transaction_id: string | null;
        description: string;
        point_of_sale: boolean;
        wos_status: string | null;
        source_wallet: string;
        imported_at: Date | string;
        fiat_usd: string | number | null;
        fiat_chf: string | number | null;
        fiat_eur: string | number | null;
        fiat_php: string | number | null;
      }>(
        `SELECT id, paid_at, direction, currency, amount_sats, fee_sats, recipient_wos_user, kind,
                lightning_invoice, wos_transaction_id, description, point_of_sale, wos_status,
                source_wallet, imported_at, fiat_usd::text AS fiat_usd,
                fiat_chf::text AS fiat_chf, fiat_eur::text AS fiat_eur,
                fiat_php::text AS fiat_php
         FROM gift
         ORDER BY paid_at DESC, id DESC`,
      );
      const iso = (value: Date | string): string =>
        value instanceof Date ? value.toISOString() : new Date(value).toISOString();
      return rows.map((row): GiftDebugRow => ({
        id: Number(row.id),
        paidAt: iso(row.paid_at),
        direction: row.direction,
        currency: row.currency,
        amountSats: Number(row.amount_sats),
        amountUsd: row.fiat_usd === null ? null : String(row.fiat_usd),
        amountChf: row.fiat_chf === null ? null : String(row.fiat_chf),
        amountEur: row.fiat_eur === null ? null : String(row.fiat_eur),
        amountPhp: row.fiat_php === null ? null : String(row.fiat_php),
        feeSats: Number(row.fee_sats),
        recipientWosUser: row.recipient_wos_user,
        kind: mapGiftQueryRow({
          paid_at: row.paid_at,
          amount_sats: row.amount_sats,
          recipient_wos_user: row.recipient_wos_user,
          kind: row.kind,
          fiat_usd: null,
          fiat_chf: null,
          fiat_eur: null,
          fiat_php: null,
        }).kind as 'daily' | 'welcome' | 'moderator',
        lightningInvoice: row.lightning_invoice,
        wosTransactionId: row.wos_transaction_id,
        description: row.description,
        pointOfSale: row.point_of_sale === true,
        wosStatus: row.wos_status,
        sourceWallet: row.source_wallet,
        importedAt: iso(row.imported_at),
      }));
    },
    async () => {
      const rows = await giftSql.query<{ id: string }>(
        `SELECT DISTINCT a.id::text AS id
         FROM account a
         JOIN gift g
           ON g.direction = 'outbound'
          AND g.kind = 'welcome'
          AND lower(btrim(g.recipient_wos_user)) = lower(split_part(btrim(a.lightning_address), '@', 1))
         WHERE a.lightning_address IS NOT NULL
           AND split_part(btrim(a.lightning_address), '@', 1) <> ''`,
      );
      return rows.map((row) => row.id);
    },
    async (lightningInvoice) => {
      const rows = await giftSql.query<{ present: number }>(
        `SELECT 1 AS present FROM gift
         WHERE direction = 'outbound' AND lightning_invoice = $1
         LIMIT 1`,
        [lightningInvoice],
      );
      return rows.length > 0;
    },
  );
  const giftRecorder = new SqlGiftRecorder(giftSql);
  const messageStore = new PostgresMessageStore(sqlClient, { fetchImpl, fiatRates, now });
  const shopIdentityStore = new PostgresShopIdentityStore(sqlClient, messageStore);
  // The worker these stores feed starts with empty caches and announces every key (kind 0,
  // kind 10002); dropping the rotated ids is a no-op here and guards a later in-process call.
  forgetNostrAnnouncements(authStore, shopIdentityStore, rotation);
  const translationStore = new PostgresTranslationStore(sqlClient);
  const conversationTranslationStore = new PostgresTranslationStore(
    sqlClient,
    'conversation_message_translation',
  );
  await backfillZapPayments(messageStore);
  let zappersComplete = false;
  try {
    await backfillExternalZappers(messageStore, {
      auth: authStore,
      querier: fx?.nostrQuerier ?? new WebsocketNostrQuerier(),
      urls: fx?.zapRelayUrls ?? resolveZapRelays(process.env),
      timeoutMs: fx?.nostrRelayTimeoutMs ?? 5_000,
      now,
      onComplete: (summary) => {
        zappersComplete = !summary.reachedCeiling;
      },
    });
  } catch {
    logEvent('nostr.zapper.backfill.failed');
  }
  const contactStore = new PostgresContactStore(sqlClient);
  /* Invoice reads the auth store. This port does not keep a second address. */
  const memberHabitStore = new PostgresMemberHabitStore(habitSql, {
    async get() {
      return null;
    },
    async set() {
      return undefined;
    },
  });
  const posStore = new PostgresPosStore(sqlClient, transactions);
  const apiLogStore = new PostgresApiLogStore(logSql);
  const conversationStore = new PostgresConversationStore(sqlClient, { fetchImpl, fiatRates, now });
  const pushStore = new PostgresPushStore(sqlClient);
  const notificationStore = new PostgresNotificationStore(sqlClient);
  // The cleanup keeps zapper threads, so it waits for a complete zapper
  // backfill; a failed or capped scan defers it to a later boot.
  if (!zappersComplete) {
    logEvent('conversations.damus_cleanup.deferred');
  } else {
    await removeUnadmittedDamusThreads({
      conversations: conversationStore,
      pushStore,
      notifications: notificationStore,
      zappers: messageStore,
      auth: authStore,
      nowMs: now(),
      storesFor: (tx) => ({
        conversations: new PostgresConversationStore(tx, { fetchImpl, fiatRates, now }),
        pushStore: new PostgresPushStore(tx),
        notifications: new PostgresNotificationStore(tx),
      }),
    });
  }
  const trustStore = new PostgresTrustStore(sqlClient);
  const fundingStore = new PostgresFundingStore(sqlClient, transactions);
  const rosterStore = new PostgresDailyRosterStore(sqlClient, rosterLnurlServer?.host ?? null);
  const fondPayoutStore = new PostgresFondPayoutStore(sqlClient);
  return {
    authStore,
    giftStore,
    giftRecorder,
    btcUsdRates,
    fiatRates,
    fxSpotStore: new PostgresFxSpotStore(sqlClient),
    messageStore,
    shopIdentityStore,
    translationStore,
    conversationTranslationStore,
    nostrKek,
    recoveryShareKek,
    contactStore,
    memberHabitStore,
    posStore,
    apiLogStore,
    diagnosticStore,
    conversationStore,
    notificationStore,
    pushStore,
    trustStore,
    fundingStore,
    rosterStore,
    fondPayoutStore,
    listDbChange: (limit) => listDbChanges(sql, limit),
    debugDbStore: new PostgresDebugDbStore(sqlClient),
    bannerStore: new PostgresBannerStore(sqlClient),
    sparkInvoiceStore: new PostgresSparkInvoiceStore(sqlClient),
    walletStore: new PostgresWalletStore(sqlClient),
    walletTransferStore: new PostgresWalletTransferStore(sqlClient),
    welcomeInvoiceReservationStore: new PostgresWelcomeInvoiceReservationStore(sqlClient),
    sparkViewer: sparkViewerKey.viewer,
    previousWalletSparkViewer: sparkViewerKey.previousWalletViewer,
    nostrRetiredKeyStore: new PostgresNostrRetiredKeyStore(sqlClient),
    walletViewerPublicKey: sparkViewerKey.publicKey,
    usageStore: new PostgresWalletUsageStore(sqlClient),
    memberEventStore: new PostgresMemberEventStore(sqlClient),
    loginGateStore: new PostgresLoginGateStore(sqlClient),
    operatorLoginStore: new PostgresOperatorLoginStore(sqlClient),
  };
}
