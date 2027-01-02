/**
 * A wallet that speaks OpenCryptoPay v2 (`docs/shop-stablecoin-payment.md`,
 * OpenCryptoPay v2): it scans the sticker with `version=2`, asks for the
 * details of the method and asset the payer chose, pays them, reports the
 * payment to the proof URL of the details, and reads their status URL. It
 * takes every address from the answers and builds none itself.
 */

import {
  parseOpenCryptoPayLink,
  withQuery,
  type WalletHttp,
  type WalletResponse,
} from './tether-client';

/** One method of the pay request. */
export interface V2Method {
  method: string;
  available: boolean;
  proofKinds: string[];
  assets: Array<{ asset: string; amount?: string }>;
}

/** The pay request of an open payment. */
export interface V2PayRequest {
  version: number;
  id: string;
  callback: string;
  metadata: string;
  minSendable: number;
  maxSendable: number;
  quote: { id: string; expiration: string; payment: string };
  requestedAmount: { asset: string; amount: string };
  methods: V2Method[];
}

/** Transaction details. */
export interface V2Details {
  version: number;
  quote: string;
  method: string;
  asset: string;
  amount: string;
  expiryDate: string;
  statusUrl: string;
  proof: { url: string; accepts: string[] } | null;
  pr?: string;
  uri?: string;
}

/** The error body. */
export interface V2Error {
  version: number;
  status: 'ERROR';
  code: string;
  reason: string;
  field?: string;
  retryAfter?: number;
}

/** Longest answer of the scan, the callback, and the proof. */
const TIMEOUT_MS = 20_000;
/** A held status request answers after at most 25 s. */
const STATUS_TIMEOUT_MS = 30_000;
/** How often a pending proof is repeated before the wallet gives up. */
const PROOF_ATTEMPTS = 12;

/** The wallet. */
export class V2Wallet {
  /**
   * @param http - The wallet's HTTP (GET with a timeout).
   */
  constructor(private readonly http: WalletHttp) {}

  /**
   * GET the pay link of a sticker.
   *
   * @param sticker - QR text.
   * @param params - Query keys beside `version`.
   * @returns The answer.
   * @throws Error when the text is no OpenCryptoPay link.
   */
  scan(sticker: string, params: Readonly<Record<string, string>> = {}): Promise<WalletResponse> {
    const link = parseOpenCryptoPayLink(sticker);
    if (link === null) {
      throw new Error('not an OpenCryptoPay link');
    }
    return this.http.get(withQuery(link.url, { version: '2', ...params }), TIMEOUT_MS);
  }

  /**
   * GET the transaction details of a method and asset.
   *
   * @param request - The pay request.
   * @param method - Method the payer chose.
   * @param asset - Asset the payer chose.
   * @returns The answer.
   */
  details(request: V2PayRequest, method: string, asset: string): Promise<WalletResponse> {
    return this.http.get(
      withQuery(request.callback, { version: '2', quote: request.quote.id, method, asset }),
      TIMEOUT_MS,
    );
  }

  /**
   * Report a payment once.
   *
   * @param details - The details that were paid.
   * @param proof - `tx`, `hex`, or `userOp` with its value.
   * @returns The answer.
   * @throws Error when the details take no proof.
   */
  prove(details: V2Details, proof: Readonly<Record<string, string>>): Promise<WalletResponse> {
    if (details.proof === null) {
      throw new Error(`${details.method} takes no proof`);
    }
    const { quote, method, asset } = details;
    return this.http.get(
      withQuery(details.proof.url, { quote, method, asset, ...proof }),
      TIMEOUT_MS,
    );
  }

  /**
   * Report a payment and repeat it while it is being confirmed.
   *
   * @param details - The details that were paid.
   * @param proof - `tx`, `hex`, or `userOp` with its value.
   * @returns The first answer that is not HTTP 5xx, or the last one.
   */
  async proveUntilDecided(
    details: V2Details,
    proof: Readonly<Record<string, string>>,
  ): Promise<WalletResponse> {
    for (let attempt = 1; ; attempt += 1) {
      const answer = await this.prove(details, proof);
      if (answer.status < 500 || attempt === PROOF_ATTEMPTS) {
        return answer;
      }
      const { retryAfter } = answer.body as V2Error;
      await new Promise((resolve) => setTimeout(resolve, (retryAfter ?? 2) * 1000));
    }
  }

  /**
   * GET the status of the payment, held while it is pending.
   *
   * @param details - Details of the payment.
   * @param wait - Longest hold in seconds.
   * @returns The answer.
   */
  status(details: V2Details, wait = 0): Promise<WalletResponse> {
    return this.http.get(withQuery(details.statusUrl, { wait: String(wait) }), STATUS_TIMEOUT_MS);
  }
}
