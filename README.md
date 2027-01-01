# PayAI Agent Payments SDK

One integration, every machine-payment protocol.

The PayAI Agent Payments SDK is a dual-protocol middleware that lets your HTTP endpoints accept both [**x402**](https://x402.org) and [**MPP**](https://paymentauth.org) payments through a single line of configuration. Drop the middleware in front of any route, set a price, and any x402 or MPP client can pay.

## Repo layout

This is the monorepo hosting all language SDKs and related tooling. **TypeScript is the only language that ships today** — Python and Go scaffolding exists but is empty.

```
agentic-payments/
├── typescript/          ← @payai/agentic-payments · Express middleware (shipping)
├── examples/typescript/ ← runnable example servers + payment clients + smoke tests
├── python/              ← placeholder
├── go/                  ← placeholder
└── README.md            ← this file
```

## Quick start (TypeScript)

```ts
import express from "express";
import { agentPayments } from "@payai/agentic-payments/express";

const app = express();

app.use(
  agentPayments({
    // Accept payments on every supported EVM chain and every Solana network
    // with a single wallet per family. Replace with your own addresses.
    payTo: {
      evm: "0xYourEvmWallet",
      solana: "ExamP1eWaLLet1111111111111111111111111111111",
    },
    endpoints: {
      "GET /weather": { price: "$0.01", description: "Current weather" },
    },
    // Default is testnet / no real funds. Set `live: true` to accept real payments.
  }),
);

app.get("/weather", (_req, res) => {
  res.json({ city: "San Francisco", temperature: 60 });
});

app.listen(4000);
```

Unauthenticated requests get a `402 Payment Required` with **both** protocol challenges in the response headers — x402 clients see `PAYMENT-REQUIRED`, MPP clients see `WWW-Authenticate: Payment ...`. Either one settles the same endpoint.

## Try it end-to-end

The [`examples/typescript/`](examples/typescript/) directory is an npm workspace with copy-pasteable example servers and a smoke-test harness that spins each one up and asserts the 402 shape.

```bash
cd examples/typescript
npm install
npm start --workspace 01-basic-express   # starts on :4000
```

Each example folder is a full, self-contained project — clone any one out of this repo and `npm install && npm start` works standalone. Copy `.env.example` to `.env` and fill in your keys.

**Decode the 402 challenges:**

```bash
cd examples/typescript/01-basic-express
./inspect-402.sh
```

The script walks through the 402 in four steps, decoding the base64 `PAYMENT-REQUIRED` header and the base64url-wrapped MPP `request=` parameter so you can read exactly which (asset × network × amount) combinations the server is accepting.

**Make a real payment against a running server:**

```bash
cd examples/typescript

# x402 — signs and settles on EVM or Solana (set EVM_PRIVATE_KEY or SVM_PRIVATE_KEY)
NETWORK=solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1 SVM_PRIVATE_KEY=<base58> npm run pay:x402

# MPP — pays on Tempo testnet (set EVM_PRIVATE_KEY)
EVM_PRIVATE_KEY=0x... npm run pay:mpp

# No signing — just verifies the server returns a well-formed 402
npm run probe
```

See [`examples/typescript/.env.example`](examples/typescript/.env.example) for all supported env vars.

## Examples

| # | Demonstrates |
|---|---|
| [01 · basic-express](examples/typescript/01-basic-express) | Minimum viable config using the `{ evm, solana }` `payTo` shorthand — one wallet per family, every supported chain enabled |
| [02 · multi-asset](examples/typescript/02-multi-asset) | Uniform pricing across tokens + per-asset price records |
| [03 · cross-chain](examples/typescript/03-cross-chain) | Explicit CAIP-2 `payTo` when you need per-chain control the shorthand can't express |
| [04 · dynamic-pricing](examples/typescript/04-dynamic-pricing) | `price(ctx)` and `payTo(ctx)` functions (tiering, marketplace per-seller recipients) |
| [05 · hooks](examples/typescript/05-hooks) | All four lifecycle hooks: `onRequest`, `onPaymentVerified`, `onPaymentSettled`, `onPaymentFailed` |
| [06 · colosseum-demo](examples/typescript/06-colosseum-demo) | CASH + USDC + pathUSD across Solana and all EVM chains; hooks log each payment to stdout |
| [99 · validation-errors](examples/typescript/99-validation-errors) | Shows how a config-time `ConfigError` surfaces (non-ASCII description with MPP enabled) |

## Feature highlights

- **Dual protocol in one middleware** — no separate code paths for x402 vs. MPP; the SDK picks the right adapter based on the client's request headers.
- **Built-in asset registry** — `assets: ["USDC"]` covers the preconfigured Base, BNB Smart Chain, Avalanche, Polygon, Sei, X Layer, SKALE and Solana deployments. Each entry carries its own address, decimals and transfer method. Available testnet assets are listed in `typescript/src/assets.ts`. `assets: ["CASH"]` resolves Phantom's CASH stablecoin on Solana.
- **Per-family `payTo` shorthand** — write `payTo: { evm, solana }` and the SDK spreads each address across every supported network in its family, using mainnet or testnet chains based on the `live` flag.
- **Safe-by-default `live` flag** — defaults to `false` (testnet, no real funds). Real payments require explicit `live: true` opt-in, matching Stripe's `livemode` convention.
- **Dynamic price and payTo** — both can be functions of the request, so marketplaces, tiered APIs, and multi-tenant deployments work out of the box.
- **Lifecycle hooks** — `onRequest` can grant free access (internal keys, auth tokens), `onPaymentVerified` can reject after verification, `onPaymentSettled`/`onPaymentFailed` give you observability.
- **Response buffering for x402** — the middleware buffers `writeHead`/`write`/`end`/`flushHeaders` while the handler runs, so settlement happens only after a successful response (≥400s skip settlement). Same pattern as the reference `@x402/core/express` middleware.
- **Auto-managed MPP secret** — if you don't provide one, the SDK generates a 32-byte HMAC key and persists it to `.payai/mpp-secret` (`mode 0o600`), alongside an auto-written `.payai/.gitignore` so it can't be committed.

## Signed receipts (x402)

Off by default. With `x402.receipts` set, each settled x402 payment returns a receipt signed by your server, which the buyer can keep and check later without calling you.

```ts
agentPayments({
  // payTo, endpoints, ...
  x402: {
    receipts: {
      baseUrl: "https://api.example.com", // public URL of this API
      kid: "did:web:api.example.com#receipts-1", // where buyers find the public key
      privateKey: process.env.RECEIPT_PRIVATE_KEY!, // ML-DSA-65, PEM; not your wallet key
      // includeTransaction: true, // default false, for privacy
    },
  },
});
```

The receipt follows the JWS format of the x402 [`offer-receipt` extension](https://github.com/x402-foundation/x402/blob/main/specs/extensions/extension-offer-and-receipt.md) and sits in `PAYMENT-RESPONSE` under `extensions["offer-receipt"].info.receipt`. It names the paid URL with its query string, the network, the payer and the time. It is signed with ML-DSA-65, a post-quantum signature that the extension [does not list yet](https://github.com/x402-foundation/x402/pull/4599), so buyers need a verifier that knows it, such as the one below.

Before turning it on:

- Signing and verifying need **Node.js 24.7 or later**. On an older version, every request through the middleware fails with a `ConfigError`, before any payment is taken.
- `PAYMENT-RESPONSE` grows to about **7 KB**. A reverse proxy with a smaller header buffer can answer 502 after the payment has settled. For nginx, set `proxy_buffer_size 16k;` and `proxy_buffers 8 16k;`.
- MPP payments are not affected. They keep the `Payment-Receipt` header that MPP defines.

Create a key, and publish the public part (last line of the output) in the DID document that `kid` points to:

```bash
node -e 'const k = crypto.generateKeyPairSync("ml-dsa-65"); console.log(k.privateKey.export({ type: "pkcs8", format: "pem" }) + JSON.stringify(k.publicKey.export({ format: "jwk" })))'
```

A buyer checks the receipt like this:

```js
import { decodePaymentResponseHeader } from "@x402/core/http";
import { verifyReceipt } from "@payai/agentic-payments/receipts";

const settlement = decodePaymentResponseHeader(response.headers.get("PAYMENT-RESPONSE"));
const { receipt } = settlement.extensions["offer-receipt"].info;

// Throws unless this server's key signed the receipt. Take the key from a
// source you trust for the server, never from the receipt.
const paid = verifyReceipt(receipt, { kid: "did:web:api.example.com#receipts-1", publicKey });

// Then compare it with your own payment.
if (paid.resourceUrl !== requestedUrl || paid.payer !== myAddress) {
  throw new Error("Receipt is for another payment");
}
```

## BNB Smart Chain (BSC)

BSC mainnet (`eip155:56`) supports x402 v2 `exact` payments using Permit2. Both Binance-Peg USDC (`0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d`) and USDT (`0x55d398326f99059fF775485246999027B3197955`) have **18 decimals**. They are distinct from native USDC on other networks. Select `networks: ["eip155:56"]`, `live: true`, and `assets: ["USDC", "USDT"]` with your EVM `payTo` address.

The payer needs BNB for the initial token approval to Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`). After approval, PayAI pays settlement gas. A merchant API key does not sponsor that approval. BSC `upto` and batch payments are not advertised by this SDK. Do not reuse mainnet token addresses on BSC testnet (`eip155:97`); configure a separately deployed test token explicitly.

[Supported networks and token setup](https://docs.payai.network/x402/supported-networks#bnb-smart-chain) and the live [`/supported`](https://facilitator.payai.network/supported) response describe facilitator availability. SDK defaults can be a subset of that list; check your installed SDK version.

## Development

From the repo root:

```bash
cd typescript
npm install
npm test          # 100 unit tests (utils, config, x402, mpp adapters)
npm run typecheck
npm run build     # tsup → dist/
```

Smoke tests (spins up each example, asserts 402 + amount + chainId):

```bash
cd examples/typescript
npm install
npm run smoke
```

## Design docs

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — request flow, adapter contracts, response-buffering rationale, asset model, security properties. Start here if you're contributing.
- [`typescript/src/protocols/types.ts`](typescript/src/protocols/types.ts) — the `ProtocolAdapter` interface adapters implement.

## External references

- **x402 spec** — https://x402.org (see especially https://github.com/x402-foundation/x402)
- **MPP spec** — https://paymentauth.org (draft-httpauth-payment-00 and sibling intent specs)
- **mppx (MPP TypeScript SDK)** — https://github.com/wevm/mppx

## License

MIT. See individual package licenses for details.
