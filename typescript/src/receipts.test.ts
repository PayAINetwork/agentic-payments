import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "./config.js";
import { ConfigError } from "./errors.js";
import { createReceiptSigner, verifyReceipt } from "./receipts.js";
import type { ReceiptConfig } from "./types.js";

const KID = "did:web:api.example.com#receipts-1";
const PAYER = "0x2222222222222222222222222222222222222222";
const PAYMENT = {
  network: "eip155:84532",
  url: "/weather?city=sf",
  payer: PAYER,
  transaction: "0xabc",
};

// Node.js before 24.7, and the type definitions used here, do not have ML-DSA.
const generate = generateKeyPairSync as unknown as (type: string) => {
  publicKey: KeyObject;
  privateKey: KeyObject;
};
let keys: ReturnType<typeof generate> | undefined;
try {
  keys = generate("ml-dsa-65");
} catch {}

const privatePem = (key: KeyObject) => key.export({ type: "pkcs8", format: "pem" }) as string;
const ed25519Pem = privatePem(generateKeyPairSync("ed25519").privateKey);
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function config(overrides: Partial<ReceiptConfig> = {}): ReceiptConfig {
  return { baseUrl: "https://api.example.com", kid: KID, privateKey: ed25519Pem, ...overrides };
}

describe("receipt config", () => {
  const resolve = (receipts?: ReceiptConfig) =>
    resolveConfig({
      payTo: { "eip155:84532": PAYER },
      endpoints: { "GET /weather": { price: "$0.01" } },
      x402: { receipts },
    });

  it("is off by default", async () => {
    expect((await resolve()).x402).not.toHaveProperty("signReceipt");
  });

  const refused: [string, Partial<ReceiptConfig>, RegExp][] = [
    ["a base URL that is not http(s)", { baseUrl: "api.example.com" }, /baseUrl/],
    ["a key id that is not a DID URL", { kid: "key-1" }, /DID URL/],
    [
      "an unreadable key",
      { privateKey: "nope" },
      /Node\.js 24\.7 or later\. Got an unreadable key/,
    ],
    ["a key of another type", {}, /must be an ML-DSA-65 private key.* Got ed25519/],
  ];
  for (const [name, overrides, message] of refused) {
    it(`refuses ${name}`, async () => {
      const error = await resolve(config(overrides)).catch((err) => err);
      expect(error).toBeInstanceOf(ConfigError);
      expect(error.message).toMatch(message);
    });
  }
});

describe.skipIf(!keys)("ML-DSA-65 receipts", () => {
  const { publicKey, privateKey } = keys ?? ({} as NonNullable<typeof keys>);
  const publicPem = () => publicKey.export({ type: "spki", format: "pem" }) as string;
  const issue = (overrides: Partial<ReceiptConfig> = {}, payment = PAYMENT) =>
    createReceiptSigner(config({ privateKey: privatePem(privateKey), ...overrides }))(payment);
  const check = (signature: string, kid = KID) =>
    verifyReceipt({ format: "jws", signature }, { kid, publicKey: publicPem() });
  const signed = (header: object, payload: unknown) => {
    const input = `${encode(header)}.${encode(payload)}`;
    return `${input}.${sign(null, Buffer.from(input), privateKey).toString("base64url")}`;
  };

  it("verifies with a PEM or JWK public key", () => {
    const receipt = issue();
    const payload = check(receipt.signature);
    expect(payload).toEqual({
      issuedAt: expect.any(Number),
      network: "eip155:84532",
      payer: PAYER,
      resourceUrl: "https://api.example.com/weather?city=sf",
      version: 1,
    });
    expect(Math.abs(payload.issuedAt - Date.now() / 1000)).toBeLessThan(5);
    // Canonical JSON: sorted keys
    expect(Object.keys(payload)).toEqual(Object.keys(payload).sort());
    const jwk = publicKey.export({ format: "jwk" });
    expect(verifyReceipt(receipt, { kid: KID, publicKey: jwk })).toEqual(payload);
  });

  it("names the transaction only when asked to", () => {
    expect(check(issue({ includeTransaction: true }).signature).transaction).toBe("0xabc");
  });

  it("builds the resource URL from baseUrl, never from the request's host", () => {
    const resourceUrl = (baseUrl: string, url: string) =>
      check(issue({ baseUrl }, { ...PAYMENT, url }).signature).resourceUrl;
    const base = "https://api.example.com";
    expect(resourceUrl(`${base}/v1/`, "/weather")).toBe(`${base}/v1/weather`);
    expect(resourceUrl(base, "http://evil.test/weather")).toBe(`${base}/weather`);
    expect(resourceUrl(base, "//evil.test/weather")).toBe(`${base}//evil.test/weather`);
    expect(resourceUrl(base, ".evil.test/weather")).toBe(`${base}/.evil.test/weather`);
  });

  it("refuses a tampered receipt", () => {
    const { signature } = issue();
    const [header, , mac] = signature.split(".");
    const changed = encode({ ...check(signature), payer: "0xsomeoneelse" });
    expect(() => check(`${header}.${changed}.${mac}`)).toThrow("wrong signature");
    expect(() => check(signature.slice(0, -4))).toThrow("wrong signature");
    expect(() => check(`${signature}=`)).toThrow("not base64url");
  });

  it("refuses another key or key id", () => {
    const receipt = issue();
    const other = generate("ml-dsa-65").publicKey.export({ format: "jwk" });
    expect(() => verifyReceipt(receipt, { kid: KID, publicKey: other })).toThrow("wrong signature");
    expect(() => check(receipt.signature, "did:web:other.example#key")).toThrow("unknown key id");
  });

  it("checks the header and content, not only the signature", () => {
    const alg = "ML-DSA-65";
    const claims = check(issue().signature);
    const jwk = publicKey.export({ format: "jwk" });
    expect(check(signed({ alg, kid: KID, jwk }, claims))).toEqual(claims);
    for (const header of [
      { alg: "none", kid: KID },
      { alg: "ML-DSA-44", kid: KID },
      { alg },
      { alg, kid: KID, crit: ["x"] },
      { alg, kid: KID, jwk: generate("ml-dsa-65").publicKey.export({ format: "jwk" }) },
      { alg, kid: KID, jwk: privateKey.export({ format: "jwk" }) },
    ]) {
      expect(() => check(signed(header, claims))).toThrow("Invalid receipt");
    }
    for (const payload of [[], { ...claims, version: 2 }, { ...claims, payer: undefined }]) {
      expect(() => check(signed({ alg, kid: KID }, payload))).toThrow("Invalid receipt");
    }
    for (const receipt of [undefined, {}, { format: "eip712", signature: "a.b.c" }]) {
      expect(() => verifyReceipt(receipt, { kid: KID, publicKey: publicPem() })).toThrow(
        "not a compact JWS",
      );
    }
  });
});
