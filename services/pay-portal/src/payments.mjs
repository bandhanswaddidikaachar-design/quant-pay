/**
 * Payment-Intent State Machine & Immutable Reversal Orchestration.
 *
 * Allowed transitions:
 *   PENDING    -> AUTHORIZED
 *   AUTHORIZED -> CAPTURED
 *   CAPTURED   -> SETTLED
 *   CAPTURED   -> REFUNDED   (immutable offsetting reversal journal)
 *   SETTLED    -> REFUNDED   (immutable offsetting reversal journal)
 *   CAPTURED   -> DISPUTED   (immutable dispute-hold reversal journal)
 *   SETTLED    -> DISPUTED   (immutable dispute-hold reversal journal)
 *
 * ZERO destructive updates: state is derived from the append-only `payment_events`
 * log, and refunds/disputes always append new reversing ledger journals.
 */

import { createHash, randomUUID } from "node:crypto";
import { nowIso } from "./store.mjs";
import { assertRailPermitted } from "./regulatory.mjs";
import { assertPositivePaise, calculateFeeBreakdown, postJournal } from "./ledger.mjs";

export const ALLOWED_TRANSITIONS = new Map([
  ["PENDING", new Set(["AUTHORIZED"])],
  ["AUTHORIZED", new Set(["CAPTURED"])],
  ["CAPTURED", new Set(["SETTLED", "REFUNDED", "DISPUTED"])],
  ["SETTLED", new Set(["REFUNDED", "DISPUTED"])],
  ["REFUNDED", new Set()],
  ["DISPUTED", new Set()],
]);

function appendAudit(db, { actor = "sandbox-merchant", action, target, outcome, details = {} }) {
  const prev = db
    .prepare(`SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1`)
    .get();
  const prevHash = prev?.hash ?? "GENESIS";
  const ts = nowIso();
  const id = `aud_${randomUUID()}`;
  const detailsJson = JSON.stringify(details);
  const hash = createHash("sha256")
    .update(`${prevHash}|${id}|${ts}|${actor}|${action}|${target}|${outcome}|${detailsJson}`)
    .digest("hex");

  db.prepare(
    `INSERT INTO audit_log (id, ts, actor, action, target, outcome, details, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, ts, actor, action, target, outcome, detailsJson, prevHash, hash);
}

export function getPaymentIntent(db, intentId) {
  const row = db
    .prepare(
      `SELECT seq, id, merchant_id, customer_ref, amount_paise, fee_paise, gst_paise, net_paise,
              currency, rail, description, sandbox_only, metadata, created_at
       FROM payment_intents
       WHERE id = ?`,
    )
    .get(intentId);
  if (!row) return null;

  const events = db
    .prepare(
      `SELECT seq, id, from_state, to_state, journal_id, reason, actor, metadata, created_at
       FROM payment_events
       WHERE intent_id = ?
       ORDER BY seq ASC`,
    )
    .all(intentId);

  const currentState = events.length > 0 ? events[events.length - 1].to_state : "PENDING";

  return {
    id: row.id,
    seq: row.seq,
    merchantId: row.merchant_id,
    customerRef: row.customer_ref,
    amountPaise: row.amount_paise,
    feePaise: row.fee_paise,
    gstPaise: row.gst_paise,
    netPaise: row.net_paise,
    currency: row.currency,
    rail: row.rail,
    description: row.description,
    sandboxOnly: Boolean(row.sandbox_only),
    state: currentState,
    metadata: JSON.parse(row.metadata || "{}"),
    createdAt: row.created_at,
    updatedAt: events.length > 0 ? events[events.length - 1].created_at : row.created_at,
    events: events.map((e) => ({
      id: e.id,
      seq: e.seq,
      fromState: e.from_state,
      toState: e.to_state,
      journalId: e.journal_id,
      reason: e.reason,
      actor: e.actor,
      metadata: JSON.parse(e.metadata || "{}"),
      createdAt: e.created_at,
    })),
  };
}

export function listPaymentIntents(db, { state = null, limit = 100 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const rows = db
    .prepare(`SELECT id FROM payment_intents ORDER BY seq DESC LIMIT ?`)
    .all(safeLimit);
  const intents = rows.map((r) => getPaymentIntent(db, r.id));
  if (state) {
    const wanted = state.trim().toUpperCase();
    return intents.filter((i) => i.state === wanted);
  }
  return intents;
}

export function createPaymentIntent(db, payload, regulatoryConfig) {
  const merchantId =
    typeof payload?.merchantId === "string" && payload.merchantId.trim()
      ? payload.merchantId.trim()
      : "";
  if (!merchantId || merchantId.length > 128) {
    throw Object.assign(new Error("merchantId is required (1..128 chars)"), {
      status: 400,
      code: "INVALID_MERCHANT_ID",
    });
  }

  const customerRef =
    typeof payload?.customerRef === "string" && payload.customerRef.trim()
      ? payload.customerRef.trim()
      : "cust_sandbox_default";

  const currency = typeof payload?.currency === "string" ? payload.currency.trim().toUpperCase() : "INR";
  if (currency !== "INR") {
    throw Object.assign(new Error("Only INR sandbox currency is supported"), {
      status: 400,
      code: "UNSUPPORTED_CURRENCY",
    });
  }

  // Regulatory gate runs BEFORE creating any DB rows.
  const rail = assertRailPermitted(payload?.rail ?? "SANDBOX_CARD", regulatoryConfig);

  const amountPaise = assertPositivePaise(payload?.amountPaise, "amountPaise");
  const breakdown = calculateFeeBreakdown(amountPaise);
  const description = typeof payload?.description === "string" ? payload.description.slice(0, 500) : "";
  const metadata =
    payload?.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
      ? payload.metadata
      : {};

  const intentId = `pi_${randomUUID()}`;
  const eventId = `evt_${randomUUID()}`;
  const ts = nowIso();

  db.prepare(
    `INSERT INTO payment_intents (
       id, merchant_id, customer_ref, amount_paise, fee_paise, gst_paise, net_paise,
       currency, rail, description, sandbox_only, metadata, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, 1, ?, ?)`,
  ).run(
    intentId,
    merchantId,
    customerRef,
    breakdown.amountPaise,
    breakdown.feePaise,
    breakdown.gstPaise,
    breakdown.netPaise,
    rail,
    description,
    JSON.stringify(metadata),
    ts,
  );

  db.prepare(
    `INSERT INTO payment_events (id, intent_id, from_state, to_state, journal_id, reason, actor, metadata, created_at)
     VALUES (?, ?, NULL, 'PENDING', NULL, 'sandbox_intent_created', 'sandbox-merchant', '{}', ?)`,
  ).run(eventId, intentId, ts);

  appendAudit(db, {
    action: "PAYMENT_INTENT_CREATED",
    target: intentId,
    outcome: "PENDING",
    details: { merchantId, amountPaise: breakdown.amountPaise, rail },
  });

  return getPaymentIntent(db, intentId);
}

export function transitionPaymentIntent(
  db,
  { intentId, toState, reason = "", actor = "sandbox-merchant" },
) {
  const intent = getPaymentIntent(db, intentId);
  if (!intent) {
    throw Object.assign(new Error(`Payment intent "${intentId}" not found`), {
      status: 404,
      code: "INTENT_NOT_FOUND",
    });
  }

  const targetState = typeof toState === "string" ? toState.trim().toUpperCase() : "";
  const allowedNext = ALLOWED_TRANSITIONS.get(intent.state);
  if (!allowedNext || !allowedNext.has(targetState)) {
    throw Object.assign(
      new Error(`Transition ${intent.state} -> ${targetState || "(empty)"} is not allowed`),
      {
        status: 409,
        code: "INVALID_STATE_TRANSITION",
        details: {
          intentId,
          currentState: intent.state,
          requestedState: targetState,
          allowedNext: allowedNext ? [...allowedNext] : [],
        },
      },
    );
  }

  const ts = nowIso();
  let journal = null;

  if (targetState === "AUTHORIZED") {
    journal = postJournal(db, {
      intentId,
      journalType: "AUTH_HOLD",
      description: `Sandbox authorization hold for ${intentId}`,
      createdAt: ts,
      entries: [
        {
          account: `auth_hold_receivable:${intent.merchantId}`,
          direction: "DEBIT",
          amountPaise: intent.amountPaise,
        },
        {
          account: `auth_hold_liability:${intent.merchantId}`,
          direction: "CREDIT",
          amountPaise: intent.amountPaise,
        },
      ],
    });
  } else if (targetState === "CAPTURED") {
    const entries = [
      // Release pending authorization hold
      {
        account: `auth_hold_liability:${intent.merchantId}`,
        direction: "DEBIT",
        amountPaise: intent.amountPaise,
      },
      {
        account: `auth_hold_receivable:${intent.merchantId}`,
        direction: "CREDIT",
        amountPaise: intent.amountPaise,
      },
      // Record shadow capture (gross receivable vs merchant net + fee + GST)
      {
        account: "partner_receivable:sandbox",
        direction: "DEBIT",
        amountPaise: intent.amountPaise,
      },
      {
        account: `merchant_payable:${intent.merchantId}`,
        direction: "CREDIT",
        amountPaise: intent.netPaise,
      },
    ];
    if (intent.feePaise > 0) {
      entries.push({
        account: "fee_revenue:sandbox",
        direction: "CREDIT",
        amountPaise: intent.feePaise,
      });
    }
    if (intent.gstPaise > 0) {
      entries.push({
        account: "gst_output_payable",
        direction: "CREDIT",
        amountPaise: intent.gstPaise,
      });
    }
    journal = postJournal(db, {
      intentId,
      journalType: "CAPTURE",
      description: `Sandbox capture for ${intentId}`,
      createdAt: ts,
      entries,
    });
  } else if (targetState === "SETTLED") {
    journal = postJournal(db, {
      intentId,
      journalType: "SETTLEMENT",
      description: `Sandbox settlement clearing for ${intentId}`,
      createdAt: ts,
      entries: [
        {
          account: `merchant_payable:${intent.merchantId}`,
          direction: "DEBIT",
          amountPaise: intent.netPaise,
        },
        {
          account: "partner_receivable:sandbox",
          direction: "CREDIT",
          amountPaise: intent.netPaise,
        },
      ],
    });
  } else if (targetState === "REFUNDED" || targetState === "DISPUTED") {
    const captureJournal = db
      .prepare(
        `SELECT id FROM ledger_journals WHERE intent_id = ? AND journal_type = 'CAPTURE' ORDER BY seq DESC LIMIT 1`,
      )
      .get(intentId);
    if (!captureJournal) {
      throw Object.assign(new Error(`Missing CAPTURE journal for reversal of ${intentId}`), {
        status: 500,
        code: "MISSING_CAPTURE_JOURNAL",
      });
    }

    const wasSettled = intent.state === "SETTLED";
    const isRefund = targetState === "REFUNDED";
    const reversalEntries = [
      {
        account: wasSettled
          ? isRefund
            ? `merchant_refund_receivable:${intent.merchantId}`
            : `merchant_dispute_receivable:${intent.merchantId}`
          : `merchant_payable:${intent.merchantId}`,
        direction: "DEBIT",
        amountPaise: intent.netPaise,
      },
    ];
    if (intent.feePaise > 0) {
      reversalEntries.push({
        account: "fee_revenue:sandbox",
        direction: "DEBIT",
        amountPaise: intent.feePaise,
      });
    }
    if (intent.gstPaise > 0) {
      reversalEntries.push({
        account: "gst_output_payable",
        direction: "DEBIT",
        amountPaise: intent.gstPaise,
      });
    }
    reversalEntries.push({
      account: isRefund ? "partner_receivable:sandbox" : `dispute_hold:${intent.merchantId}`,
      direction: "CREDIT",
      amountPaise: intent.amountPaise,
    });

    journal = postJournal(db, {
      intentId,
      journalType: isRefund ? "REFUND_REVERSAL" : "DISPUTE_REVERSAL",
      reversalOfJournalId: captureJournal.id,
      description: `Immutable ${isRefund ? "refund" : "dispute"} reversal of ${captureJournal.id} (from ${intent.state})`,
      createdAt: ts,
      entries: reversalEntries,
    });
  }

  const eventId = `evt_${randomUUID()}`;
  db.prepare(
    `INSERT INTO payment_events (id, intent_id, from_state, to_state, journal_id, reason, actor, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    eventId,
    intentId,
    intent.state,
    targetState,
    journal.id,
    reason || `transition_${intent.state.toLowerCase()}_to_${targetState.toLowerCase()}`,
    actor,
    JSON.stringify({ journalType: journal.journalType, reversalOfJournalId: journal.reversalOfJournalId }),
    ts,
  );

  appendAudit(db, {
    actor,
    action: `PAYMENT_TRANSITION_${targetState}`,
    target: intentId,
    outcome: targetState,
    details: {
      fromState: intent.state,
      toState: targetState,
      journalId: journal.id,
      reversalOfJournalId: journal.reversalOfJournalId,
    },
  });

  return {
    intent: getPaymentIntent(db, intentId),
    journal,
  };
}
