/**
 * Immutable Double-Entry Sandbox Ledger.
 *
 * - Strictly integer minor units (paise, INR). No floats anywhere in the money path.
 * - Every journal has >= 2 legs and enforces SUM(DEBIT) === SUM(CREDIT) both in
 *   application logic and via SQLite post-insert verification inside the transaction.
 * - Reversals (refunds, disputes) always insert new offsetting journals with
 *   `reversal_of_journal_id` pointing to the original capture journal.
 */

import { randomUUID } from "node:crypto";
import { nowIso } from "./store.mjs";

export function assertPositivePaise(value, field = "amount_paise") {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw Object.assign(new Error(`${field} must be a positive safe integer (paise)`), {
      status: 400,
      code: "INVALID_AMOUNT_PAISE",
    });
  }
  return value;
}

export function calculateFeeBreakdown(amountPaise) {
  assertPositivePaise(amountPaise, "amount_paise");
  const gross = BigInt(amountPaise);
  const fee = (gross * 200n) / 10000n; // 2.00% platform/partner sandbox fee
  const gst = (fee * 18n) / 100n; // 18% GST on fee
  const net = gross - fee - gst;
  const feePaise = Number(fee);
  const gstPaise = Number(gst);
  const netPaise = Number(net);
  if (netPaise <= 0 || netPaise + feePaise + gstPaise !== amountPaise) {
    throw Object.assign(new Error("Amount too small or fee breakdown invariant violated"), {
      status: 400,
      code: "INVALID_FEE_BREAKDOWN",
    });
  }
  return { amountPaise, feePaise, gstPaise, netPaise };
}

export function postJournal(
  db,
  { intentId, journalType, reversalOfJournalId = null, description, entries, createdAt = nowIso() },
) {
  if (!Array.isArray(entries) || entries.length < 2) {
    throw Object.assign(new Error("Double-entry journal requires at least 2 entries"), {
      status: 500,
      code: "LEDGER_INVARIANT_VIOLATION",
    });
  }

  let debitTotal = 0n;
  let creditTotal = 0n;
  for (const entry of entries) {
    assertPositivePaise(entry.amountPaise, `entry(${entry.account}).amountPaise`);
    if (entry.direction === "DEBIT") {
      debitTotal += BigInt(entry.amountPaise);
    } else if (entry.direction === "CREDIT") {
      creditTotal += BigInt(entry.amountPaise);
    } else {
      throw Object.assign(new Error(`Invalid ledger direction "${entry.direction}"`), {
        status: 500,
        code: "LEDGER_INVARIANT_VIOLATION",
      });
    }
  }

  if (debitTotal === 0n || debitTotal !== creditTotal) {
    throw Object.assign(
      new Error(`Zero-sum invariant failed: debits=${debitTotal} credits=${creditTotal}`),
      {
        status: 500,
        code: "LEDGER_UNBALANCED",
      },
    );
  }

  const journalId = `jrn_${randomUUID()}`;
  db.prepare(
    `INSERT INTO ledger_journals (id, intent_id, journal_type, reversal_of_journal_id, description, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(journalId, intentId, journalType, reversalOfJournalId, description, createdAt);

  const insertEntry = db.prepare(
    `INSERT INTO ledger_entries (id, journal_id, intent_id, account, direction, amount_paise, currency, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'INR', ?)`,
  );

  for (const entry of entries) {
    const entryId = `le_${randomUUID()}`;
    insertEntry.run(
      entryId,
      journalId,
      intentId,
      entry.account,
      entry.direction,
      entry.amountPaise,
      createdAt,
    );
  }

  const check = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_paise ELSE 0 END), 0) AS debits,
         COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_paise ELSE 0 END), 0) AS credits,
         COUNT(*) AS cnt
       FROM ledger_entries
       WHERE journal_id = ?`,
    )
    .get(journalId);

  if (!check || check.cnt < 2 || check.debits <= 0 || check.debits !== check.credits) {
    throw Object.assign(new Error(`SQLite post-insert zero-sum verification failed for ${journalId}`), {
      status: 500,
      code: "LEDGER_UNBALANCED",
    });
  }

  return getJournalById(db, journalId);
}

export function getJournalById(db, journalId) {
  const journal = db
    .prepare(
      `SELECT seq, id, intent_id, journal_type, reversal_of_journal_id, description, created_at
       FROM ledger_journals
       WHERE id = ?`,
    )
    .get(journalId);
  if (!journal) return null;

  const entries = db
    .prepare(
      `SELECT seq, id, journal_id, intent_id, account, direction, amount_paise, currency, created_at
       FROM ledger_entries
       WHERE journal_id = ?
       ORDER BY seq ASC`,
    )
    .all(journalId);

  return {
    id: journal.id,
    seq: journal.seq,
    intentId: journal.intent_id,
    journalType: journal.journal_type,
    reversalOfJournalId: journal.reversal_of_journal_id,
    description: journal.description,
    createdAt: journal.created_at,
    entries: entries.map((e) => ({
      id: e.id,
      seq: e.seq,
      account: e.account,
      direction: e.direction,
      amountPaise: e.amount_paise,
      currency: e.currency,
      createdAt: e.created_at,
    })),
  };
}

export function listJournals(db, { intentId = null, limit = 100 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const rows = intentId
    ? db
        .prepare(
          `SELECT id FROM ledger_journals WHERE intent_id = ? ORDER BY seq DESC LIMIT ?`,
        )
        .all(intentId, safeLimit)
    : db
        .prepare(`SELECT id FROM ledger_journals ORDER BY seq DESC LIMIT ?`)
        .all(safeLimit);

  return rows.map((r) => getJournalById(db, r.id));
}

export function verifyZeroSum(db) {
  const totals = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_paise ELSE 0 END), 0) AS total_debits_paise,
         COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_paise ELSE 0 END), 0) AS total_credits_paise,
         COUNT(*) AS entry_count
       FROM ledger_entries`,
    )
    .get();

  const journalRow = db.prepare(`SELECT COUNT(*) AS journal_count FROM ledger_journals`).get();

  const unbalanced = db
    .prepare(
      `SELECT
         journal_id,
         SUM(CASE WHEN direction = 'DEBIT' THEN amount_paise ELSE -amount_paise END) AS net_delta
       FROM ledger_entries
       GROUP BY journal_id
       HAVING net_delta != 0`,
    )
    .all();

  const accounts = db
    .prepare(
      `SELECT
         account,
         COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_paise ELSE 0 END), 0) AS debits_paise,
         COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount_paise ELSE 0 END), 0) AS credits_paise,
         COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount_paise ELSE -amount_paise END), 0) AS net_paise
       FROM ledger_entries
       GROUP BY account
       ORDER BY account ASC`,
    )
    .all();

  return {
    balanced:
      unbalanced.length === 0 &&
      totals.total_debits_paise === totals.total_credits_paise,
    totalDebitsPaise: totals.total_debits_paise,
    totalCreditsPaise: totals.total_credits_paise,
    deltaPaise: totals.total_debits_paise - totals.total_credits_paise,
    journalCount: journalRow.journal_count,
    entryCount: totals.entry_count,
    unbalancedJournals: unbalanced,
    accounts: accounts.map((a) => ({
      account: a.account,
      debitsPaise: a.debits_paise,
      creditsPaise: a.credits_paise,
      netPaise: a.net_paise,
    })),
  };
}
