import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { healthRoute, walletFeatures } from '@/routes/health';
import { infoRoute } from '@/routes/info';
import { brandRoutes, readPublicBrandFile } from '@/routes/brand';
import type { BrandReader } from '@/routes/brand';
import { authRoutes } from '@/routes/auth';
import { SimpleWebAuthnPasskeyCeremony } from '@/lib/auth/webauthn';
import type { PasskeyCeremony } from '@/lib/auth/webauthn';
import { meRoutes } from '@/routes/me';
import { bannerRoutes } from '@/routes/banner';
import { pictureRoutes } from '@/routes/pictures';
import { InMemoryBannerStore, type BannerStore } from '@/lib/banner-store';
import { membersRoutes } from '@/routes/members';
import { accountsByUsernameRoutes } from '@/routes/accounts';
import { mentionsRoutes } from '@/routes/mentions';
import { linksRoutes } from '@/routes/links';
import { viewRoutes } from '@/routes/view';
import { lightningAddressRoutes } from '@/routes/lightning-address';
import { debugRoutes } from '@/routes/debug';
import { giftsStatsRoutes } from '@/routes/stats';
import { walletStatsRoutes } from '@/routes/wallets';
import { giftsRoutes } from '@/routes/gifts';
import { fondRoutes } from '@/routes/fond';
import { messagesRoutes } from '@/routes/messages';
import { resolveActivityPing } from '@/lib/ocp-activity';
import { translateRoutes } from '@/routes/translate';
import { InMemoryTranslationStore, type TranslationStore } from '@/lib/translation-store';
import { wellKnownRoutes } from '@/routes/well-known';
import { lnurlRoutes } from '@/routes/lnurl';
import { payRoutes } from '@/routes/pay';
import { contactRoutes } from '@/routes/contact';
import { memberHabitRoutes } from '@/routes/member-habits';
import { posRoutes } from '@/routes/pos';
import { debugShopProofsRoutes } from '@/routes/debug-shop-proofs';
import { OrchestraClient } from '@/lib/orchestra';
import { ShopPayments } from '@/lib/shop-payment';
import { InMemoryShopPaymentStore } from '@/lib/shop-payment-store';
import { ShopPaymentsV2, shopNotFound } from '@/lib/shop-payment-v2';
import { NO_SHOP_SPARK } from '@/lib/shop-spark';
import { claimedSparkDebts } from '@/lib/shop-spark-debts';
import { grantContinuationRoutes } from '@/routes/grant-continuation';
import { shopActivityRoutes } from '@/routes/shop-activity';
import { conversationRoutes } from '@/routes/conversations';
import { notificationRoutes } from '@/routes/notifications';
import { debugApiLogRoutes } from '@/routes/debug-api-log';
import { debugDiagnosticsRoutes } from '@/routes/debug-diagnostics';
import { diagnosticsRoutes } from '@/routes/diagnostics';
import { debugDbRoutes } from '@/routes/debug-db';
import { debugWalletRoutes } from '@/routes/debug-wallet';
import { resolveTrustedProxies } from '@/lib/client-address';
import type { DebugDbStore } from '@/lib/debug-db';
import { debugAuthRoutes } from '@/routes/debug-auth';
import { OperatorLogin } from '@/lib/operator-login';
import { InMemoryOperatorLoginStore, type OperatorLoginStore } from '@/lib/operator-login-store';
import { loadOperatorSigners, type OperatorSigners } from '@/lib/operator-signers';
import type { MergeDb } from '@/lib/account-merge';
import { debugContactsRoutes } from '@/routes/debug-contacts';
import { debugMessagesRoutes } from '@/routes/debug-messages';
import { debugExternalRoutes } from '@/routes/debug-external';
import { debugPaymentsRoutes } from '@/routes/debug-payments';
import type { WelcomeSweepSwitch } from '@/lib/welcome-media';
import { pushRoutes } from '@/routes/push';
import { walletReportRoutes } from '@/routes/wallet-report';
import { walletHeartRoutes } from '@/routes/wallet-hearts';
import { walletCounterpartyRoutes } from '@/routes/wallet-counterparties';
import { memberEventRoutes } from '@/routes/member-events';
import { myLoansRoutes } from '@/routes/repayment';
import { debugPushRoutes } from '@/routes/debug-push';
import { debugPushBroadcastRoutes } from '@/routes/debug-push-broadcast';
import { debugPasskeyRenewRoutes } from '@/routes/debug-passkey-renew';
import { debugShopKeyRoutes } from '@/routes/debug-shop-keys';
import { debugShopNoteRoutes } from '@/routes/debug-shop-notes';
import { debugTrustRoutes } from '@/routes/debug-trust';
import { debugCatalogRoutes } from '@/routes/debug-catalog';
import { debugLoginsRoutes } from '@/routes/debug-logins';
import { resolveRecoveryShareRequiredFrom } from '@/lib/funding';
import { LoginGate, resolveLoginsOpenDefault, resolveRequiredAppBuild } from '@/lib/login-gate';
import { InMemoryLoginGateStore, type LoginGateStore } from '@/lib/login-gate-store';
import { trustChainRoutes } from '@/routes/trust-chain';
import { trustRoutes } from '@/routes/trust';
import { fundingRoutes } from '@/routes/funding';
import { InMemoryAuthStore } from '@/lib/auth/store';
import type { AuthStore } from '@/lib/auth/store';
import { InMemoryBtcUsdStore, type BtcUsdRateBook } from '@/lib/btc-usd-store';
import { InMemoryFiatStore, type FiatRateBook } from '@/lib/usd-fiat-store';
import { InMemoryFxSpotStore, type FxSpotStore } from '@/lib/fx-spot-store';
import { fxRoutes } from '@/routes/fx';
import { InMemoryGiftStore } from '@/lib/gift-store';
import type { GiftStore } from '@/lib/gift-store';
import { InMemoryApiLogStore, type ApiLogStore } from '@/lib/api-log';
import { InMemoryDiagnosticStore, type DiagnosticStore } from '@/lib/diagnostic-log';
import { walletAccountKind } from '@/lib/wallet-category';
import { InMemoryWalletStore, type WalletStore } from '@/lib/wallet-store';
import {
  InMemoryWalletTransferStore,
  type ObservedCounterpartyStore,
  type ObservedPaymentStore,
  type TillReceiptStore,
  type WalletTransferStore,
} from '@/lib/wallet-transfer-store';
import { InMemoryWalletUsageStore, type WalletUsageStore } from '@/lib/wallet-usage-store';
import { InMemoryMemberEventStore, type MemberEventStore } from '@/lib/member-event-store';
import { InMemoryContactStore } from '@/lib/contact-store';
import type { ContactStore } from '@/lib/contact-store';
import { InMemoryMemberHabitStore, type MemberHabitStore } from '@/lib/member-habit-store';
import { InMemoryPosStore, type PosStore } from '@/lib/pos-store';
import { inboxUnreadCountFor } from '@/lib/conversation-push';
import { resolvePaymentWebhookSecret } from '@/lib/payment-received';
import { accountHasLiveSubscription } from '@/lib/push-worker';
import { InMemoryConversationStore } from '@/lib/conversation-store';
import type { ConversationStore } from '@/lib/conversation-store';
import { aboutMeFromNote } from '@/lib/about-me';
import { InMemoryMessageStore } from '@/lib/message-store';
import type { MessageStore } from '@/lib/message-store';
import { InMemoryNotificationStore } from '@/lib/notification-store';
import type { NotificationStore } from '@/lib/notification-store';

import { resolveVapidConfig } from '@/lib/push-config';
import { InMemoryPushStore, type PushStore } from '@/lib/push-store';
import { InMemoryTrustStore, type TrustStore } from '@/lib/trust-store';
import { InMemoryFundingStore, type FundingStore } from '@/lib/funding-store';
import {
  InvoiceRateLimiter,
  PostRateLimiter,
  REPLY_POST_CAPS,
  resolveTestInvoiceRateCaps,
  type InvoiceRateCaps,
} from '@/lib/nostr/rate-limit';
import {
  resolveAllowedOrigins,
  resolveFondUsername,
  resolveFreePaymentsConfig,
  resolveLnurlServerConfig,
  resolvePayoutSigner,
  resolveShopPaymentConfig,
  type PayoutSigner,
} from '@/lib/config';
import { InMemorySparkInvoiceStore, type SparkInvoiceStore } from '@/lib/spark-invoice-store';
import { InMemoryInvoiceStore } from '@/lib/invoice-store';
import {
  InMemoryWelcomeInvoiceReservationStore,
  type WelcomeInvoiceReservationStore,
} from '@/lib/welcome-reservation';
import type { InvoiceStore } from '@/lib/invoice-store';
import { InMemoryLnAddressCache } from '@/lib/ln-address-cache';
import type { LnAddressCache } from '@/lib/ln-address-cache';
import { requestLog, setAddressRefKey, setDiagnosticSink } from '@/lib/log';
import { sundayRest } from '@/lib/sunday-rest';
import type { FetchFn } from '@/lib/lnurlp';
import type { NostrPublisher } from '@/lib/nostr/publish';
import type { NostrRetiredKeyStore } from '@/lib/nostr/retired-key';
import type { NostrQuerier } from '@/lib/nostr/query';
import { InMemoryDailyRosterStore, type DailyRosterStore } from '@/lib/daily-roster-store';
import { FondPaymentFeed, publishWalletReport } from '@/lib/fond-payment-feed';
import { InMemoryFondPayoutStore, type FondPayoutStore } from '@/lib/fond-payout-store';
import { resolveSpendPing, type SpendPing } from '@/lib/spend-ping';
import { lnurlServerRoutes } from '@/routes/lnurl-server';
import { webhookRoutes } from '@/routes/webhooks';
import { InMemoryShopIdentityStore, type ShopIdentityStore } from '@/lib/shop-identity';
import { shopRoutes } from '@/routes/shops';

/**
 * Optional collaborators for {@link createApp}. All default to production
 * implementations; tests inject a store or a fixed clock to drive the auth
 * flow deterministically.
 */
export interface AppDeps {
  /** Shared auth persistence port (default: a fresh in-memory store). */
  authStore?: AuthStore;
  /** Clock returning epoch milliseconds (default: `Date.now`). */
  now?: () => number;
  /** Browser origins allowed by CORS (default: from `CORS_ALLOWED_ORIGINS` / app surfaces). */
  allowedOrigins?: string[];
  /** Injected `fetch` for LNURL-pay (default: `globalThis.fetch`). */
  fetchImpl?: FetchFn;
  /**
   * Successful LUD-16 metadata cache (default: a fresh
   * {@link InMemoryLnAddressCache} with a 5-minute TTL).
   */
  lnAddressCache?: LnAddressCache;
  /**
   * Reads brand mark bytes for `/favicon.ico`, `/favicon.svg`, and
   * `/apple-touch-icon.png` (default: {@link readPublicBrandFile}).
   */
  readBrand?: BrandReader;
  /**
   * Allowed-signers lines of the operator SSH key login (default:
   * {@link loadOperatorSigners} on `env`, read once here). `null` turns the
   * key login off: `GET /debug/auth/challenge` and `POST /debug/auth` answer
   * 503, and so does every operator-gated route.
   */
  operatorSigners?: OperatorSigners | null;
  /**
   * Challenges and tokens of the operator SSH key login (default: a fresh
   * {@link InMemoryOperatorLoginStore}). Boot injects
   * {@link PostgresOperatorLoginStore} when `DATABASE_URL` is set.
   */
  operatorLoginStore?: OperatorLoginStore;
  /**
   * Reserved-connection transaction port for `POST /debug/accounts/merge`.
   * Omitted on a memory boot. A valid merge body
   * then returns 503. An invalid body is still 400.
   */
  mergeDb?: MergeDb;
  /**
   * Whole-database reader for `GET /debug/db`. Omitted on a memory boot;
   * the route then returns 503 after the operator check passes.
   */
  debugDbStore?: DebugDbStore;
  /**
   * HTTP audit log (default: empty {@link InMemoryApiLogStore}). Boot
   * injects {@link PostgresApiLogStore} when `DATABASE_URL` is set.
   */
  apiLogStore?: ApiLogStore;
  /**
   * Diagnostic events (default: empty {@link InMemoryDiagnosticStore}). Boot
   * injects {@link PostgresDiagnosticStore} when `DATABASE_URL` is set.
   */
  diagnosticStore?: DiagnosticStore;
  /**
   * Wallet balance snapshots and reported payments (default: empty
   * {@link InMemoryWalletStore}). Boot injects {@link PostgresWalletStore}
   * when `DATABASE_URL` is set.
   */
  walletStore?: WalletStore;
  /** Server-verified Spark transfers (default: empty in-memory store). */
  walletTransferStore?: WalletTransferStore;
  /**
   * Server-observed transfers that `POST /me/wallet/counterparties` names counterparties from
   * (default: the in-memory transfer store created when `walletTransferStore` is omitted; SQL
   * boot passes the same `PostgresWalletTransferStore` as `walletTransferStore`).
   */
  walletCounterparties?: ObservedCounterpartyStore;
  /**
   * Server-observed payments received without a till charge, listed by `GET /pos` as
   * `received` (default: the in-memory transfer store created when `walletTransferStore` is
   * omitted; SQL boot passes the same `PostgresWalletTransferStore`).
   */
  tillReceipts?: TillReceiptStore;
  /**
   * Ask the wallet transfer worker to read one wallet now. `POST /webhooks/lnurl` calls it
   * with the receiving wallet key of a signed payment notice. Omitted → the notice reads
   * nothing and the wallet is read on the worker's next pass.
   */
  walletReadNow?: (walletPubkey: string) => void;
  /**
   * Compare one wallet with the source now. `GET /fond/payments/events` calls it for the Fond's
   * wallet when a connection opens. Omitted → the stream says that nothing could be compared.
   */
  walletCompareNow?: (walletPubkey: string) => Promise<boolean>;
  /**
   * Completed payments seen at the source and not reported yet, shown by `GET /fond/payments`
   * (default: the in-memory transfer store created when `walletTransferStore` is omitted; SQL
   * boot passes the same `PostgresWalletTransferStore`).
   */
  observedPayments?: ObservedPaymentStore;
  /**
   * Feed of the open `GET /fond/payments/events` connections (default: a fresh one). Boot shares
   * it with the workers that write the Fond's payments.
   */
  fondPaymentFeed?: FondPaymentFeed;
  /** Spark viewer identity key returned in owner JSON, or null when unavailable. */
  walletViewerPublicKey?: string | null;
  /**
   * Public wallet-usage reads (default: empty {@link InMemoryWalletUsageStore}).
   * Boot injects {@link PostgresWalletUsageStore} when `DATABASE_URL` is set.
   * `GET /wallets/usage` is the only reader.
   */
  usageStore?: WalletUsageStore;
  /**
   * Member interaction-log events (default: empty
   * {@link InMemoryMemberEventStore}). Boot injects
   * {@link PostgresMemberEventStore} when `DATABASE_URL` is set.
   */
  memberEventStore?: MemberEventStore;
  /**
   * Outbound gifts for public statistics; the same store tells the welcome
   * check (the `/fond` gift actions, trust, me, messages) that a welcome gift
   * was already paid (default: empty {@link InMemoryGiftStore}).
   */
  giftStore?: GiftStore;
  /**
   * Operator dump of `db_change`. Unset → dump table `db_change` is `[]`.
   */
  listDbChange?: (limit: number) => Promise<unknown[]>;
  /** Raw `WEBAUTHN_RP_ID` (default: `process.env.WEBAUTHN_RP_ID`). */
  webAuthnRpId?: string;
  /** Raw `WEBAUTHN_RP_NAME` (default: `process.env.WEBAUTHN_RP_NAME`). */
  webAuthnRpName?: string;
  /**
   * WebAuthn generate/verify collaborator (default:
   * {@link SimpleWebAuthnPasskeyCeremony}).
   */
  passkeyCeremony?: PasskeyCeremony;
  /**
   * Key that turns `address` into `addressRef` on log lines and derives the
   * public payment ids of `GET /fond/payments` (default:
   * `process.env.SPEND_API_TOKEN`); unset or blank prints the address marker
   * and makes that list answer 503. It authenticates no request.
   */
  spendApiToken?: string;
  /**
   * Payout ping after a new top-level forum post or a `moderator_group`
   * persist (default: `resolveSpendPing` with env, gift store, clock,
   * roster store, payout store, accounts, and LNURL server). Unset or blank
   * `PAYOUT_SIGNER` omits it; `PAYOUT_SIGNER=fond` queues into
   * `fond_payout`. `POST /messages` and `POST /conversations/:id` still 200
   * when omitted.
   */
  spendPing?: SpendPing;
  /**
   * Switch of the 15-minute welcome sweep, shared with the boot timer
   * (default: a fresh switch, off). `GET` and `PUT /debug/welcome-sweep` read
   * and set it.
   */
  welcomeSweep?: WelcomeSweepSwitch;
  /**
   * Daily payout roster (default: a fresh {@link InMemoryDailyRosterStore}).
   * Boot injects the same instance used by {@link resolveSpendPing}.
   */
  rosterStore?: DailyRosterStore;
  /**
   * Durable Fond payout queue (default: a fresh
   * {@link InMemoryFondPayoutStore}). Boot injects the Postgres adapter when
   * `DATABASE_URL` is set and passes it to {@link resolveSpendPing}.
   */
  fondPayoutStore?: FondPayoutStore;
  /**
   * Payout signer (default: `resolvePayoutSigner(env)`). `fond` queues
   * decided instructions for the Fond member; `none` has no payout sink.
   */
  payoutSigner?: PayoutSigner;
  /**
   * The one account allowed on `/fond/*` (default:
   * `resolveFondUsername(env)`).
   */
  fondUsername?: string;
  /**
   * Forum top-level note limiter shared with zap compose ingest (default: a
   * new {@link PostRateLimiter}). Boot injects one instance into both
   * `messagesRoutes` and the Nostr worker.
   */
  postLimiter?: PostRateLimiter;
  /**
   * Forum reply limiter shared with zap compose ingest (default: a new
   * {@link PostRateLimiter} with {@link REPLY_POST_CAPS}). Boot injects one
   * instance into both `messagesRoutes` and the Nostr worker.
   */
  replyLimiter?: PostRateLimiter;
  /**
   * Test-only invoice caps for gift and repayment minting (default:
   * {@link resolveTestInvoiceRateCaps} on the same `env` `createApp`
   * already resolves). `null` or a resolver miss leaves the process-wide
   * default limiters (1/s, 20/h).
   */
  invoiceRateCaps?: InvoiceRateCaps | null;
  /** Gift invoices issued for Fond payouts (default: in-memory). */
  invoiceStore?: InvoiceStore;
  /** Atomic welcome-exception entitlement reservations (default: in-memory). */
  welcomeInvoiceReservationStore?: WelcomeInvoiceReservationStore;
  /**
   * Historical BTC-USD rates for gift stats (default: empty
   * {@link InMemoryBtcUsdStore} — empty boots stay empty 200).
   */
  btcUsdRates?: BtcUsdRateBook;
  /**
   * Historical USD→CHF/EUR/PHP crosses for gift stats and account activity
   * (`/me`, `/members`, `/view`; default: empty {@link InMemoryFiatStore} —
   * missing fiat is JSON `null`, never 503).
   */
  fiatRates?: FiatRateBook;
  /**
   * Last good BTC spot quote for `GET /fx/spot`, ask freezing, and fiat loan
   * share pricing (default: empty {@link InMemoryFxSpotStore} — answers
   * `rates: {}`). Boot keeps it fresh with the spot worker.
   */
  fxSpotStore?: FxSpotStore;
  /**
   * Operator login switch and allowlist (default: empty
   * {@link InMemoryLoginGateStore}, so the switch starts at
   * `LOGINS_OPEN_DEFAULT`). Boot injects `PostgresLoginGateStore` when
   * `DATABASE_URL` is set.
   */
  loginGateStore?: LoginGateStore;
  /**
   * Member forum messages (default: empty {@link InMemoryMessageStore}).
   * Boot injects {@link PostgresMessageStore} when `DATABASE_URL` is set.
   */
  messageStore?: MessageStore;
  /** Shop Nostr identities and durable OpenCryptoPay outboxes. */
  shopIdentityStore?: ShopIdentityStore;
  /** Optional AES-256 KEK for custodial nsec (memory boots may omit). */
  nostrKek?: Uint8Array;
  /**
   * AES-256 KEK for new shop keys (`docs/shop-identity.md` S1). Default
   * `nostrKek`. Memory boots pass a process-ephemeral key so public shops get
   * an npub without Postgres; the keys live and die with the in-memory rows.
   */
  shopKek?: Uint8Array;
  /**
   * Optional AES-256 KEK (`RECOVERY_SHARE_KEK`) that encrypts the 21.gifts
   * recovery share. Memory boots omit it, and `PUT /me/recovery-share` then
   * answers 503.
   */
  recoveryShareKek?: Uint8Array;
  /**
   * Optional Nostr EVENT publisher. When set with `nostrKek`, staff hide
   * publishes NIP-09 kind:5. Memory/unit boots may omit.
   */
  nostrPublisher?: NostrPublisher;
  /**
   * Retired Nostr keys KEK rotation kept (`nostr_retired_key`), used only to
   * sign the NIP-09 deletion of a note signed before the rotation. SQL boots
   * pass `PostgresNostrRetiredKeyStore`; omitted → current key only.
   */
  nostrRetiredKeys?: NostrRetiredKeyStore | undefined;
  /**
   * Kind:0 querier for `GET /messages/:id/external-profile`. Omitted →
   * that route returns the stored name and npub and does not open a relay.
   */
  nostrQuerier?: NostrQuerier;
  /**
   * Relay URLs for that lookup. Omitted → `resolveZapRelays(env)`.
   * An empty list skips the lookup.
   */
  nostrRelayUrls?: readonly string[];
  /**
   * Optional env slice for hide retract (relays, `PUBLIC_BASE_URL`, Cloudflare)
   * and the self-hosted LNURL server. Those routes are mounted only when
   * `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve through
   * {@link resolveLnurlServerConfig}; otherwise they are not mounted.
   * `POST /webhooks/lnurl` is mounted only when `LNURL_WEBHOOK_SECRET` is set.
   * Default `process.env`.
   */
  env?: Record<string, string | undefined>;
  /**
   * Cached DeepL output (default: empty {@link InMemoryTranslationStore}).
   * Boot injects {@link PostgresTranslationStore} when `DATABASE_URL` is set.
   */
  translationStore?: TranslationStore;
  /**
   * Cached DeepL output for conversation messages. Omitted so
   * `conversationRoutes` constructs one {@link InMemoryTranslationStore}.
   * SQL boot injects a second {@link PostgresTranslationStore} aimed at
   * `conversation_message_translation`. Never the forum store instance.
   */
  conversationTranslationStore?: TranslationStore;
  /**
   * Private in-app contact mailbox (default: empty
   * {@link InMemoryContactStore}). Boot injects
   * {@link PostgresContactStore} when `DATABASE_URL` is set.
   */
  contactStore?: ContactStore;
  /**
   * Member habit tracker (default: empty {@link InMemoryMemberHabitStore}).
   */
  memberHabitStore?: MemberHabitStore;
  /**
   * Point-of-sale charges (default: empty {@link InMemoryPosStore}).
   * Boot injects {@link PostgresPosStore} when `DATABASE_URL` is set.
   */
  posStore?: PosStore;
  /**
   * Shop payment service in USDT and USDC. Boot builds one per process and
   * shares it with the paid watcher. Default when the LNURL server resolves:
   * a service over an {@link InMemoryShopPaymentStore} on `posStore`, with
   * Orchestra when {@link resolveShopPaymentConfig} resolves.
   */
  shopPayments?: ShopPayments;
  /**
   * OpenCryptoPay v2 over `shopPayments`. Boot builds one per process and
   * shares it with the workers, so its reads and limits count for both
   * (default: one that does not offer Spark).
   */
  shopPaymentsV2?: ShopPaymentsV2;
  /**
   * Private messaging threads (default: empty
   * {@link InMemoryConversationStore}). Boot injects
   * {@link PostgresConversationStore} when `DATABASE_URL` is set.
   */
  conversationStore?: ConversationStore;
  /**
   * In-app notifications (default: empty {@link InMemoryNotificationStore}).
   * Boot injects {@link PostgresNotificationStore} when `DATABASE_URL` is set.
   */
  notificationStore?: NotificationStore;
  /**
   * Web Push subscriptions and outbox (default: empty
   * {@link InMemoryPushStore}). Boot injects
   * {@link PostgresPushStore} when `DATABASE_URL` is set.
   */
  pushStore?: PushStore;
  /**
   * Public VAPID key when both keys resolve (default:
   * `resolveVapidConfig(process.env)?.publicKey`). Missing → push HTTP 503.
   */
  vapidPublicKey?: string;
  /**
   * Stored trust edges for the public chain and staff POSTs (default: empty
   * {@link InMemoryTrustStore}). Boot injects {@link PostgresTrustStore}
   * when `DATABASE_URL` is set. `PATCH /debug/accounts/:id` does not write
   * this store.
   */
  trustStore?: TrustStore;
  /**
   * Stored funding grants (default: empty {@link InMemoryFundingStore}).
   * Boot injects {@link PostgresFundingStore} when `DATABASE_URL` is set.
   */
  fundingStore?: FundingStore;
  /**
   * Profile photo and wide image (default: empty {@link InMemoryBannerStore}).
   * The About me photo is neither slot. Boot injects
   * {@link PostgresBannerStore} when `DATABASE_URL` is set. The same instance
   * is passed to the Nostr worker.
   */
  bannerStore?: BannerStore;
  /**
   * Issued Spark invoices (default: empty {@link InMemorySparkInvoiceStore}).
   * New ones are issued only when free in-app payments are on:
   * `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve through
   * {@link resolveLnurlServerConfig} and `LNURL_ZAP_NSEC_HEX` through
   * {@link resolveFreePaymentsConfig}. The repayment routes look up the stored
   * ones also when they are off. The same instance is passed to the Spark
   * invoice worker.
   */
  sparkInvoiceStore?: SparkInvoiceStore;
}

/** Optional `listDebug` on a rate book, or `[]` when the adapter has none. */
function debugList(store: object, limit: number): Promise<unknown[]> {
  const list = (store as { listDebug?: (n: number) => Promise<unknown[]> }).listDebug;
  return list === undefined ? Promise.resolve([]) : list.call(store, limit);
}

/**
 * Build a fully wired Hono application.
 *
 * Kept separate from the runtime entry point so tests can drive the handlers
 * via Hono's `app.request()` helper without binding to a TCP port. Every
 * wire-up change — middleware, routes, error handlers — flows through this
 * single factory so the test surface matches production exactly. Mounts
 * public `GET /view/:viewKey` alongside `/me`, `/pay`, `/lnurl`, Web Push subscription routes,
 * `/notifications`, `/debug/dump`, and the rest of the surface.
 *
 * @param deps - Optional overrides for the auth store, clock,
 *   LNURL-pay fetch, LN-Address cache, brand reader,
 *   operatorSigners (optional; default {@link loadOperatorSigners} on env),
 *   operatorLoginStore (optional; default {@link InMemoryOperatorLoginStore};
 *   SQL boot injects {@link PostgresOperatorLoginStore}),
 *   mergeDb, gift store,
 *   BTC-USD rates, USD-fiat rates, message store,
 *   translationStore (optional; default InMemoryTranslationStore; SQL boot
 *   injects PostgresTranslationStore), contact store,
 *   memberHabitStore (optional; default InMemoryMemberHabitStore; SQL boot
 *   injects PostgresMemberHabitStore),
 *   conversation store, notification store, push store, trust store,
 *   debugDbStore (`GET /debug/db`; omitted on a memory boot),
 *   funding store (injected into `/funding`, `/me`, `/auth`, `/members`,
 *   `/messages`, `/conversations`, `/fond`, and `debugPaymentsRoutes`; `debugPaymentsRoutes` also
 *   receives the conversation, trust, and gift stores for the window replay), vapidPublicKey, nostrKek,
 *   shopKek (optional; default nostrKek; new shop keys in `/messages`, `/me`,
 *   and `/debug/messages`),
 *   nostrPublisher, env (the self-hosted LNURL server routes are mounted only when
 *   `LNURL_SERVER_URL` and `PUBLIC_BASE_URL` resolve through
 *   {@link resolveLnurlServerConfig}; otherwise they are not mounted; `webhookRoutes`
 *   is mounted at `/webhooks` only when `LNURL_WEBHOOK_SECRET` is set),
 *   sparkInvoiceStore (issues only when free in-app payments are on; the
 *   repayment routes always look up its stored rows; default
 *   {@link InMemorySparkInvoiceStore}), WebAuthn RP,
 *   log reference key, spend ping, daily roster store (optional; default a fresh
 *   {@link InMemoryDailyRosterStore}, shared by funding routes and the default
 *   spend ping), postLimiter
 *   (optional; default `new PostRateLimiter()`, shared with `messagesRoutes`
 *   and the Nostr worker), replyLimiter (optional; default
 *   `new PostRateLimiter(REPLY_POST_CAPS)`, shared the same way), invoiceRateCaps (optional; default
 *   {@link resolveTestInvoiceRateCaps} on env; non-null injects gift and
 *   repayment invoice limiters), gift invoice store, listDbChange,
 *   diagnosticStore (optional; default {@link InMemoryDiagnosticStore};
 *   mounts `POST /diagnostics` and `GET /debug/diagnostics`),
 *   walletStore (optional; default {@link InMemoryWalletStore}; mounts
 *   `POST /me/wallet/report`, `GET /wallets/stats`, `GET /wallets/usage`,
 *   `GET /debug/accounts/:id/wallet`, and `POST /me/wallet/counterparties`;
 *   SQL boot injects
 *   {@link PostgresWalletStore}),
 *   usageStore (optional; default empty {@link InMemoryWalletUsageStore};
 *   `GET /wallets/usage` reads it; SQL boot injects
 *   {@link PostgresWalletUsageStore}),
 *   and memberEventStore (optional; default {@link InMemoryMemberEventStore};
 *   mounts `POST /me/events`; SQL boot injects
 *   {@link PostgresMemberEventStore}), and loginGateStore (optional; default
 *   {@link InMemoryLoginGateStore}; with `LOGINS_OPEN_DEFAULT` and
 *   `APP_BUILD_REQUIRED` from env it gates the session-creating `/auth`
 *   routes and backs `/debug/logins` and `DELETE /debug/sessions`).
 * @throws {@link Error}
 * When `LOGINS_OPEN_DEFAULT` is set to a value other than `open` or `closed`,
 * `RECOVERY_SHARE_REQUIRED_FROM` to anything but an ISO date,
 * `TRUSTED_PROXY_CIDRS` to anything but `none` or a list of CIDR ranges,
 * `PAYOUT_SIGNER` to anything but `fond` (unset or blank is allowed;
 * `spend` throws too) unless both `payoutSigner` and `spendPing` are
 * injected, or, on a local test boot
 * without an injected `invoiceRateCaps`, `TEST_INVOICE_BURST_CAP` or
 * `TEST_INVOICE_HOUR_CAP` to anything but an integer from the default
 * through 100000.
 * @returns A Hono app with all routes and middleware attached.
 */
export function createApp(deps: AppDeps = {}): Hono {
  const store = deps.authStore ?? new InMemoryAuthStore();
  const now = deps.now ?? Date.now;
  const allowedOrigins = deps.allowedOrigins ?? resolveAllowedOrigins(process.env);
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const lnAddressCache = deps.lnAddressCache ?? new InMemoryLnAddressCache();
  const readBrand = deps.readBrand ?? readPublicBrandFile;
  const giftStore = deps.giftStore ?? new InMemoryGiftStore();
  const btcUsdRates = deps.btcUsdRates ?? new InMemoryBtcUsdStore();
  const fiatRates = deps.fiatRates ?? new InMemoryFiatStore();
  const fxSpotStore = deps.fxSpotStore ?? new InMemoryFxSpotStore();
  const messageStore = deps.messageStore ?? new InMemoryMessageStore();
  const shopIdentityStore =
    deps.shopIdentityStore ?? new InMemoryShopIdentityStore(messageStore, now);
  const env = deps.env ?? process.env;
  const loginGate = new LoginGate(
    deps.loginGateStore ?? new InMemoryLoginGateStore(),
    resolveLoginsOpenDefault(env),
  );
  const operatorLogin = new OperatorLogin({
    signers: deps.operatorSigners === undefined ? loadOperatorSigners(env) : deps.operatorSigners,
    store: deps.operatorLoginStore ?? new InMemoryOperatorLoginStore(),
    now,
  });
  const requiredAppBuild = resolveRequiredAppBuild(env);
  const recoveryShareRequiredFrom = resolveRecoveryShareRequiredFrom(env);
  const trustedProxies = resolveTrustedProxies(env);
  const invoiceRateCaps =
    deps.invoiceRateCaps === undefined ? resolveTestInvoiceRateCaps(env) : deps.invoiceRateCaps;
  if (invoiceRateCaps !== null) {
    console.warn(
      `test invoice rate caps burst=${invoiceRateCaps.burstCap}/1s hour=${invoiceRateCaps.hourCap}/h`,
    );
  }
  const lnurlServer = resolveLnurlServerConfig(env);
  const receivingDeps = lnurlServer === null ? {} : { lnurlServer };
  const freePayments = lnurlServer === null ? null : resolveFreePaymentsConfig(env);
  // The repayment routes look up stored rows even while no new ones are issued.
  const storedSparkInvoices = deps.sparkInvoiceStore ?? new InMemorySparkInvoiceStore();
  const sparkInvoices = freePayments === null ? undefined : storedSparkInvoices;
  const sparkDeps = sparkInvoices === undefined ? {} : { sparkInvoices };
  const translationStore = deps.translationStore ?? new InMemoryTranslationStore();
  if (messageStore instanceof InMemoryMessageStore) {
    messageStore.useProfileNoteIds(async () => {
      const ids = new Set<string>();
      for (const account of await store.listAccounts()) {
        const raw = account.profileMessageId;
        if (typeof raw !== 'string' || raw.trim() === '') {
          continue;
        }
        const note = await messageStore.getById(raw.trim());
        if (
          note !== undefined &&
          note.deletedAt === null &&
          note.hasVideo !== true &&
          note.photoCount === 0 &&
          note.text.trim() !== '' &&
          aboutMeFromNote(account.name ?? null, note.text, note.name) === null
        ) {
          ids.add(raw.trim());
        }
      }
      return ids;
    });
  }
  const nostrKek = deps.nostrKek;
  const shopKek = deps.shopKek ?? nostrKek;
  const contactStore = deps.contactStore ?? new InMemoryContactStore();
  const memberHabitStore = deps.memberHabitStore ?? new InMemoryMemberHabitStore();
  const posStore = deps.posStore ?? new InMemoryPosStore();
  const shopConfig = resolveShopPaymentConfig(env);
  const shopPayments =
    lnurlServer === null
      ? undefined
      : (deps.shopPayments ??
        new ShopPayments({
          store: new InMemoryShopPaymentStore(posStore),
          posStore,
          auth: store,
          lnurlServer,
          config: shopConfig,
          orchestra:
            shopConfig === null
              ? null
              : new OrchestraClient({
                  baseUrl: shopConfig.orchestraBaseUrl,
                  apiKey: shopConfig.orchestraApiKey,
                  fetchImpl,
                  now,
                }),
          fxSpot: fxSpotStore,
          fetchImpl,
          now,
        }));
  const shopDeps =
    shopPayments === undefined
      ? {}
      : {
          shopPayments,
          shopPaymentsV2:
            deps.shopPaymentsV2 ??
            new ShopPaymentsV2(shopPayments, NO_SHOP_SPARK, claimedSparkDebts),
        };
  const apiLogStore = deps.apiLogStore ?? new InMemoryApiLogStore();
  const diagnosticStore = deps.diagnosticStore ?? new InMemoryDiagnosticStore();
  const walletStore =
    deps.walletStore ??
    new InMemoryWalletStore((accountId) =>
      walletAccountKind({ authStore: store, messages: messageStore }, accountId),
    );
  const memoryTransfers = new InMemoryWalletTransferStore({
    completedReports: (accountId, keys) => walletStore.findCompletedPayments(accountId, keys),
  });
  const walletTransferStore = deps.walletTransferStore ?? memoryTransfers;
  const walletCounterparties = deps.walletCounterparties ?? memoryTransfers;
  const tillReceipts = deps.tillReceipts ?? memoryTransfers;
  const observedPayments = deps.observedPayments ?? memoryTransfers;
  const fondPaymentFeed = deps.fondPaymentFeed ?? new FondPaymentFeed();
  const usageStore = deps.usageStore ?? new InMemoryWalletUsageStore();
  const memberEventStore = deps.memberEventStore ?? new InMemoryMemberEventStore();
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
  const conversationStore = deps.conversationStore ?? new InMemoryConversationStore();
  const notificationStore = deps.notificationStore ?? new InMemoryNotificationStore();
  const pushStore = deps.pushStore ?? new InMemoryPushStore();
  // A social recovery commit deletes the account's push subscriptions in the same step.
  if (store instanceof InMemoryAuthStore && pushStore instanceof InMemoryPushStore) {
    store.usePushStore(pushStore);
  }
  const trustStore = deps.trustStore ?? new InMemoryTrustStore();
  const fundingStore = deps.fundingStore ?? new InMemoryFundingStore();
  const bannerStore = deps.bannerStore ?? new InMemoryBannerStore();
  const vapidPublicKey = deps.vapidPublicKey ?? resolveVapidConfig(process.env)?.publicKey;
  const webAuthnRpId = deps.webAuthnRpId ?? process.env['WEBAUTHN_RP_ID'];
  const webAuthnRpName = deps.webAuthnRpName ?? process.env['WEBAUTHN_RP_NAME'];
  const passkeyCeremony = deps.passkeyCeremony ?? new SimpleWebAuthnPasskeyCeremony();
  const spendApiToken = deps.spendApiToken ?? process.env['SPEND_API_TOKEN'];
  setAddressRefKey(spendApiToken);
  const rosterStore = deps.rosterStore ?? new InMemoryDailyRosterStore();
  const fondPayoutStore = deps.fondPayoutStore ?? new InMemoryFondPayoutStore();
  const payoutSigner = deps.payoutSigner ?? resolvePayoutSigner(env);
  const fondUsername = deps.fondUsername ?? resolveFondUsername(env);
  const spendPing =
    deps.spendPing ??
    resolveSpendPing(env, {
      gifts: giftStore,
      now,
      rosterStore,
      fondPayoutStore,
      accounts: store,
      ...(lnurlServer === null ? {} : { lnurlServer }),
    });
  const postLimiter = deps.postLimiter ?? new PostRateLimiter();
  const replyLimiter = deps.replyLimiter ?? new PostRateLimiter(REPLY_POST_CAPS);
  const invoiceStore = deps.invoiceStore ?? new InMemoryInvoiceStore();
  const welcomeInvoiceReservationStore =
    deps.welcomeInvoiceReservationStore ?? new InMemoryWelcomeInvoiceReservationStore();

  const app = new Hono();
  if (shopPayments !== undefined) {
    app.notFound(shopNotFound);
  }

  app.use('*', requestLog({ apiLogStore, authStore: store, trustedProxies, operatorLogin, now }));
  // NIP-05 must stay CORS `*` for any Origin (Damus / browsers). Register this
  // before the restrictive allowlist cors so `*` is applied last on the way out
  // (Hono middleware registered first wraps later middleware).
  app.use(
    '/.well-known/*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'OPTIONS'],
      maxAge: 86400,
    }),
  );
  // Payer-facing LNURL routes are public like `/.well-known/*` when the
  // self-hosted LNURL server is configured.
  if (lnurlServer !== null) {
    app.use(
      '/lnurlp/*',
      cors({
        origin: '*',
        allowMethods: ['GET', 'OPTIONS'],
        maxAge: 86400,
      }),
    );
    app.use(
      '/verify/*',
      cors({
        origin: '*',
        allowMethods: ['GET', 'OPTIONS'],
        maxAge: 86400,
      }),
    );
  }
  // Browser origin is the apex (21.gifts); the api still listens on api.21.gifts.
  // CORS covers the apex, transitional app.* aliases, and localhost.
  // Bearer sessions are headers (no cookies), credentials off.
  app.use('*', async (c, next) => {
    if (c.req.path.startsWith('/.well-known')) {
      await next();
      return;
    }
    if (
      lnurlServer !== null &&
      (c.req.path.startsWith('/lnurlp/') || c.req.path.startsWith('/verify/'))
    ) {
      await next();
      return;
    }
    const allowHeaders = ['Authorization', 'Content-Type', 'Time-Zone', 'X-App-Build'];
    if (lnurlServer !== null && c.req.path.startsWith('/lnurlpay/')) {
      allowHeaders.push('X-Breez-Signature', 'X-Breez-Timestamp');
    }
    return cors({
      origin: allowedOrigins,
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders,
      maxAge: 86400,
    })(c, next);
  });
  app.use('*', sundayRest(now));
  app.route('/', brandRoutes({ read: readBrand }));
  app.route('/', pushRoutes({ authStore: store, pushStore, now, vapidPublicKey }));
  const webhookSecret = resolvePaymentWebhookSecret(env);
  if (webhookSecret !== null) {
    app.route(
      '/webhooks',
      webhookRoutes({
        secret: webhookSecret,
        auth: store,
        pushStore,
        hasLiveDevice: (accountId) =>
          accountHasLiveSubscription(pushStore, store, now(), accountId),
        notifications: notificationStore,
        inboxUnreadCount: inboxUnreadCountFor(conversationStore, store),
        now,
        ...(deps.walletReadNow === undefined ? {} : { readWallet: deps.walletReadNow }),
        ...(shopPayments === undefined
          ? {}
          : { settleShopPayment: (hash: string) => shopPayments.settleNotice(hash) }),
      }),
    );
  }
  app.route(
    '/',
    walletReportRoutes({
      authStore: store,
      walletStore,
      messages: messageStore,
      posStore,
      now,
      ...(payoutSigner === 'fond'
        ? {
            onPaymentChange: (accountId) =>
              void publishWalletReport(
                { feed: fondPaymentFeed, authStore: store, fondUsername },
                accountId,
              ),
          }
        : {}),
      ...receivingDeps,
    }),
  );
  app.route('/', walletHeartRoutes({ authStore: store, messages: messageStore, now }));
  app.route(
    '/',
    walletCounterpartyRoutes({
      authStore: store,
      walletStore,
      walletTransfers: walletCounterparties,
      now,
    }),
  );
  app.route('/', memberEventRoutes({ authStore: store, store: memberEventStore, now }));
  app.route(
    '/',
    myLoansRoutes({
      store: messageStore,
      authStore: store,
      now,
      fxSpot: fxSpotStore,
      ...receivingDeps,
      storedSparkInvoices,
    }),
  );
  app.route('/healthz', healthRoute(walletFeatures(env, webAuthnRpId, allowedOrigins)));
  app.route('/info', infoRoute);
  app.route('/translate', translateRoutes({ env }));
  app.route(
    '/.well-known',
    wellKnownRoutes({
      auth: store,
      trustedProxies,
      env,
      fetchImpl,
      posStore,
      now,
      ...(lnurlServer === null ? {} : { lnurlServer }),
      ...shopDeps,
      shops: { identities: shopIdentityStore, messages: messageStore },
    }),
  );
  if (lnurlServer !== null) {
    app.route(
      '/',
      lnurlServerRoutes({
        auth: store,
        config: lnurlServer,
        fetchImpl,
        now,
        trustedProxies,
        posStore,
        ...shopDeps,
      }),
    );
  }
  app.route(
    '/pay',
    payRoutes({
      auth: store,
      fetchImpl,
      posStore,
      now,
      ...receivingDeps,
      ...sparkDeps,
      ...shopDeps,
    }),
  );
  app.route('/lnurl', lnurlRoutes({ auth: store, fetchImpl, now, env }));
  app.route(
    '/auth',
    authRoutes({
      store,
      now,
      trustedProxies,
      allowedOrigins,
      webAuthnRpId,
      webAuthnRpName,
      passkeyCeremony,
      messages: messageStore,
      fundingStore,
      loginGate,
      requiredAppBuild,
      fetchImpl,
      ...receivingDeps,
      ...(nostrKek === undefined ? {} : { nostrKek }),
    }),
  );
  app.route('/banners', bannerRoutes({ auth: store, banners: bannerStore, now }));
  app.route('/pictures', pictureRoutes({ auth: store, banners: bannerStore, now }));
  app.route(
    '/me',
    meRoutes({
      store,
      messages: messageStore,
      now,
      pushStore,
      notificationStore,
      conversationStore,
      giftStore,
      rates: btcUsdRates,
      fiatRates,
      fundingStore,
      rosterStore,
      fxSpotStore,
      walletTransfers: walletTransferStore,
      walletViewerPublicKey: deps.walletViewerPublicKey ?? null,
      recoveryShareRequiredFrom,
      fetchImpl,
      ...receivingDeps,
      shopIdentities: shopIdentityStore,
      ...(nostrKek === undefined ? {} : { nostrKek }),
      ...(shopKek === undefined ? {} : { shopKek }),
      ...(spendPing === undefined ? {} : { spendPing }),
      ...(deps.recoveryShareKek === undefined ? {} : { recoveryShareKek: deps.recoveryShareKek }),
    }),
  );
  app.route(
    '/members',
    membersRoutes({
      authStore: store,
      ...receivingDeps,
      messageStore,
      trustStore,
      fundingStore,
      now,
      giftStore,
      rates: btcUsdRates,
      fiatRates,
      operatorLogin,
    }),
  );
  app.route('/mentions', mentionsRoutes({ auth: store, now }));
  app.route('/accounts', accountsByUsernameRoutes({ auth: store, now }));
  app.route('/links', linksRoutes({ messages: messageStore, accounts: store }));
  app.route(
    '/view',
    viewRoutes({
      store,
      messageStore,
      giftStore,
      rates: btcUsdRates,
      fiatRates,
      now,
      fundingStore,
      ...receivingDeps,
    }),
  );
  app.route(
    '/lightning-address',
    lightningAddressRoutes({ cache: lnAddressCache, now, fetchImpl }),
  );
  app.route(
    '/debug/accounts',
    debugWalletRoutes({
      walletStore,
      authStore: store,
      operatorLogin,
      now,
    }),
  );
  app.route(
    '/debug/accounts',
    debugRoutes({
      store,
      operatorLogin,
      ...receivingDeps,
      conversationStore,
      messageStore,
      pushStore,
      notificationStore,
      now,
      ...(deps.mergeDb === undefined ? {} : { mergeDb: deps.mergeDb }),
    }),
  );
  app.route('/debug/auth', debugAuthRoutes({ operatorLogin, now, trustedProxies }));
  app.route('/debug', debugLoginsRoutes({ authStore: store, loginGate, now, operatorLogin }));
  app.route('/debug/contacts', debugContactsRoutes({ store: contactStore, operatorLogin }));
  app.route('/debug/api-log', debugApiLogRoutes({ store: apiLogStore, operatorLogin }));
  app.route(
    '/debug/diagnostics',
    debugDiagnosticsRoutes({ store: diagnosticStore, operatorLogin }),
  );
  app.route('/diagnostics', diagnosticsRoutes({ store: diagnosticStore, trustedProxies, now }));
  app.route(
    '/debug/db',
    debugDbRoutes({
      store: deps.debugDbStore,
      operatorLogin,
      authStore: store,
      now,
    }),
  );
  app.route(
    '/debug/messages',
    debugMessagesRoutes({
      store: messageStore,
      operatorLogin,
      shopIdentities: shopIdentityStore,
      ...(shopKek === undefined ? {} : { shopKek }),
    }),
  );
  app.route('/debug/external-pubkeys', debugExternalRoutes({ store: messageStore, operatorLogin }));
  app.route(
    '/debug',
    debugPaymentsRoutes({
      store: messageStore,
      auth: store,
      now,
      operatorLogin,
      pushStore,
      notificationStore,
      ...(spendPing === undefined ? {} : { spendPing }),
      fundingStore,
      walletTransfers: walletTransferStore,
      recoveryShareRequiredFrom,
      rosterStore,
      fxSpotStore,
      conversationStore,
      trustStore,
      giftStore,
      ...receivingDeps,
      welcomeSweep: deps.welcomeSweep ?? { enabled: false },
    }),
  );
  app.route(
    '/debug/push-ping',
    debugPushRoutes({
      authStore: store,
      pushStore,
      now,
      operatorLogin,
      vapidPublicKey,
    }),
  );
  app.route(
    '/debug/push-broadcast',
    debugPushBroadcastRoutes({
      authStore: store,
      pushStore,
      now,
      operatorLogin,
      vapidPublicKey,
    }),
  );
  app.route(
    '/debug/passkey-renew',
    debugPasskeyRenewRoutes({
      authStore: store,
      operatorLogin,
    }),
  );
  app.route(
    '/debug/shop-keys',
    debugShopKeyRoutes({
      identities: shopIdentityStore,
      messages: messageStore,
      kek: shopKek,
      operatorLogin,
    }),
  );
  app.route(
    '/debug/shop-notes',
    debugShopNoteRoutes({
      auth: store,
      messages: messageStore,
      identities: shopIdentityStore,
      kek: shopKek,
      operatorLogin,
      now,
    }),
  );
  app.route('/debug/trust-edges', debugTrustRoutes({ store, trustStore, operatorLogin, now }));
  app.route(
    '/debug/dump',
    debugCatalogRoutes({
      auth: store,
      messages: messageStore,
      shops: shopIdentityStore,
      contacts: contactStore,
      pos: posStore,
      conversations: conversationStore,
      notifications: notificationStore,
      push: pushStore,
      trust: trustStore,
      gifts: giftStore,
      apiLog: apiLogStore,
      listBtcUsdDaily: (limit) => debugList(btcUsdRates, limit),
      listUsdFiatDaily: (limit) => debugList(fiatRates, limit),
      ...(deps.listDbChange === undefined ? {} : { listDbChange: deps.listDbChange }),
      ...receivingDeps,
      operatorLogin,
    }),
  );
  app.route('/trust-chain', trustChainRoutes({ authStore: store, trustStore, now }));
  app.route(
    '/trust',
    trustRoutes({
      authStore: store,
      trustStore,
      now,
      notificationStore,
      pushStore,
      conversationStore,
      messages: messageStore,
      ...receivingDeps,
      giftStore,
      ...(spendPing === undefined ? {} : { spendPing }),
      operatorLogin,
    }),
  );
  app.route(
    '/funding',
    fundingRoutes({
      authStore: store,
      fundingStore,
      walletTransfers: walletTransferStore,
      recoveryShareRequiredFrom,
      messageStore,
      ...receivingDeps,
      now,
      gifts: giftStore,
      rosterStore,
      fxSpotStore,
      ...(spendPing === undefined ? {} : { spendPing }),
      operatorLogin,
    }),
  );
  app.route('/gifts', giftsRoutes({ store: giftStore, rates: btcUsdRates, fiatRates, now }));
  app.route(
    '/gifts/stats',
    giftsStatsRoutes({ store: giftStore, rates: btcUsdRates, fiatRates, now }),
  );
  app.route('/wallets', walletStatsRoutes({ store: walletStore, usageStore, now }));
  app.route('/fx', fxRoutes({ store: fxSpotStore }));
  app.route(
    '/messages',
    messagesRoutes({
      store: messageStore,
      authStore: store,
      walletTransfers: walletTransferStore,
      now,
      fetchImpl,
      ...receivingDeps,
      ...sparkDeps,
      storedSparkInvoices,
      ...(freePayments === null ? {} : { sparkOperatorUrl: freePayments.operatorUrl }),
      pushStore,
      notificationStore,
      conversationStore,
      env,
      translationStore,
      fundingStore,
      rosterStore,
      recoveryShareRequiredFrom,
      giftStore,
      shopIdentities: shopIdentityStore,
      fxSpot: fxSpotStore,
      ...(nostrKek === undefined ? {} : { nostrKek }),
      ...(shopKek === undefined ? {} : { shopKek }),
      ...(deps.nostrPublisher === undefined ? {} : { nostrPublisher: deps.nostrPublisher }),
      nostrRetiredKeys: deps.nostrRetiredKeys,
      ...(deps.nostrQuerier === undefined ? {} : { nostrQuerier: deps.nostrQuerier }),
      ...(deps.nostrRelayUrls === undefined ? {} : { nostrRelayUrls: deps.nostrRelayUrls }),
      ...(spendPing === undefined ? {} : { spendPing }),
      postLimiter,
      replyLimiter,
      ...(invoiceRateCaps === null
        ? {}
        : {
            invoiceLimiter: new InvoiceRateLimiter(invoiceRateCaps),
            repaymentLimiter: new InvoiceRateLimiter(invoiceRateCaps),
          }),
      operatorLogin,
    }),
  );
  app.route(
    '/contact',
    contactRoutes({
      store: contactStore,
      authStore: store,
      conversationStore,
      now,
      pushStore,
      notificationStore,
    }),
  );
  app.route(
    '/habits',
    memberHabitRoutes({
      store: memberHabitStore,
      authStore: store,
      now,
      fetchImpl,
      ...receivingDeps,
    }),
  );
  const activity = resolveActivityPing(env, fetchImpl);
  app.route(
    '/pos',
    posRoutes({
      store: posStore,
      authStore: store,
      now,
      fetchImpl,
      spot: fxSpotStore,
      messageStore,
      received: tillReceipts,
      ...(activity === undefined ? {} : { activity }),
      ...receivingDeps,
      ...shopDeps,
    }),
  );
  if (shopPayments !== undefined) {
    app.route('/debug/shop-proofs', debugShopProofsRoutes({ shop: shopPayments, operatorLogin }));
  }
  app.route(
    '/shops/activity',
    shopActivityRoutes({
      authStore: store,
      now,
      messages: messageStore,
      pos: posStore,
      identities: shopIdentityStore,
    }),
  );
  app.route(
    '/shops',
    shopRoutes({
      authStore: store,
      messages: messageStore,
      identities: shopIdentityStore,
      env,
      now,
      ...receivingDeps,
    }),
  );
  app.route(
    '/funding/goal',
    grantContinuationRoutes({
      authStore: store,
      now,
      messages: messageStore,
      pos: posStore,
      operatorLogin,
    }),
  );
  app.route(
    '/conversations',
    conversationRoutes({
      store: conversationStore,
      authStore: store,
      walletTransfers: walletTransferStore,
      messageStore,
      now,
      fetchImpl,
      ...receivingDeps,
      ...sparkDeps,
      fundingStore,
      recoveryShareRequiredFrom,
      env,
      ...(nostrKek === undefined ? {} : { nostrKek }),
      ...(spendPing === undefined ? {} : { spendPing }),
      ...(deps.conversationTranslationStore === undefined
        ? {}
        : { translationStore: deps.conversationTranslationStore }),
      pushStore,
      notificationStore,
    }),
  );
  app.route(
    '/notifications',
    notificationRoutes({
      store: notificationStore,
      authStore: store,
      messages: messageStore,
      now,
      pushStore,
      inboxUnreadCount: inboxUnreadCountFor(conversationStore, store),
    }),
  );
  app.route(
    '/fond',
    fondRoutes({
      authStore: store,
      fondPayoutStore,
      walletStore,
      observedPayments,
      paymentFeed: fondPaymentFeed,
      fxSpotStore,
      ...(deps.walletCompareNow === undefined ? {} : { compareWallet: deps.walletCompareNow }),
      payoutSigner,
      fondUsername,
      spendApiToken,
      now,
      fetchImpl,
      ...receivingDeps,
      ...(sparkInvoices === undefined ? {} : { freePayments: true }),
      actions: {
        store: invoiceStore,
        welcomeReservations: welcomeInvoiceReservationStore,
        walletTransfers: walletTransferStore,
        authStore: store,
        messageStore,
        now,
        fetchImpl,
        ...receivingDeps,
        conversationStore,
        fundingStore,
        rosterStore,
        fxSpotStore,
        recoveryShareRequiredFrom,
        gifts: giftStore,
        giftStore,
      },
    }),
  );

  return app;
}

/** Resolved bind address in `{ host, port }` form. */
export interface BindAddress {
  host: string;
  port: number;
}

/**
 * Resolve the effective bind address from an explicit override, an
 * environment variable, and a hard default — in that order.
 *
 * @param override - Caller-supplied override (highest precedence).
 * @param env - Process environment slice; passed in so tests can inject.
 * @returns The first non-empty candidate, falling back to `0.0.0.0:3000`.
 */
export function resolveBindAddr(
  override: string | undefined,
  env: Record<string, string | undefined>,
): string {
  return override ?? env['BIND_ADDR'] ?? '0.0.0.0:3000';
}

/**
 * Parse a `host:port` bind address.
 *
 * Validates that both parts are present and that the port is an integer in
 * the legal range `0..65535`. Throws a descriptive `Error` otherwise — the
 * runtime entry point catches and logs it; tests assert on the message.
 *
 * @param addr - Bind address in `host:port` form.
 * @returns Parsed `{ host, port }`.
 * @throws If `addr` is malformed or `port` is outside `0..65535`.
 */
export function parseBindAddr(addr: string): BindAddress {
  const sep = addr.lastIndexOf(':');
  if (sep <= 0 || sep === addr.length - 1) {
    throw new Error(`Invalid BIND_ADDR "${addr}" — expected "host:port"`);
  }
  const host = addr.slice(0, sep);
  const portStr = addr.slice(sep + 1);
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535 || String(port) !== portStr) {
    throw new Error(`Invalid port "${portStr}" in BIND_ADDR — must be 0..65535`);
  }
  return { host, port };
}
