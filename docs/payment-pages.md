# Payment pages

A shareable handle that resolves to a page-scoped forwarding address someone
can pay: `/pay/alice`.

## What this is, and what it is not

| | Here, today |
|---|---|
| Identifier | `/pay/name` path on the app origin |
| Address shown | one Candide Forwarding Address per payment page, routing supported tokens into the merchant Safe |
| Account type | merchant-owned Candide Safe as the account of record |
| Networks | the app chain, plus every source chain in `CANDIDE_FORWARDING_SOURCE_CHAIN_IDS` whose Candide route delivers the app's USDC |
| Tokens listed | exactly what `forwarding_getRoutes` says arrives as USDC on the app chain, each with its lowest bridge minimum (`forwarding_getMinimumAmount`); stored as `paymentPage.supportedTokens` (with `routesReadAt`) at activation and each renewal |
| Payer inputs | none — QR plus copy-address |
| Privacy | **none**, and the page says so |

Stealth addresses (ERC-5564-style per-payment unlinkable accounts) are
deliberately absent; see below for why not yet.
The page is otherwise deliberately plain: no amount field, no wallet
connection. A payer's wallet does both better than a web page can.

## What the page takes, and for how long

A token is listed only when its route delivers the app's USDC, the one asset
the crypto-in converter turns into euros; a route that would land ETH or USDT
in the Safe is not offered. No listed token, or a minimum Candide does not
state, refuses activation (fail closed). Candide routes nothing to or from any
testnet, so on Base Sepolia there is no forwarder: outside production the page
address is the Safe itself (`local-safe`) and takes USDC on the app chain only.
`capabilities().paymentPageForwarding` tells the app which case it is in.

An activation lapses after Candide's TTL. `livePaymentPage` renews it a day
before (same salt, same address, fresh token list) whenever the page or a
payment request is read; once it has lapsed and renewal fails, the page answers
503 `PAGE_UNAVAILABLE`, a request leaves out the crypto method and its quote
route answers 503, so no address is shown that would not forward. Every public
route that renders a request (the request page, its quote, the Shopify order
lookup) builds its context in `payerContext`, and `publicPaymentRequest` shows
the address only when told `cryptoLive: true`. A failed renewal is not retried
for `RENEW_RETRY_MS` (5 minutes). Deposits are detected in the Safe, after
forwarding, by `crypto-deposits.ts`.

A token list is served only with `paymentPage.routesReadAt`, the time it was
read from Candide's routes. Pages claimed before that stored a hard-coded EURe +
USDC; Candide forwards only what its routes list, so such a page is renewed on
first read and stays closed until the renewal succeeds.

The in-app receive screen always shows the Safe address with a QR of that same
address; the forwarder address appears only on the payment page.

## Page address, not main wallet

The payment page does not show the user's main smart account directly. It shows
a page-scoped Candide Forwarding Address and its own settlement rule. Supported
tokens routed through that address land in the merchant Safe, and the UI only
shows whitelisted token balances.

That page address is still public. A stealth-address design would give the
payer nothing to link the recipient's other activity to; ours is not there
yet: each payment page resolves to one address, so every payment to that page
lands in the same place and anyone holding the link can read that page address
history on an explorer.

So the page offers no privacy at all, as opposed to a weaker form of it. It
says so in plain words, and nothing in the product describes these links as
private. Softening that sentence for marketing would make the feature
misleading.

## Why not stealth addresses yet

The blocker is sequencing. A correct design has the recipient control
every derived account, which means deriving the keys **client-side** from
something only they hold (a wallet signature is the usual seed).

Doing stealth server-side would be easy and wrong: it would put a key for every
stealth account in the database, next to the one `user.privateKey` that the device key exists
to remove. Payment pages therefore must not create API-held deposit owner keys;
they use a forwarding address whose recipient is the deployed merchant Safe.

Two other things it would touch, worth knowing before starting:

- **Detection.** `crypto-deposits.ts` watches the forwarding recipient, which
  should be the merchant Safe. Stealth means watching many addresses per
  account, or scanning ERC-5564 announcements — a different shape of poller,
  not a longer address list.
- **Payout.** Balances are keyed to the merchant Safe. Payments landing on
  stealth accounts need Safe-native movement into the merchant account before
  they are spendable.

## Handles are enumerable

`200` versus `404` on `/api/pay/:handle` tells a caller whether a handle is
claimed, and handles are short and human-readable by design. Every username
system has this property, and it cannot be fixed while the link is meant to be
shared. The page tells the payee that anyone who knows **or guesses** the
handle can find the address, and no comment in the code claims the endpoint
resists walking.

## Roadmap: pay by link, not just crypto QR

The long-term version of `/pay/<handle>` is a payment instrument, not only a
wallet-address card. It should let a payer choose a route:

- crypto deposit, converted just-in-time to EURe through a real venue such as
  Bebop;
- SEPA bank transfer into an app-issued IBAN or virtual account reference;
- later local rails, if the corridor supports payer-initiated collection.

The UI must then show the recipient a private receipt:

| Field | Why it matters |
|---|---|
| payer/source address or bank counterparty | "Who paid me?" |
| source tx hash or SEPA reference | payer-side proof |
| source token/amount or bank amount | reconciliation |
| conversion venue and rate | receipt honesty |
| credited EURe amount | spendable balance |
| credit tx / issue order | audit trail |

Do not merge a forwarding-address implementation as "privacy solved". Candide
Forwarding Address is useful as a deposit-address layer, but the public docs
describe forwarding/routing to a configured recipient, not arbitrary actions
such as "swap on Bebop first, then credit EURe". If the recipient is the user's
Safe, the deposit may still be traceable to that Safe. If the recipient is a
Zold conversion treasury, Zold takes custody during conversion.

The roadmap decision is therefore explicit:

- **OG build:** one public Candide Forwarding Address per payment page, with
  blunt privacy copy, whitelisted tokens, and page-scoped settlement.
- **Near-term hardening:** keep forwarding activation fresh, poll Candide
  forward status, and refresh route/minimum/token support from Candide rather
  than hardcoding assumptions.
- **Non-custodial privacy path:** use per-payment user-controlled addresses or
  stealth-style accounts. The app can privately map deposit address to user and
  show payer details, while the user retains control of funds.
- **Custodial conversion path:** route deposits to a Zold treasury, execute
  Bebop just-in-time conversion, then credit EURe to the user's Safe. This has
  the cleanest public graph, but it is custody and must be treated as such.

## Handles

Lowercase, 3–30 characters, alphanumeric with internal hyphens, unique
case-insensitively. Refused: reserved route names, anything starting `0x`.

Route names are reserved because the page shares an origin with the app, so a
handle called `settings` invites a convincing phish. `0x` is refused because a
handle that looks like an address is a trap on a page whose job is showing an
address.

A handle is also an ENS name, `<handle>.zoldhq.com`, once the gateway is
configured, so `--` as the third and fourth characters is refused (ENSIP-15).
How names resolve: `docs/ens.md`.

Claiming a handle is passkey-Safe gated, not KYC-gated. A user can activate a
payment page once their Safe is deployed with passkeys. Conversion and regulated
settlement can still require KYC, but publishing the page itself does not.

## The public projection

`publicPayee` in `services/api/src/pay.ts` is an **allowlist**: it names the
fields that go out. The account object beside it holds an IBAN, an email
address, a KYC decision, a Travel Rule profile and a private key, so a
redaction list would leak whatever field somebody adds next.

`payDisplayName` is deliberately separate from `user.name`. That one may be a
legal name from KYC, and claiming a handle is not consent to publish it at a
guessable URL. Absent means the page shows the handle alone.

## The QR code

Written rather than installed (`services/api/src/qr.ts`) — byte mode, EC level
L, versions 1–6, rendered server-side as SVG so there is one implementation and
nothing new on the client.

It carries the **bare address**, not an EIP-681 URI. Wallet support for parsing
EIP-681 is uneven, while every wallet that scans anything can scan an address.
The page states the chain and token in text and offers the URI as an "open in
wallet" link.

A full EIP-681 URI with an amount is ~135 bytes and does not fit in version 6 —
measured. The encoder throws rather than emitting something unscannable.

**Verified by an independent decoder.** `npm run pay:test` rasterises the
matrix and reads it back with `jsqr`, which is the check that matters: our own
reader shares our own assumptions and will agree with any self-consistent
mistake.

It caught a real one. The first version of `placeFormat` transposed the two
format strips — bits 0-5 belong in column 8, not row 8 — and reversed the bit
order along row 8, and it wrote over the dark module at `[size-8][8]`. The data
codewords were perfect, every self-check passed, and no scanner could read the
result, because nothing could tell which mask had been applied. That is the
shape of bug a round-trip through your own code cannot find.

Still worth doing once: scanning one with an actual phone camera, which tests
contrast and module size rather than correctness.
