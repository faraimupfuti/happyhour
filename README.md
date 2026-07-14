# Multivendor E-commerce Platform (USDC Escrow)

A TypeScript/Express/Prisma backend for a multivendor marketplace where buyer
payments are held in an on-chain **USDC escrow smart contract** until the
buyer confirms delivery (or a dispute is resolved). Deployable on Render.

## Architecture

```
Buyer's wallet ──(USDC.approve + escrow.fund)──▶ EscrowUSDC.sol (on-chain)
                                                        │
                                            (funds locked per order)
                                                        │
Vendor ships → Buyer confirms delivery → backend calls release()
                                                        │
                                              USDC sent to vendor
                                              (minus platform fee)
```

**Why a smart contract instead of a custodial wallet?** Buyer funds never
sit in a backend-controlled hot wallet — they're locked in `EscrowUSDC.sol`
(`contracts/EscrowUSDC.sol`) the moment the buyer's wallet sends the `fund()`
transaction. The backend ("operator" role) can only call `release()`,
`refund()`, or `markDisputed()` — it can never redirect funds to itself. A
separate `resolveDispute()` path, gated by an `ARBITER_ROLE`, lets the
platform split funds if a dispute needs a human decision. Anyone can call
`release()` after `autoReleaseAt` passes, even if the backend goes down.

### Components
- **API server** (`src/app.ts`, `src/server.ts`) — REST API: auth, vendor
  onboarding, product catalog, cart, checkout, orders, disputes, admin.
- **Escrow listener** (`src/services/escrowListener.ts`) — background worker
  that watches `Funded` / `Released` / `Refunded` events on-chain and syncs
  Postgres. Deployed as a separate Render worker so it runs independently.
- **Auto-release job** (`src/services/autoRelease.job.ts`) — sweeps orders
  past their delivery confirmation window and releases escrow automatically.
- **PostgreSQL** (via Prisma) — users, vendors, products, orders, payments,
  disputes, reviews, payouts.
- **EscrowUSDC.sol** — the on-chain contract. Deploy once per chain; the
  backend only needs its address + an operator wallet key.

## Local setup

```bash
npm install
cp .env.example .env        # fill in DATABASE_URL at minimum to start the API
npx prisma migrate dev      # creates tables
npm run dev                 # API on http://localhost:4000
```

The API works without blockchain env vars set (product browsing, auth, cart,
vendor onboarding all function), but checkout/escrow endpoints require
`CHAIN_RPC_URL`, `USDC_CONTRACT_ADDRESS`, `ESCROW_CONTRACT_ADDRESS`, and
`ESCROW_OPERATOR_PRIVATE_KEY` to be set once you deploy the contract.

## Deploying the escrow contract

1. Install Foundry or Hardhat and OpenZeppelin contracts in a separate
   tooling repo (or `contracts/` here if you add a build setup).
2. Deploy `EscrowUSDC.sol` to your target chain (Base is recommended: low
   fees, native USDC, EVM-compatible). Constructor args: `(usdcAddress, adminAddress)`.
3. From the admin address, grant `OPERATOR_ROLE` to your backend's operator
   wallet: `grantRole(OPERATOR_ROLE, operatorAddress)`.
4. If using a separate dispute arbiter, grant `ARBITER_ROLE` to that wallet.
5. Set `ESCROW_CONTRACT_ADDRESS`, `USDC_CONTRACT_ADDRESS`, `CHAIN_RPC_URL`,
   `CHAIN_ID`, and `ESCROW_OPERATOR_PRIVATE_KEY` in your environment.

**Testnet first:** use Base Sepolia (`chainId 84532`) with testnet USDC
before touching mainnet funds.

## Deploying to Render

This repo includes a `render.yaml` Blueprint defining:
- `multivendor-escrow-api` — the web service (Docker)
- `multivendor-escrow-listener` — background worker running the on-chain
  event listener
- `multivendor-escrow-db` — managed Postgres

Steps:
1. Push this repo to GitHub/GitLab.
2. In the Render dashboard: **New → Blueprint**, point it at the repo.
3. Render provisions the database, web service, and worker automatically.
4. Fill in the `sync: false` environment variables in the Render dashboard
   (`CHAIN_RPC_URL`, `USDC_CONTRACT_ADDRESS`, `ESCROW_CONTRACT_ADDRESS`,
   `ESCROW_OPERATOR_PRIVATE_KEY`, `PLATFORM_FEE_RECIPIENT`) — these contain
   secrets and aren't set from the blueprint directly.
5. After the first deploy, run migrations: open a Render shell on the web
   service and run `npx prisma migrate deploy` (or add it as a Render
   **pre-deploy command** in the service settings).

## Checkout flow (how USDC payment actually happens)

1. Buyer calls `POST /api/orders/checkout` — splits their cart into one
   `Order` per vendor (each vendor gets independent escrow), returns
   `fundCalldata` per order.
2. **Frontend** has the buyer's wallet (e.g. via wagmi/viem or ethers +
   MetaMask/WalletConnect) send two transactions per order:
   - `USDC.approve(escrowContract, amount)`
   - the returned `fundCalldata` (calls `EscrowUSDC.fund(...)`)
3. The escrow listener worker picks up the `Funded` event, marks the order
   `PAID_IN_ESCROW` in Postgres.
4. Vendor ships → `POST /api/orders/:id/ship`.
5. Buyer confirms → `POST /api/orders/:id/confirm-delivery` (starts the
   auto-release countdown) or `POST /api/payments/:orderId/release-early`
   for an immediate release.
6. If something's wrong, either party can `POST /api/payments/:orderId/dispute`
   before release; an admin/arbiter resolves via
   `POST /api/payments/:orderId/dispute/resolve`.

## Recommended features (roadmap beyond this scaffold)

**Trust & safety**
- KYC/business verification step before a vendor can withdraw payouts above
  a threshold (Persona, Stripe Identity)
- Vendor performance scoring (on-time shipping %, dispute rate) surfaced to
  buyers and used to gate new listings
- Rate limiting + fraud heuristics on checkout (velocity checks, wallet
  reputation via a service like TRM Labs for high-value orders)

**Payments**
- Multi-chain USDC support (Base + Polygon + Arbitrum) with a chain
  selector at checkout
- Off-ramp partner integration so vendors can auto-convert USDC payouts to
  fiat
- Card payments (Stripe) as a fallback for buyers without a wallet —
  Stripe-collected funds held in a segregated Stripe balance until release,
  mirroring the same escrow semantics
- Gasless checkout (meta-transactions / account abstraction) so buyers
  without ETH/native gas can still pay in USDC

**Marketplace mechanics**
- Partial shipments / split fulfillment within one order
- Vendor-specific shipping rate tables and delivery estimates
- Coupon codes and vendor-funded promotions
- Subscription/recurring orders (with recurring escrow authorization)
- Multi-currency product display (USDC-denominated under the hood)

**Operations**
- Admin dashboard UI (this scaffold only ships the API) with dispute queue,
  vendor approval queue, and GMV/fee analytics
- Webhooks for vendors (order.paid, order.disputed, payout.sent) so they can
  integrate their own systems
- Audit log of every escrow state transition with the triggering actor
- Email/SMS notifications (shipment, delivery window closing, dispute filed)

**Compliance**
- Terms of service acceptance + dispute arbitration terms at checkout
- Tax document collection for vendors (W-9/W-8BEN equivalents) before payout
- Transaction monitoring / sanctions screening on payout wallets

## Project structure

```
prisma/schema.prisma        Full data model (users, vendors, products, orders, escrow, disputes...)
contracts/EscrowUSDC.sol    On-chain escrow contract (Solidity, OpenZeppelin)
src/
  app.ts / server.ts        Express app + entrypoint
  config/env.ts             Environment variable loading
  lib/prisma.ts             Prisma client singleton
  middleware/                Auth + error handling
  routes/                    auth, vendors, products, cart, orders, payments, reviews, admin
  services/
    escrow.service.ts        ethers.js contract interaction (read/release/refund/dispute)
    escrowListener.ts        background worker: on-chain event → Postgres sync
    autoRelease.job.ts       sweeps orders past the delivery confirmation window
render.yaml                  Render Blueprint (web + worker + Postgres)
Dockerfile                   Multi-stage build for Render
```

## Security notes

- The operator private key should be a dedicated hot wallet funded only
  with gas money — it never holds USDC and cannot withdraw funds to itself
  (the contract only lets it move funds to the buyer or the vendor).
- Use a hardware/multisig wallet for the contract admin role and the
  arbiter role in production; only the day-to-day operator role needs to be
  a hot wallet on the server.
- Rotate `JWT_SECRET` and store all secrets via Render's environment
  variable manager, never in the repo.
