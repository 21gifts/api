/**
 * A passkey without a browser: the answers an authenticator gives to the
 * WebAuthn ceremonies of the api on RP `localhost`.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

const RP_ID_HASH = createHash('sha256').update('localhost').digest();
const PRESENT_AND_VERIFIED = 0x05;
const ATTESTED = 0x40;

// CBOR: only what a `none` attestation needs.
type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

function cborHead(major: number, length: number): number[] {
  if (length < 24) {
    return [(major << 5) | length];
  }
  if (length < 256) {
    return [(major << 5) | 24, length];
  }
  return [(major << 5) | 25, (length >> 8) & 0xff, length & 0xff];
}

function cbor(value: Cbor): number[] {
  if (typeof value === 'number') {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    return [...cborHead(3, bytes.length), ...bytes];
  }
  if (value instanceof Uint8Array) {
    return [...cborHead(2, value.length), ...value];
  }
  const out = cborHead(5, value.size);
  for (const [key, entry] of value) {
    out.push(...cbor(key), ...cbor(entry));
  }
  return out;
}

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

/** One ES256 credential of RP `localhost`. */
export class TestPasskey {
  readonly #id = randomBytes(32);
  readonly #privateKey: KeyObject;
  readonly #cose: Map<Cbor, Cbor>;

  /**
   * Makes a new key pair.
   *
   * @param origin - Origin the ceremonies name as theirs.
   */
  constructor(private readonly origin: string) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    this.#privateKey = privateKey;
    this.#cose = new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(String(jwk.x), 'base64url'))],
      [-3, new Uint8Array(Buffer.from(String(jwk.y), 'base64url'))],
    ]);
  }

  /** Credential id as WebAuthn JSON names it. */
  get id(): string {
    return b64url(this.#id);
  }

  /**
   * The answer to a registration.
   *
   * @param challenge - Challenge of the creation options.
   * @returns The credential as JSON, with a `none` attestation.
   */
  attest(challenge: string): Record<string, unknown> {
    const authData = new Uint8Array([
      ...RP_ID_HASH,
      PRESENT_AND_VERIFIED | ATTESTED,
      ...new Uint8Array(4), // Signature counter.
      ...new Uint8Array(16), // AAGUID.
      (this.#id.length >> 8) & 0xff,
      this.#id.length & 0xff,
      ...this.#id,
      ...cbor(this.#cose),
    ]);
    const attestationObject = new Uint8Array(
      cbor(
        new Map<Cbor, Cbor>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData],
        ]),
      ),
    );
    return this.#credential({
      clientDataJSON: b64url(this.#clientData('webauthn.create', challenge)),
      attestationObject: b64url(attestationObject),
      transports: ['internal'],
    });
  }

  /**
   * The answer to a sign-in.
   *
   * @param challenge - Challenge of the request options.
   * @returns The credential as JSON, with the signature.
   */
  assert(challenge: string): Record<string, unknown> {
    const clientData = this.#clientData('webauthn.get', challenge);
    const authData = Buffer.from([...RP_ID_HASH, PRESENT_AND_VERIFIED, 0, 0, 0, 0]);
    const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
    return this.#credential({
      clientDataJSON: b64url(clientData),
      authenticatorData: b64url(authData),
      signature: b64url(sign('sha256', signed, this.#privateKey)),
    });
  }

  #clientData(type: string, challenge: string): Buffer {
    return Buffer.from(
      JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }),
    );
  }

  #credential(response: Record<string, unknown>): Record<string, unknown> {
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response,
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }
}
