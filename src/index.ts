/**
 * Service entry point.
 *
 * The thinnest possible top-level: resolve + parse the bind address, build
 * the app via the factory, hand the request handler to Bun's native HTTP
 * server. Testable store wiring lives in `lib/boot-stores.ts`; this file is
 * the I/O boundary that wires helpers to the Bun runtime and is therefore
 * excluded from coverage.
 */
import { SQL } from 'bun';
import { openBootStores } from './lib/boot-stores';
import {
  installPostgresConnectionClosedGuard,
  retryWhilePostgresConnectionClosed,
} from './lib/postgres-connection-closed';
import type { MergeDb, MergeTx } from './lib/account-merge';
import type { SqlClient } from './lib/auth/sql';
import { logPoolOptions } from './lib/sql-pool';
import { WebsocketNostrPublisher } from './lib/nostr/publish';
import { WebsocketNostrQuerier } from './lib/nostr/query';
import { sharedNostrRelayPool } from './lib/nostr/relay-pool';
import { PostRateLimiter, REPLY_POST_CAPS } from './lib/nostr/rate-limit';
import { InMemoryBannerStore } from './lib/banner-store';
import {
  RELAY_TIMEOUT_MS,
  startNostrWorker,
  WORKER_INTERVAL_MS,
  zapReceiptIngest,
} from './lib/nostr/worker';
import { InMemoryMessageStore } from './lib/message-store';
import { InMemoryConversationStore } from './lib/conversation-store';
import { InMemoryFundingStore } from './lib/funding-store';
import { InMemoryGiftStore } from './lib/gift-store';
import { InMemoryInvoiceStore } from './lib/invoice-store';
import { seedDevShopPlaces } from './lib/dev-shop-places';
import { resolveMapPush } from './lib/ocp-place';
import { InMemoryShopIdentityStore } from './lib/shop-identity';
import { startOcpOutboxWorker } from './lib/ocp-outbox';
import { resolveSpendPing } from './lib/spend-ping';
import { syncWelcomePing, type WelcomeSweepSwitch } from './lib/welcome-media';
import { resolveZapRelays } from './lib/nostr/relays';
import { ExternalIngestLimiter } from './lib/nostr/external';
import { resolveVapidConfig } from './lib/push-config';
import { UnconfiguredPushSender, WebPushSender, type PushSender } from './lib/push-sender';
import { InMemoryPushStore } from './lib/push-store';
import {
  accountHasLiveSubscription,
  PUSH_WORKER_INTERVAL_MS,
  startPushWorker,
} from './lib/push-worker';
import { InMemoryNotificationStore } from './lib/notification-store';
import { inboxUnreadCountFor } from './lib/conversation-push';
import { notifyPaymentReceived } from './lib/payment-received';
import { resolveMediaDir } from './lib/video';
import {
  DEFAULT_SPARK_OPERATOR_URL,
  resolveFreePaymentsConfig,
  resolveFondUsername,
  resolveLnurlServerConfig,
  resolvePayoutSigner,
  resolveShopPaymentConfig,
} from './lib/config';
import { resolveRecoveryShareRequiredFrom } from './lib/funding';
import { errorLogFields, logEvent } from './lib/log';
import { OrchestraClient } from './lib/orchestra';
import { startShopEvmEvents } from './lib/shop-evm-events';
import { ShopPayments } from './lib/shop-payment';
import { InMemoryShopPaymentStore, PostgresShopPaymentStore } from './lib/shop-payment-store';
import { ShopPaymentsV2 } from './lib/shop-payment-v2';
import { shopSparkTransferSeen } from './lib/shop-proof-v2';
import { SHOP_CHANGE_CHANNEL, type ShopSignal } from './lib/shop-signal';
import { NO_SHOP_SPARK, viewerShopSpark, type ShopSpark } from './lib/shop-spark';
import { claimedSparkDebts, coordinatorSparkDebts } from './lib/shop-spark-debts';
import { InMemorySparkInvoiceStore } from './lib/spark-invoice-store';
import {
  InMemorySparkTransferClaims,
  PostgresSparkTransferClaims,
} from './lib/spark-transfer-claim';
import { startMemberSparkInvoicePrune, startSparkInvoiceWorker } from './lib/spark-worker';
import { startPosPaidWorker } from './lib/pos-paid-worker';
import { startFondPaidWorker } from './lib/fond-paid-worker';
import { FondPaymentFeed, publishWalletRead } from './lib/fond-payment-feed';
import { resolveFxSpotUrl, startFxSpotWorker } from './lib/fx-spot';
import { startWalletTransferWorker } from './lib/wallet-transfer-worker';
import { createApp, parseBindAddr, resolveBindAddr } from './server';

/* v8 ignore start — Bun runtime boot path; exercised by smoke tests, not unit tests */
const POSTGRES_REOPEN_MS = 1000;
/**
 * Bun closes a connection that sends nothing for this long. Above the longest
 * held request (25 s, `GET /lnurlp/status/:payment`); Bun's default is 10 s.
 */
const HTTP_IDLE_TIMEOUT_SECONDS = 40;

interface BunDatabase {
  client: SqlClient;
  log: SqlClient;
  mergeDb: MergeDb;
  /** Hand the shop payment changes of every container to this process's signal. */
  listenShopChanges(signal: ShopSignal): Promise<void>;
  close(): Promise<void>;
}

/** `SQL.listen` of Bun 1.4, which the pinned `@types/bun` does not declare yet. */
interface ListeningSql {
  listen(
    channel: string,
    onnotify: (payload: string) => void,
    onlisten: () => void,
  ): Promise<unknown>;
}

/** Keep a rejection handler on the driver query. The caller still sees the rejection. */
function retain<T>(pending: Promise<T>): Promise<T> {
  void pending.catch(() => undefined);
  return pending;
}

function bunSqlClient(sql: SQL): SqlClient {
  return {
    async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
      return (await retain(sql.unsafe(text, [...params]))) as T[];
    },
    async execute(text: string, params: readonly unknown[] = []): Promise<void> {
      await retain(sql.unsafe(text, [...params]));
    },
  };
}

function createBunDatabase(databaseUrl: string): BunDatabase {
  const sql = new SQL(databaseUrl);
  // Log inserts use their own pool. A stuck insert must not take a request connection.
  const logSql = new SQL(databaseUrl, logPoolOptions());
  const client: SqlClient = {
    ...bunSqlClient(sql),
    async transaction<T>(run: (tx: SqlClient) => Promise<T>): Promise<T> {
      return retain(
        sql.begin(async (tx) =>
          run({
            query: async <R>(text: string, params: readonly unknown[] = []): Promise<R[]> =>
              (await retain(tx.unsafe(text, [...params]))) as R[],
            execute: async (text: string, params: readonly unknown[] = []): Promise<void> => {
              await retain(tx.unsafe(text, [...params]));
            },
          }),
        ),
      );
    },
  };
  return {
    client,
    log: bunSqlClient(logSql),
    mergeDb: {
      async begin<T>(run: (tx: MergeTx) => Promise<T>): Promise<T> {
        return retain(
          sql.begin(async (tx) =>
            run({
              query: async <R>(text: string, params: readonly unknown[] = []): Promise<R[]> =>
                (await retain(tx.unsafe(text, [...params]))) as R[],
            }),
          ),
        );
      },
    },
    async listenShopChanges(signal: ShopSignal): Promise<void> {
      // Once it listens, Bun reconnects by itself and calls `onlisten` again.
      for (;;) {
        try {
          await (sql as unknown as ListeningSql).listen(
            SHOP_CHANGE_CHANNEL,
            (payload) => signal.receive(payload),
            () => signal.raiseAll(),
          );
          return;
        } catch (error) {
          logEvent('shop.signal.listen_failed', errorLogFields(error));
          await Bun.sleep(POSTGRES_REOPEN_MS);
        }
      }
    },
    close(): Promise<void> {
      return Promise.all([sql.close({ timeout: 0 }), logSql.close({ timeout: 0 })]).then(
        () => undefined,
      );
    },
  };
}

if (import.meta.main) {
  // Closed connections reject the query and can also surface as unhandled.
  // The guard keeps a listening process up. Boot retries the open. Writes are not retried.
  installPostgresConnectionClosedGuard();
  const addr = resolveBindAddr(undefined, process.env);
  const { host, port } = parseBindAddr(addr);
  resolveMediaDir(process.env);
  const databaseUrl = process.env['DATABASE_URL'];
  const trimmedDatabaseUrl = databaseUrl?.trim() ?? '';
  // BTC_USD_CANDLES_URL and FRANKFURTER_RATES_URL are optional — resolvers
  // inside openBootStores fall back to Coinbase / Frankfurter ECB; unset
  // does not fail boot.
  // One long-lived socket per relay URL for every query and publish of this process.
  const relayPool = sharedNostrRelayPool();
  const querier = new WebsocketNostrQuerier(relayPool);
  const bootFx = {
    nostrQuerier: querier,
    zapRelayUrls: resolveZapRelays(process.env),
    nostrRelayTimeoutMs: RELAY_TIMEOUT_MS,
    now: Date.now,
  };
  let bun: BunDatabase | undefined;
  const boot =
    trimmedDatabaseUrl === ''
      ? await openBootStores(databaseUrl, undefined, bootFx)
      : await retryWhilePostgresConnectionClosed(
          async () => {
            const next = createBunDatabase(trimmedDatabaseUrl);
            try {
              const stores = await openBootStores(
                databaseUrl,
                () => next.client,
                { ...bootFx, logSql: next.log },
                next.mergeDb,
              );
              bun = next;
              return stores;
            } catch (error) {
              try {
                await next.close();
              } catch {
                // The pools are already closed.
              }
              throw error;
            }
          },
          (ms) => Bun.sleep(ms),
          POSTGRES_REOPEN_MS,
        );
  const {
    authStore,
    giftStore,
    giftRecorder,
    btcUsdRates,
    fiatRates,
    fxSpotStore,
    messageStore,
    shopIdentityStore,
    nostrKek,
    recoveryShareKek,
    contactStore,
    memberHabitStore,
    posStore,
    apiLogStore,
    diagnosticStore,
    walletStore,
    walletTransferStore,
    welcomeInvoiceReservationStore,
    sparkViewer,
    previousWalletSparkViewer,
    nostrRetiredKeyStore,
    walletViewerPublicKey,
    usageStore,
    memberEventStore,
    trustStore,
    fundingStore,
    rosterStore,
    fondPayoutStore,
    debugDbStore,
  } = boot;
  const pushStore = boot.pushStore ?? new InMemoryPushStore();
  // One instance each, shared by createApp and the Spark invoice worker's receive push.
  const conversationStore = boot.conversationStore ?? new InMemoryConversationStore();
  const notificationStore = boot.notificationStore ?? new InMemoryNotificationStore();
  const vapid = resolveVapidConfig(process.env);
  let sender: PushSender = new UnconfiguredPushSender();
  let vapidPublicKey: string | undefined;
  if (vapid !== null) {
    try {
      sender = new WebPushSender(vapid);
      vapidPublicKey = vapid.publicKey;
    } catch {
      console.warn(JSON.stringify({ event: 'push.vapid.invalid' }));
    }
  }
  const publisher =
    nostrKek !== undefined && messageStore !== undefined
      ? new WebsocketNostrPublisher(relayPool)
      : undefined;
  const lnurlServer = resolveLnurlServerConfig(process.env) ?? undefined;
  const spendPing = resolveSpendPing(process.env, {
    rosterStore,
    fondPayoutStore,
    accounts: authStore,
    ...(giftStore === undefined ? {} : { gifts: giftStore }),
    ...(lnurlServer === undefined ? {} : { lnurlServer }),
  });
  const postLimiter = new PostRateLimiter();
  const replyLimiter = new PostRateLimiter(REPLY_POST_CAPS);
  const forumMessages = messageStore ?? new InMemoryMessageStore();
  const shopIdentities = shopIdentityStore ?? new InMemoryShopIdentityStore(forumMessages);
  const banners = boot.bannerStore ?? new InMemoryBannerStore();
  const freePayments = resolveFreePaymentsConfig(process.env);
  const payoutSigner = resolvePayoutSigner(process.env);
  const sparkInvoiceStore =
    lnurlServer !== undefined && freePayments !== null
      ? (boot.sparkInvoiceStore ?? new InMemorySparkInvoiceStore())
      : undefined;
  // With free in-app payments off the repayment routes still look up the stored rows.
  const appSparkInvoiceStore = sparkInvoiceStore ?? boot.sparkInvoiceStore;
  const appGiftStore = giftStore ?? new InMemoryGiftStore();
  const appFundingStore = fundingStore ?? new InMemoryFundingStore();
  const appInvoiceStore = new InMemoryInvoiceStore();
  const shopConfig = resolveShopPaymentConfig(process.env);
  // One instance for the shop payments and every worker that credits a Spark invoice.
  const memorySparkClaims = new InMemorySparkTransferClaims();
  const sparkTransferClaims =
    bun === undefined ? memorySparkClaims : new PostgresSparkTransferClaims(bun.mergeDb);
  const shopPayments =
    lnurlServer === undefined
      ? undefined
      : new ShopPayments({
          store:
            bun === undefined
              ? new InMemoryShopPaymentStore(posStore, undefined, memorySparkClaims)
              : new PostgresShopPaymentStore(bun.client, bun.mergeDb),
          posStore,
          auth: authStore,
          lnurlServer,
          config: shopConfig,
          orchestra:
            shopConfig === null
              ? null
              : new OrchestraClient({
                  baseUrl: shopConfig.orchestraBaseUrl,
                  apiKey: shopConfig.orchestraApiKey,
                  fetchImpl: globalThis.fetch,
                  now: Date.now,
                }),
          fxSpot: fxSpotStore,
          fetchImpl: globalThis.fetch,
          now: Date.now,
        });
  if (bun !== undefined && shopPayments !== undefined) {
    void bun.listenShopChanges(shopPayments.store.signal);
  }
  const shopSpark: ShopSpark =
    walletTransferStore === undefined || sparkViewer === undefined
      ? NO_SHOP_SPARK
      : viewerShopSpark({
          viewer: sparkViewer,
          previousWalletViewer: previousWalletSparkViewer,
          now: Date.now,
        });
  // One instance for the routes and the workers: they share its Spark reads and planned reads.
  const shopPaymentsV2 =
    shopPayments === undefined
      ? undefined
      : new ShopPaymentsV2(
          shopPayments,
          shopSpark,
          bun === undefined
            ? claimedSparkDebts
            : coordinatorSparkDebts({
                sql: bun.client,
                // Invoices of a time when free in-app payments were on still count.
                operatorUrl: freePayments?.operatorUrl ?? DEFAULT_SPARK_OPERATOR_URL,
                fetchImpl: globalThis.fetch,
                now: Date.now,
              }),
        );
  const welcomeSweep: WelcomeSweepSwitch = { enabled: false };
  const fondPaymentFeed = new FondPaymentFeed();
  // Started before the app serves, so a signed payment notice can read the receiving wallet at once.
  const walletTransferWorker =
    walletTransferStore === undefined || walletStore === undefined || sparkViewer === undefined
      ? undefined
      : startWalletTransferWorker({
          viewer: sparkViewer,
          previousWalletViewer: previousWalletSparkViewer,
          transfers: walletTransferStore,
          balances: walletStore,
          auth: authStore,
          funding: appFundingStore,
          gifts: appGiftStore,
          ping: {
            ...(spendPing === undefined ? {} : { spendPing }),
            ...(lnurlServer === undefined ? {} : { lnurlServer }),
            messageStore: forumMessages,
            authStore,
            recoveryShareRequiredFrom: resolveRecoveryShareRequiredFrom(process.env),
            walletTransfers: walletTransferStore,
            roster: rosterStore,
            fxSpot: fxSpotStore,
          },
          now: Date.now,
          onWalletRead: shopSpark.walletRead,
          onTransfer: (accountId, transferId, isPass) => {
            if (payoutSigner === 'fond') {
              void publishWalletRead(
                {
                  feed: fondPaymentFeed,
                  authStore,
                  fondUsername: resolveFondUsername(process.env),
                  observedPayments: walletTransferStore,
                },
                accountId,
                transferId,
                isPass,
              );
            }
            if (shopPaymentsV2 !== undefined) {
              shopSparkTransferSeen(shopPaymentsV2, transferId, isPass).catch((error: unknown) => {
                logEvent('shop.spark.read_failed', errorLogFields(error));
              });
            }
          },
        });
  const app = createApp({
    welcomeSweep,
    ...(shopPayments === undefined ? {} : { shopPayments }),
    ...(shopPaymentsV2 === undefined ? {} : { shopPaymentsV2 }),
    authStore,
    btcUsdRates,
    fiatRates,
    fxSpotStore,
    pushStore,
    posStore,
    invoiceStore: appInvoiceStore,
    ...(welcomeInvoiceReservationStore === undefined ? {} : { welcomeInvoiceReservationStore }),
    env: process.env,
    ...(boot.loginGateStore === undefined ? {} : { loginGateStore: boot.loginGateStore }),
    ...(boot.operatorLoginStore === undefined
      ? {}
      : { operatorLoginStore: boot.operatorLoginStore }),
    messageStore: forumMessages,
    shopIdentityStore: shopIdentities,
    giftStore: appGiftStore,
    ...(boot.translationStore === undefined ? {} : { translationStore: boot.translationStore }),
    ...(boot.conversationTranslationStore === undefined
      ? {}
      : { conversationTranslationStore: boot.conversationTranslationStore }),
    // A memory boot has no KEK; its shop keys use a process-ephemeral one and vanish with the rows.
    ...(nostrKek === undefined
      ? { shopKek: crypto.getRandomValues(new Uint8Array(32)) }
      : { nostrKek }),
    ...(recoveryShareKek === undefined ? {} : { recoveryShareKek }),
    ...(publisher === undefined ? {} : { nostrPublisher: publisher }),
    nostrRetiredKeys: nostrRetiredKeyStore,
    nostrQuerier: querier,
    nostrRelayUrls: resolveZapRelays(process.env),
    ...(contactStore === undefined ? {} : { contactStore }),
    ...(memberHabitStore === undefined ? {} : { memberHabitStore }),
    ...(apiLogStore === undefined ? {} : { apiLogStore }),
    ...(diagnosticStore === undefined ? {} : { diagnosticStore }),
    ...(walletStore === undefined ? {} : { walletStore }),
    ...(walletTransferStore === undefined
      ? {}
      : {
          walletTransferStore,
          walletCounterparties: walletTransferStore,
          tillReceipts: walletTransferStore,
          observedPayments: walletTransferStore,
        }),
    ...(walletTransferWorker === undefined
      ? {}
      : {
          walletReadNow: walletTransferWorker.readNow,
          walletCompareNow: walletTransferWorker.compareNow,
        }),
    fondPaymentFeed,
    walletViewerPublicKey,
    ...(usageStore === undefined ? {} : { usageStore }),
    ...(memberEventStore === undefined ? {} : { memberEventStore }),
    conversationStore,
    notificationStore,
    ...(trustStore === undefined ? {} : { trustStore }),
    fundingStore: appFundingStore,
    rosterStore,
    fondPayoutStore,
    ...(boot.listDbChange === undefined ? {} : { listDbChange: boot.listDbChange }),
    ...(debugDbStore === undefined ? {} : { debugDbStore }),
    ...(bun === undefined ? {} : { mergeDb: bun.mergeDb }),
    vapidPublicKey: vapidPublicKey ?? '',
    postLimiter,
    replyLimiter,
    bannerStore: banners,
    ...(appSparkInvoiceStore === undefined ? {} : { sparkInvoiceStore: appSparkInvoiceStore }),
  });
  Bun.serve({
    fetch: app.fetch,
    hostname: host,
    port,
    idleTimeout: HTTP_IDLE_TIMEOUT_SECONDS,
  });
  console.warn(`21gifts-api listening on ${host}:${port}`);
  const welcomeCatchUp = (): void => {
    void syncWelcomePing({
      ...(spendPing === undefined ? {} : { spendPing }),
      messages: forumMessages,
      auth: authStore,
      ...(giftStore === undefined ? {} : { gifts: giftStore }),
      ...(lnurlServer === undefined ? {} : { lnurlServer }),
      sweep: welcomeSweep,
    });
  };
  welcomeCatchUp();
  // Copies the public production shop pins only when the public base URL is dev.
  await seedDevShopPlaces({
    env: process.env,
    ...(bun === undefined ? {} : { sql: bun.client }),
  });
  const mapPush = resolveMapPush(process.env, globalThis.fetch);
  if (mapPush !== undefined) {
    // Also runs the start-up pass (queueAllShopPlaces) and retries it until it succeeds.
    startOcpOutboxWorker({ identities: shopIdentities, messages: forumMessages, mapPush });
  }
  setInterval(welcomeCatchUp, 15 * 60 * 1000).unref();
  startFxSpotWorker({
    store: fxSpotStore,
    fetchImpl: globalThis.fetch,
    url: resolveFxSpotUrl(process.env),
    now: Date.now,
    onQuote: (quote) => fondPaymentFeed.publishPrice(quote),
  });
  // Always started: ticks send nothing without VAPID, but the hourly sweep
  // still drops subscriptions whose session ended and old outbox rows.
  startPushWorker({ store: pushStore, sender, now: Date.now, authStore }, PUSH_WORKER_INTERVAL_MS);
  const ingestDeps = {
    messages: forumMessages,
    auth: authStore,
    querier,
    fetchImpl: globalThis.fetch,
    now: Date.now,
    env: process.env,
    pushStore,
    postLimiter,
    replyLimiter,
    ...(boot.conversationStore === undefined ? {} : { conversations: boot.conversationStore }),
    ...(boot.notificationStore === undefined ? {} : { notificationStore: boot.notificationStore }),
    ...(spendPing === undefined ? {} : { spendPing }),
    ...(fundingStore === undefined ? {} : { fundingStore }),
    ...(walletTransferStore === undefined ? {} : { walletTransfers: walletTransferStore }),
    roster: rosterStore,
    fxSpot: fxSpotStore,
    fiatRates,
    ...(lnurlServer === undefined ? {} : { lnurlServer }),
  };
  let nostrWorker: { stop: () => void } | undefined;
  if (publisher !== undefined && nostrKek !== undefined && messageStore !== undefined) {
    nostrWorker = startNostrWorker(
      {
        ...ingestDeps,
        kek: nostrKek,
        publisher,
        externalLimiter: new ExternalIngestLimiter(),
        banners,
        shopIdentities,
      },
      WORKER_INTERVAL_MS,
    );
  }
  if (sparkInvoiceStore !== undefined && freePayments !== null) {
    startSparkInvoiceWorker({
      store: sparkInvoiceStore,
      config: freePayments,
      fetchImpl: globalThis.fetch,
      publisher: publisher ?? new WebsocketNostrPublisher(relayPool),
      ingest: zapReceiptIngest(ingestDeps),
      claims: forumMessages,
      transferClaims: sparkTransferClaims,
      notifyPayment: (payment) =>
        notifyPaymentReceived(
          {
            auth: authStore,
            pushStore,
            hasLiveDevice: (accountId) =>
              accountHasLiveSubscription(pushStore, authStore, Date.now(), accountId),
            notifications: notificationStore,
            inboxUnreadCount: inboxUnreadCountFor(conversationStore, authStore),
            now: Date.now,
          },
          payment,
        ),
      now: Date.now,
    });
  } else if (boot.sparkInvoiceStore !== undefined) {
    // The worker prunes on every tick; without it, expired member invoices
    // stored while free in-app payments were on are still deleted.
    startMemberSparkInvoicePrune({ store: boot.sparkInvoiceStore, now: Date.now });
  }
  if (lnurlServer !== undefined) {
    startPosPaidWorker({
      store: posStore,
      lnurlServer,
      ...(sparkInvoiceStore === undefined || freePayments === null
        ? {}
        : { operatorUrl: freePayments.operatorUrl }),
      fetchImpl: globalThis.fetch,
      now: Date.now,
      ...(shopPayments === undefined ? {} : { shop: shopPayments }),
      ...(shopPaymentsV2 === undefined ? {} : { shopV2: shopPaymentsV2 }),
    });
    if (payoutSigner === 'fond') {
      startFondPaidWorker({
        store: fondPayoutStore,
        lnurlServer,
        ...(freePayments === null ? {} : { operatorUrl: freePayments.operatorUrl }),
        transferClaims: sparkTransferClaims,
        fetchImpl: globalThis.fetch,
        now: Date.now,
        fondUsername: resolveFondUsername(process.env),
        onPaid: () => fondPaymentFeed.publish(),
        actions: {
          store: appInvoiceStore,
          authStore,
          messageStore: forumMessages,
          now: Date.now,
          fetchImpl: globalThis.fetch,
          lnurlServer,
          conversationStore,
          fundingStore: appFundingStore,
          ...(walletTransferStore === undefined ? {} : { walletTransfers: walletTransferStore }),
          rosterStore,
          fxSpotStore,
          recoveryShareRequiredFrom: resolveRecoveryShareRequiredFrom(process.env),
          gifts: appGiftStore,
          giftStore: appGiftStore,
          ...(giftRecorder === undefined ? {} : { giftRecorder }),
        },
      });
    }
  }
  const shopEvmEvents = shopPayments === undefined ? undefined : startShopEvmEvents(shopPayments);
  // On stop: end the Nostr worker and close the relay sockets, then let the
  // signal terminate the process as it would without this handler.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      nostrWorker?.stop();
      walletTransferWorker?.stop();
      shopEvmEvents?.stop();
      relayPool.close();
      process.kill(process.pid, signal);
    });
  }
}
/* v8 ignore stop */
