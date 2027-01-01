# Architecture

This document describes how the TypeScript SDK handles a payment-gated HTTP request end-to-end. It's aimed at contributors — if you're integrating the SDK into your server, the root [README](README.md) and per-example READMEs are the right starting points.

## Request flow

```
 ┌──────────────┐
 │ HTTP request │
 └──────┬───────┘
        │
        ▼
 ┌────────────────────────────────────────────────────────┐
 │ express middleware (middleware/express.ts)             │
 │  1. Build RequestContext from req                      │
 │  2. Delegate to AgentPayments.processRequest(ctx)      │
 └──────┬─────────────────────────────────────────────────┘
        │
        ▼
 ┌────────────────────────────────────────────────────────┐
 │ AgentPayments.processRequest (agent-payments.ts)       │
 │                                                        │
 │  a. Lazy init — resolveConfig() on first request       │
 │  b. matchEndpoint(method, path, endpoints)             │
 │        └─ no match → { passthrough }                   │
 │  c. onRequest hook                                     │
 │        └─ { grant: true } → { passthrough }            │
 │  d. resolve dynamic price, assets, payTo, networks     │
 │  e. detectProtocol(headers)                            │
 │        └─ no header → 402 + challenge from adapters    │
 │  f. adapter.verifyAndSettle(headerValue, ctx)          │
 │        └─ fail → onPaymentFailed, 402                  │
 │  g. onPaymentVerified hook                             │
 │        └─ { reject } → 402                             │
 │  h. wrap settleAndReceipt to fire Settled/Failed hooks │
 │  i. return ProcessResult200                            │
 └──────┬─────────────────────────────────────────────────┘
        │  ProcessResult200
        ▼
 ┌────────────────────────────────────────────────────────┐
 │ express middleware — runWithSettlement                 │
 │  1. Buffer res.writeHead / write / end / flushHeaders  │
 │  2. next()  — downstream handler runs                  │
 │  3. On res.end:                                        │
 │       · status < 400 → settleAndReceipt(response),     │
 │                        copy receipt headers onto res,  │
 │                        replay buffered calls           │
 │       · status ≥ 400 → skip settlement, replay as-is   │
 │       · settlement throws → drop buffer, 402 error     │
 └────────────────────────────────────────────────────────┘
```

## Key components

### Core class — `AgentPayments` (`src/agent-payments.ts`)

Framework-agnostic. `processRequest(ctx)` returns one of three shapes:

- `{ status: "passthrough" }` — route not protected, or a hook granted free access.
- `{ status: 402, headers }` — client didn't pay or paid incorrectly; headers contain the protocol challenges.
- `{ status: 200, protocol, payment, settleAndReceipt }` — payment verified, handler may run. Caller invokes `settleAndReceipt(response)` once the handler has produced a successful response.

### Protocol adapters (`src/protocols/*.ts`)

Both adapters implement the same shape from `protocols/types.ts`:

```ts
interface ProtocolAdapter {
  generateChallenge(ctx: ChallengeContext): Promise<Record<string, string>>;
  verifyAndSettle(
    headerValue: string,
    ctx: ChallengeContext,
  ): Promise<ProcessResult200 | ProcessResult402>;
}
```

**x402 adapter** (`protocols/x402.ts`) wraps `@x402/core/http`. Settlement is **deferred** — `verifyAndSettle` only verifies the payment signature with the facilitator; the returned `settleAndReceipt` function calls `facilitator.settle` later, after the handler runs successfully. This lets the server avoid settling payments for responses that ultimately error.

The adapter filters `ctx.networks` against `config.supportedNetworks` before emitting any `accepts` entries. This constrains advertised networks to the configured allowlist; operators must keep that list aligned with their facilitator's live `/supported` response.

EIP-3009 `accepts` entries include `extra: { name, version }` sourced from the per-network asset metadata. Permit2 entries use `extra: { assetTransferMethod: "permit2" }` instead. BNB Smart Chain (BSC, chains 56 and 97) is restricted to exact Permit2 payments; up-to and batch entries are omitted.

With `x402.receipts` configured, `settleAndReceipt` also signs a receipt (`src/receipts.ts`) after the facilitator reports success and adds it to `PAYMENT-RESPONSE` as the x402 `offer-receipt` extension. The payment has settled at that point, so a signing error is logged and the response is still delivered. The signed URL starts with the configured `baseUrl`, because the request's host is chosen by the client.

**MPP adapter** (`protocols/mpp.ts`) wraps `mppx/server`. Tempo payments settle on-chain **before** the client sends the credential, so `verifyAndSettle` performs the full verification path (HMAC check, expiry, on-chain transaction check via mppx's `compose()(req)`) and the returned `settleAndReceipt` simply attaches the `Payment-Receipt` header — no additional network call needed.

The adapter parses `chainId` explicitly from the CAIP-2 network identifier (`eip155:42431` → `42431`) and passes it to mppx per-request; without this, mppx's internal client resolution would fall back to Tempo mainnet even when `live: false`.

### Configuration resolution (`src/config.ts`)

`resolveConfig(config)` normalizes a user-facing `AgentPaymentsConfig` into a `ResolvedConfig` that adapters consume. Responsibilities:

- Mode detection (managed via `apiKey` vs. manual via `payTo`).
- **Env flag** — `config.live` (boolean, defaults to `false`) is the public API. Internally `resolveConfig` flips polarity to a `testnet` local variable that the rest of the code uses; the flip happens once at the config boundary. Defaulting to testnet keeps local dev safe — no real payments without explicit `live: true`.
- Network inference — `payTo` values expand across every supported network in their family:
  - Bare EVM string (`"0x..."`) or `{ evm }` shorthand → all EVM chains.
  - Bare Solana string or `{ solana }` shorthand → all Solana networks.
  - `{ evm, solana }` shorthand → both families.
  - CAIP-2 record (e.g. `{ "eip155:8453": "0x..." }`) → verbatim, no expansion.
- Protocol inference — enables MPP only when a Tempo network is present.
- Asset registry merging — built-in `USDC`/`USDT`/`pathUSD` plus any user-provided `CustomAssetDef` entries.
- x402 `supportedNetworks` default — every PayAI-facilitator-supported chain for the environment.
- MPP HMAC secret resolution — config → `MPP_SECRET_KEY` env var → persisted `.payai/mpp-secret` → auto-generate (with `.payai/.gitignore` written first).
- ASCII validation on endpoint descriptions when MPP is active (the MPP spec doesn't pin on-wire encoding for non-ASCII header params).

### Express middleware + response buffering (`src/middleware/express.ts`)

For x402, the SDK must run the handler, then settle only if the handler succeeded. The handler may call `res.writeHead`/`write`/`end`/`flushHeaders` synchronously, so the middleware swaps those methods with no-op buffers that record their arguments as `[methodName, args]` tuples. Once `res.end` fires, the middleware:

1. If `res.statusCode >= 400` — restore the originals and replay every buffered call verbatim. No settlement.
2. Otherwise — reconstruct a WHATWG `Response`, call `result.settleAndReceipt(response)`, copy any new headers onto `res` via `res.setHeader`, restore the originals, replay.
3. If settlement throws — drop the buffered content entirely and send `402` with the settlement error. Paid-for content is never leaked without successful settlement.

This mirrors the pattern used by `@x402/core/express`. See [`@x402/core/express/src/index.ts`](https://github.com/x402-foundation/x402/blob/main/typescript/packages/http/express/src/index.ts) for the reference implementation.

### Lifecycle hooks (`src/agent-payments.ts`)

Four hooks, each wrapped in `runHook` which swallows errors silently (hooks are advisory; they must never break the payment flow):

| Hook | Fires | Can modify flow? |
|------|-------|------------------|
| `onRequest` | Before payment is checked | Yes — `{ grant: true }` short-circuits to passthrough |
| `onPaymentVerified` | After verify, before handler | Yes — `{ reject: true, reason }` forces a 402 |
| `onPaymentSettled` | After settlement succeeds | No — informational |
| `onPaymentFailed` | Verification OR settlement fails | No — informational |

`onPaymentFailed` is wired at both call sites: verification failure fires it synchronously in `processRequest`; settlement failure fires it inside the wrapped `settleAndReceipt` so it works transparently for every framework middleware.

## Asset model

A `CustomAssetDef` has one `name` (the developer-facing symbol, e.g. `"USDC"`) and a `Record<string, AssetNetworkInfo>` of per-network deployments. Each `AssetNetworkInfo` carries:

- `address` — contract address on that network
- `decimals` — required, single source of truth (no top-level fallback)
- `eip712Name` — optional, defaults to the asset's `name`
- `eip712Version` — optional, defaults to `"2"`
- `assetTransferMethod` — optional, `"eip3009"` or `"permit2"` for EVM payment construction

This shape lets a built-in `USDC` entry cover its configured networks, including different domain names or token decimals. Binance-Peg USDC and USDT on BSC use 18 decimals and Permit2. The registry is a curated subset of facilitator capabilities, not a guarantee of every live network or token. Developers can use built-in assets on listed networks or provide explicit custom asset metadata; BSC testnet requires its own token deployment and network configuration.

## PayTo shapes

`payTo` accepts four developer-facing shapes, all normalized to a CAIP-2 record internally by `expandPayTo(value, testnet)`:

| Shape | Example | Expansion |
|-------|---------|-----------|
| Bare EVM string | `"0x742d..."` | Spread across every EVM chain for the env (includes Tempo for MPP) |
| Bare Solana string | `"7xKXtg..."` | Spread across every Solana network for the env |
| `{ evm, solana }` shorthand | `{ evm: "0x...", solana: "7xKXtg..." }` | Each address spread across its own family's networks |
| CAIP-2 record | `{ "eip155:8453": "0x..." }` | Verbatim — no expansion. Use when the shorthand can't express your case (different wallet per chain, selective network restriction, etc.) |
| Function `(ctx) => PayToValue` | — | Resolved per-request; the result is then expanded using any of the shapes above |

The shorthand is detected by `isPayToShorthand()` — an object whose keys are all `"evm"` or `"solana"`. Anything else is treated as a CAIP-2 record.

## Security properties

- **MPP HMAC secret** is 32 bytes from `crypto.randomBytes`, persisted with mode `0o600`. The `.payai/` directory gets an auto-written `.gitignore` (contents: `*`) before the secret file is created, so the key can't be accidentally committed even if the user's repo-level gitignore doesn't cover `.payai/`.
- **Non-ASCII descriptions** with MPP enabled are rejected at config load with a `ConfigError` naming the offending endpoint + character index. The MPP draft allows UTF-8 descriptions but doesn't specify on-wire encoding in `WWW-Authenticate`, and Node's fetch enforces ByteString on header values — failing loud at startup beats silently dropping the MPP challenge at request time.
- **Response buffering** ensures paid-for content is never served without corresponding settlement: any failure in the `settleAndReceipt` path drops the buffered response body before sending `402`.
- **x402 `paymentPayload.accepted` validation** — the adapter never forwards the client's claimed requirements directly to the facilitator. It rebuilds its own `accepts` array via `buildAccepts(ctx)` and requires the client's echoed `accepted` to field-equal exactly one server-built entry; the server's entry (not the client's) is the `requirements` arg passed to `verify`/`settle`. This closes the payment-bypass attack where a client would otherwise sign a self-paying dust transfer to any wallet it chose on any facilitator-supported chain. Regression guards live in `src/protocols/x402.test.ts` (`verifyAndSettle requirements validation`).

## Known sharp edges

- **Managed mode** (`apiKey`) throws `ConfigError` today — the PayAI API client is a stub. Manual mode (`payTo`) is fully supported.
- **Python and Go SDKs** are placeholder directories. Only the TypeScript SDK ships today.

## Testing

- **Unit tests** — 105 tests across `utils.test.ts`, `config.test.ts`, `protocols/x402.test.ts`, `protocols/mpp.test.ts`. Run with `npm test` in `typescript/`. Vitest, ~500ms.
- **Smoke tests** — `examples/typescript/npm run smoke` spawns each example via its own `npm start`, probes the 402 response, decodes the x402 `accepts` and MPP `request` payloads, and asserts canonical amounts + chainId + presence of both protocol headers. CI-ready.

Relevant test files for specific invariants:

- **MPP amount double-conversion** — `src/protocols/mpp.test.ts` asserts the adapter sends human-readable decimal strings (not atomic units) to mppx.
- **x402 per-network decimals** — `src/protocols/x402.test.ts` asserts pieUSD on KiteAI testnet resolves to the correct 18-decimal atomic amount while USDC on every other chain stays at 6.
- **Config non-ASCII validation** — `src/config.test.ts` covers both the positive path (ASCII accepted, SVM-only configs allow non-ASCII) and the error path (em-dash rejected with endpoint name in the message).
