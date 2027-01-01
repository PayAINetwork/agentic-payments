import {
  createPrivateKey,
  createPublicKey,
  type JsonWebKey,
  type KeyObject,
  sign,
  verify,
} from "node:crypto";
import { ConfigError } from "./errors.js";
import type { ReceiptConfig } from "./types.js";

/**
 * Signed receipts in the JWS format of the x402 `offer-receipt` extension,
 * with the post-quantum signature algorithm ML-DSA-65 (FIPS 204, RFC 9964).
 * This file only needs `node:crypto`, so a buyer can import
 * `@payai/agentic-payments/receipts` without loading the server SDK.
 */
const ALGORITHM = "ML-DSA-65";

export interface ReceiptPayload {
  version: 1;
  /** CAIP-2 network id, e.g. `eip155:8453` */
  network: string;
  /** Absolute URL that was paid for, query string included */
  resourceUrl: string;
  payer: string;
  /** Unix time in seconds */
  issuedAt: number;
  /** Only present when the server sets `includeTransaction` */
  transaction?: string;
}

export interface SignedReceipt {
  format: "jws";
  /** JWS compact serialization: `header.payload.signature` */
  signature: string;
}

export type ReceiptSigner = (payment: {
  network: string;
  /** Request URL as the server saw it, normally a path with its query string */
  url: string;
  payer: string;
  transaction?: string;
}) => SignedReceipt;

/** Read the key once, so a wrong key or an old Node.js fails before any payment. */
export function createReceiptSigner(config: ReceiptConfig): ReceiptSigner {
  const baseUrl = parseBaseUrl(config.baseUrl);
  if (!config.kid?.startsWith("did:")) {
    throw new ConfigError('x402.receipts.kid must be a DID URL, e.g. "did:web:example.com#key-1".');
  }

  const key = readPrivateKey(config.privateKey);
  const header = encodeJson({ alg: ALGORITHM, kid: config.kid });

  return ({ network, url, payer, transaction }) => {
    // Absolute-form request targets carry a client-chosen host: keep the path only.
    const path = url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, "");
    // The extension requires canonical JSON (RFC 8785): keep these keys sorted.
    const payload = encodeJson({
      issuedAt: Math.floor(Date.now() / 1000),
      network,
      payer,
      resourceUrl: baseUrl + (path.startsWith("/") ? path : `/${path}`),
      transaction: (config.includeTransaction && transaction) || undefined,
      version: 1,
    });
    const signature = sign(null, Buffer.from(`${header}.${payload}`), key);
    return { format: "jws", signature: `${header}.${payload}.${signature.toString("base64url")}` };
  };
}

/**
 * Check a receipt's signature and return its content. Throws unless the
 * receipt was signed by `publicKey` under `kid`. Get both from a source you
 * trust for this server, never from the receipt itself, and compare
 * `resourceUrl`, `payer` and `issuedAt` with your own payment afterwards.
 */
export function verifyReceipt(
  receipt: unknown,
  options: { kid: string; publicKey: string | JsonWebKey },
): ReceiptPayload {
  const { kid, publicKey } = options;
  const key =
    typeof publicKey === "string"
      ? createPublicKey(publicKey)
      : createPublicKey({ key: publicKey, format: "jwk" });
  if (!isMlDsa65(key)) throw new Error(`publicKey must be an ${ALGORITHM} key`);

  const { format, signature: jws } = (receipt ?? {}) as Partial<SignedReceipt>;
  const parts = format === "jws" && typeof jws === "string" ? jws.split(".") : [];
  if (parts.length !== 3) throw new Error("Invalid receipt: not a compact JWS");
  const [header, payload, signature] = parts.map(decodeBase64url);

  const { alg, kid: signedKid, jwk, crit } = parseObject(header);
  if (alg !== ALGORITHM || crit !== undefined) {
    throw new Error("Invalid receipt: unsupported signature");
  }
  if (signedKid !== kid) throw new Error("Invalid receipt: unknown key id");
  if (jwk !== undefined && !isSameKey(jwk, key)) {
    throw new Error("Invalid receipt: embedded key does not match");
  }
  if (!verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), key, signature)) {
    throw new Error("Invalid receipt: wrong signature");
  }

  const claims = parseObject(payload);
  if (
    claims.version !== 1 ||
    typeof claims.network !== "string" ||
    typeof claims.resourceUrl !== "string" ||
    typeof claims.payer !== "string" ||
    !Number.isSafeInteger(claims.issuedAt) ||
    (claims.transaction !== undefined && typeof claims.transaction !== "string")
  ) {
    throw new Error("Invalid receipt: unexpected content");
  }
  return claims as unknown as ReceiptPayload;
}

function parseBaseUrl(value: string): string {
  try {
    const { origin, pathname, protocol } = new URL(value);
    if (/^https?:$/.test(protocol)) return origin + pathname.replace(/\/+$/, "");
  } catch {}
  throw new ConfigError(
    'x402.receipts.baseUrl must be the public URL of this API, e.g. "https://api.example.com".',
  );
}

function readPrivateKey(pem: string): KeyObject {
  let key: KeyObject | undefined;
  try {
    key = createPrivateKey(pem);
  } catch {}
  if (key && isMlDsa65(key)) return key;
  // Older Node.js versions either fail to read the key or cannot name its type.
  throw new ConfigError(
    `x402.receipts.privateKey must be an ${ALGORITHM} private key in PEM format, which needs ` +
      `Node.js 24.7 or later. Got ${key?.asymmetricKeyType ?? "an unreadable key"} on ${process.version}.`,
  );
}

function isMlDsa65(key: KeyObject): boolean {
  // Newer than the type definitions of the supported Node.js versions
  return (key.asymmetricKeyType as string | undefined) === "ml-dsa-65";
}

function isSameKey(jwk: unknown, key: KeyObject): boolean {
  const { kty, alg, pub, priv } = (jwk ?? {}) as Record<string, unknown>;
  const own = key.export({ format: "jwk" }) as Record<string, unknown>;
  return kty === own.kty && alg === own.alg && pub === own.pub && priv === undefined;
}

function encodeJson(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function decodeBase64url(text: string): Buffer {
  const bytes = Buffer.from(text, "base64url");
  // Buffer skips invalid characters, so one receipt could have many spellings
  if (bytes.toString("base64url") !== text) throw new Error("Invalid receipt: not base64url");
  return bytes;
}

function parseObject(bytes: Buffer): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf-8"));
  } catch {}
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid receipt: not JSON");
  }
  return value as Record<string, unknown>;
}
