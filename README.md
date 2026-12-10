# QuantPay (`quant-pay`)

Standalone Merchant + Consumer Pay Portal, Immutable Double-Entry Sandbox Ledger, Settlement Reconciliation Engine, and India Regulatory Feature Gates for Quantrinity.

Built strictly outside `quant-platform` per **ADR-031** and licensed under **Apache-2.0**.

> **SANDBOX ONLY — ZERO REAL MONEY:** All transactions, ledger entries, and settlements in this repository operate strictly in sandbox mode using integer minor units (`paise`). No live funds are held, pooled, or moved.

## Architecture & Core Guarantees

1. **Zero-Dependency Node 24 ESM + `node:sqlite` WAL (`services/pay-portal`)**:
   - Uses Node.js 24 built-ins only (`node:http`, `node:crypto`, `node:sqlite`, `node:fs`, `node:path`, `node:url`) per ADR-011.
   - SQLite configured with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, `PRAGMA foreign_keys = ON`.
   - Append-only database triggers (`BEFORE UPDATE` / `BEFORE DELETE` raise `ABORT`) protect `payment_intents`, `payment_events`, `ledger_journals`, `ledger_entries`, `settlement_batches`, `settlement_lines`, `reconciliation_runs`, `reconciliation_exceptions`, and `idempotency_keys`.

2. **Immutable Double-Entry Ledger & Payment-Intent State Machine**:
   - Integer minor units (`amount_paise > 0`, safe integer) — zero floats in the money path.
   - State machine transitions recorded as append-only events:
     - `PENDING -> AUTHORIZED` (posts auth hold journal)
     - `AUTHORIZED -> CAPTURED` (releases hold + posts shadow capture with 2% fee + 18% GST on fee)
     - `CAPTURED -> SETTLED` (posts merchant payout clearing)
     - `CAPTURED | SETTLED -> REFUNDED` (immutable offsetting reversal journal linking `reversal_of_journal_id`)
     - `CAPTURED | SETTLED -> DISPUTED` (immutable dispute-hold reversal journal linking `reversal_of_journal_id`)
   - Every journal strictly satisfies `SUM(DEBIT) === SUM(CREDIT)`.

3. **Mandatory `Idempotency-Key` Enforcement**:
   - Every mutating endpoint requires the `Idempotency-Key` HTTP header.
   - Exact payload replay returns the stored response (`Idempotency-Replayed: true`) with zero duplicate writes.
   - Conflicting payload on an existing key returns HTTP `409 IDEMPOTENCY_CONFLICT`.

4. **Settlement Reconciliation Engine**:
   - Compares internal ledger state (`CAPTURED` / `SETTLED` / `REFUNDED` / `DISPUTED`) against external gateway/bank settlement lines.
   - Routes mismatches (`AMOUNT_MISMATCH`, `MISSING_EXTERNAL`, `MISSING_INTERNAL`, `DUPLICATE_EXTERNAL`, `STATUS_MISMATCH`) into an auditable exception queue (`reconciliation_exceptions` + append-only `reconciliation_resolutions`).

5. **Hard India Regulatory Feature Gate (HTTP `451`)**:
   - `REGULATED_UPI_ENABLED=false` and `REGULATED_WALLET_ENABLED=false` by default.
   - Attempts to create or invoke UPI (`UPI`) or PPI Wallet (`WALLET`) flows return `451 Unavailable For Legal Reasons` (`REGULATORY_APPROVAL_REQUIRED`) until written NPCI TPAP / sponsor PSP / RBI PPI approval flags are enabled.

6. **Merchant Checkout & Reconciliation Preview UI (`apps/web`)**:
   - Bank-grade light-first UI with explicit `SANDBOX` banner, `tabular-nums` INR formatting (`Intl.NumberFormat('en-IN')`), icon + colour + text status chips, double-entry journal inspector, and reconciliation exception workbench.

## Quickstart

```bash
# Run unit and integration test suite
npm test

# Start the sandbox pay-portal server (default http://127.0.0.1:4310)
npm start
```

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `QUANT_PAY_PORT` | `4310` | HTTP server port |
| `QUANT_PAY_BIND` | `127.0.0.1` | Bind address |
| `QUANT_PAY_DB_PATH` | `./data/quant-pay-portal.sqlite` | SQLite WAL database path |
| `REGULATED_UPI_ENABLED` | `false` | Hard gate for UPI TPAP rail (`451` when false) |
| `REGULATED_WALLET_ENABLED` | `false` | Hard gate for PPI Wallet rail (`451` when false) |

## Sandbox Sidecars

`infra/sandbox-compose.yml` defines pinned, 100% permissive OSS sandbox sidecar containers (`postgres:17.2-alpine`, `valkey/valkey:8.0.2-alpine`, `tigerbeetle:0.16.21`, `juspay/hyperswitch-router:v1.110.0`, `killbill:0.24.10`) for Stage 1 integration testing.
