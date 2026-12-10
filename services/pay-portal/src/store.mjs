/**
 * SQLite WAL store (node:sqlite) for QuantPay Sandbox Portal.
 *
 * Enforces:
 *   - PRAGMA journal_mode = WAL, synchronous = FULL, foreign_keys = ON
 *   - Strictly append-only database triggers on ALL financial, state,
 *     idempotency, reconciliation, and audit tables (zero destructive updates).
 */

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS payment_intents (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  merchant_id  TEXT NOT NULL,
  customer_ref TEXT NOT NULL,
  amount_paise INTEGER NOT NULL CHECK (typeof(amount_paise) = 'integer' AND amount_paise > 0),
  fee_paise    INTEGER NOT NULL CHECK (typeof(fee_paise) = 'integer' AND fee_paise >= 0),
  gst_paise    INTEGER NOT NULL CHECK (typeof(gst_paise) = 'integer' AND gst_paise >= 0),
  net_paise    INTEGER NOT NULL CHECK (typeof(net_paise) = 'integer' AND net_paise > 0),
  currency     TEXT NOT NULL CHECK (currency = 'INR'),
  rail         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  sandbox_only INTEGER NOT NULL DEFAULT 1 CHECK (sandbox_only = 1),
  metadata     TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_journals (
  seq                    INTEGER PRIMARY KEY AUTOINCREMENT,
  id                     TEXT NOT NULL UNIQUE,
  intent_id              TEXT NOT NULL REFERENCES payment_intents(id),
  journal_type           TEXT NOT NULL CHECK (journal_type IN ('AUTH_HOLD', 'CAPTURE', 'SETTLEMENT', 'REFUND_REVERSAL', 'DISPUTE_REVERSAL')),
  reversal_of_journal_id TEXT REFERENCES ledger_journals(id),
  description            TEXT NOT NULL,
  created_at             TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  journal_id   TEXT NOT NULL REFERENCES ledger_journals(id),
  intent_id    TEXT NOT NULL REFERENCES payment_intents(id),
  account      TEXT NOT NULL,
  direction    TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount_paise INTEGER NOT NULL CHECK (typeof(amount_paise) = 'integer' AND amount_paise > 0),
  currency     TEXT NOT NULL CHECK (currency = 'INR'),
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  intent_id  TEXT NOT NULL REFERENCES payment_intents(id),
  from_state TEXT,
  to_state   TEXT NOT NULL CHECK (to_state IN ('PENDING', 'AUTHORIZED', 'CAPTURED', 'SETTLED', 'REFUNDED', 'DISPUTED')),
  journal_id TEXT REFERENCES ledger_journals(id),
  reason     TEXT NOT NULL DEFAULT '',
  actor      TEXT NOT NULL DEFAULT 'sandbox-merchant',
  metadata   TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL,
  method          TEXT NOT NULL,
  path            TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  status_code     INTEGER NOT NULL,
  response_json   TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE (idempotency_key, method, path)
);

CREATE TABLE IF NOT EXISTS reconciliation_runs (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  id               TEXT NOT NULL UNIQUE,
  batch_ref        TEXT NOT NULL,
  source_name      TEXT NOT NULL,
  total_internal   INTEGER NOT NULL,
  total_external   INTEGER NOT NULL,
  matched_count    INTEGER NOT NULL,
  exception_count  INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('MATCHED', 'EXCEPTIONS_DETECTED')),
  created_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reconciliation_exceptions (
  seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
  id                    TEXT NOT NULL UNIQUE,
  run_id                TEXT NOT NULL REFERENCES reconciliation_runs(id),
  exception_type        TEXT NOT NULL CHECK (exception_type IN ('AMOUNT_MISMATCH', 'MISSING_EXTERNAL', 'MISSING_INTERNAL', 'DUPLICATE_EXTERNAL', 'STATUS_MISMATCH')),
  severity              TEXT NOT NULL CHECK (severity IN ('MEDIUM', 'HIGH', 'CRITICAL')),
  intent_id             TEXT,
  settlement_ref        TEXT,
  internal_amount_paise INTEGER,
  external_amount_paise INTEGER,
  delta_paise           INTEGER,
  details_json          TEXT NOT NULL DEFAULT '{}',
  created_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reconciliation_resolutions (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  exception_id TEXT NOT NULL REFERENCES reconciliation_exceptions(id),
  action       TEXT NOT NULL CHECK (action IN ('ACKNOWLEDGED', 'RESOLVED', 'ESCALATED')),
  note         TEXT NOT NULL,
  actor        TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  ts         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  target     TEXT NOT NULL,
  outcome    TEXT NOT NULL,
  details    TEXT NOT NULL DEFAULT '{}',
  prev_hash  TEXT NOT NULL,
  hash       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_events_intent_seq ON payment_events (intent_id, seq);
CREATE INDEX IF NOT EXISTS idx_ledger_journals_intent ON ledger_journals (intent_id, seq);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_journal ON ledger_entries (journal_id, seq);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_account ON ledger_entries (account);
CREATE INDEX IF NOT EXISTS idx_recon_exceptions_run ON reconciliation_exceptions (run_id, seq);
CREATE INDEX IF NOT EXISTS idx_recon_resolutions_exc ON reconciliation_resolutions (exception_id, seq);

-- Strictly enforce append-only immutability on every financial and audit table.
CREATE TRIGGER IF NOT EXISTS tr_payment_intents_no_update BEFORE UPDATE ON payment_intents BEGIN SELECT RAISE(ABORT, 'payment_intents is immutable'); END;
CREATE TRIGGER IF NOT EXISTS tr_payment_intents_no_delete BEFORE DELETE ON payment_intents BEGIN SELECT RAISE(ABORT, 'payment_intents is immutable'); END;

CREATE TRIGGER IF NOT EXISTS tr_payment_events_no_update BEFORE UPDATE ON payment_events BEGIN SELECT RAISE(ABORT, 'payment_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_payment_events_no_delete BEFORE DELETE ON payment_events BEGIN SELECT RAISE(ABORT, 'payment_events is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_ledger_journals_no_update BEFORE UPDATE ON ledger_journals BEGIN SELECT RAISE(ABORT, 'ledger_journals is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_ledger_journals_no_delete BEFORE DELETE ON ledger_journals BEGIN SELECT RAISE(ABORT, 'ledger_journals is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_ledger_entries_no_update BEFORE UPDATE ON ledger_entries BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_ledger_entries_no_delete BEFORE DELETE ON ledger_entries BEGIN SELECT RAISE(ABORT, 'ledger_entries is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_idempotency_keys_no_update BEFORE UPDATE ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'idempotency_keys is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_idempotency_keys_no_delete BEFORE DELETE ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'idempotency_keys is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_recon_runs_no_update BEFORE UPDATE ON reconciliation_runs BEGIN SELECT RAISE(ABORT, 'reconciliation_runs is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_recon_runs_no_delete BEFORE DELETE ON reconciliation_runs BEGIN SELECT RAISE(ABORT, 'reconciliation_runs is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_recon_exceptions_no_update BEFORE UPDATE ON reconciliation_exceptions BEGIN SELECT RAISE(ABORT, 'reconciliation_exceptions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_recon_exceptions_no_delete BEFORE DELETE ON reconciliation_exceptions BEGIN SELECT RAISE(ABORT, 'reconciliation_exceptions is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_recon_resolutions_no_update BEFORE UPDATE ON reconciliation_resolutions BEGIN SELECT RAISE(ABORT, 'reconciliation_resolutions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_recon_resolutions_no_delete BEFORE DELETE ON reconciliation_resolutions BEGIN SELECT RAISE(ABORT, 'reconciliation_resolutions is append-only'); END;

CREATE TRIGGER IF NOT EXISTS tr_audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS tr_audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`;

export function openStore(dbPath) {
  if (dbPath !== ":memory:" && isAbsolute(dbPath)) {
    mkdirSync(dirname(dbPath), { recursive: true });
  } else if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  return db;
}

export function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore rollback errors if transaction already closed
    }
    throw err;
  }
}

export function nowIso() {
  return new Date().toISOString();
}
