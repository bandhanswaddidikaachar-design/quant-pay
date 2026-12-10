/**
 * Settlement Reconciliation Engine & Auditable Exception Queue.
 *
 * Compares internal ledger/payment-intent state against external gateway/bank
 * settlement records and routes every mismatch into `reconciliation_exceptions`:
 *   - DUPLICATE_EXTERNAL : Same intent_id appears more than once in external batch
 *   - MISSING_INTERNAL   : External settlement record references unknown intent_id
 *   - MISSING_EXTERNAL   : Internal CAPTURED/SETTLED intent missing from external batch
 *   - AMOUNT_MISMATCH    : Gross/fee/net paise drift (even 1 paisa)
 *   - STATUS_MISMATCH    : External status conflicts with internal state machine
 */

import { randomUUID } from "node:crypto";
import { nowIso } from "./store.mjs";
import { listPaymentIntents, getPaymentIntent } from "./payments.mjs";

export function parseSettlementCsv(csvText) {
  if (typeof csvText !== "string" || csvText.trim().length === 0) {
    throw Object.assign(new Error("CSV settlement payload is empty"), {
      status: 400,
      code: "INVALID_SETTLEMENT_CSV",
    });
  }
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length < 2) {
    throw Object.assign(new Error("CSV must include header row and at least one record"), {
      status: 400,
      code: "INVALID_SETTLEMENT_CSV",
    });
  }
  const headers = lines[0].split(",").map((h) => h.trim());
  const records = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split(",").map((c) => c.trim());
    const row = {};
    for (let j = 0; j < headers.length; j += 1) {
      row[headers[j]] = cols[j] ?? "";
    }
    records.push({
      settlement_ref: row.settlement_ref || `csv_line_${i}`,
      intent_id: row.intent_id || "",
      external_status: (row.external_status || "SETTLED").toUpperCase(),
      amount_paise: Number(row.amount_paise),
      net_paise: row.net_paise !== undefined && row.net_paise !== "" ? Number(row.net_paise) : undefined,
      currency: (row.currency || "INR").toUpperCase(),
    });
  }
  return records;
}

function validateExternalRecord(record, index) {
  if (!record || typeof record !== "object") {
    throw Object.assign(new Error(`External settlement record[${index}] must be an object`), {
      status: 400,
      code: "INVALID_SETTLEMENT_RECORD",
    });
  }
  const intentId = typeof record.intent_id === "string" ? record.intent_id.trim() : "";
  if (!intentId) {
    throw Object.assign(new Error(`External settlement record[${index}] missing intent_id`), {
      status: 400,
      code: "INVALID_SETTLEMENT_RECORD",
    });
  }
  const amountPaise = record.amount_paise;
  if (typeof amountPaise !== "number" || !Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    throw Object.assign(
      new Error(`External settlement record[${index}] amount_paise must be a positive integer`),
      {
        status: 400,
        code: "INVALID_SETTLEMENT_RECORD",
      },
    );
  }
  return {
    settlementRef:
      typeof record.settlement_ref === "string" && record.settlement_ref.trim()
        ? record.settlement_ref.trim()
        : `ext_ref_${index + 1}`,
    intentId,
    externalStatus:
      typeof record.external_status === "string" && record.external_status.trim()
        ? record.external_status.trim().toUpperCase()
        : "SETTLED",
    amountPaise,
    netPaise:
      record.net_paise !== undefined && record.net_paise !== null
        ? Number(record.net_paise)
        : null,
    currency:
      typeof record.currency === "string" && record.currency.trim()
        ? record.currency.trim().toUpperCase()
        : "INR",
  };
}

export function runReconciliation(
  db,
  { batchRef = `batch_${Date.now()}`, sourceName = "sandbox-gateway-file", records, csv = null, includeMissingExternal = true },
) {
  const rawRecords = csv ? parseSettlementCsv(csv) : records;
  if (!Array.isArray(rawRecords)) {
    throw Object.assign(new Error("records array (or csv string) is required"), {
      status: 400,
      code: "INVALID_SETTLEMENT_BATCH",
    });
  }

  const normalized = rawRecords.map(validateExternalRecord);
  const runId = `rec_${randomUUID()}`;
  const ts = nowIso();

  const internalAll = listPaymentIntents(db, { limit: 500 });
  const internalCapturedOrSettled = internalAll.filter(
    (i) => i.state === "CAPTURED" || i.state === "SETTLED",
  );

  const exceptions = [];
  const matched = [];
  const seenIntentRefs = new Map();

  // Group external lines by intent_id to catch duplicates first.
  for (const line of normalized) {
    const list = seenIntentRefs.get(line.intentId) ?? [];
    list.push(line);
    seenIntentRefs.set(line.intentId, list);
  }

  for (const [intentId, lines] of seenIntentRefs.entries()) {
    const internal = getPaymentIntent(db, intentId);

    if (lines.length > 1) {
      for (let i = 1; i < lines.length; i += 1) {
        const dup = lines[i];
        exceptions.push({
          id: `rex_${randomUUID()}`,
          runId,
          exceptionType: "DUPLICATE_EXTERNAL",
          severity: "CRITICAL",
          intentId,
          settlementRef: dup.settlementRef,
          internalAmountPaise: internal ? internal.amountPaise : null,
          externalAmountPaise: dup.amountPaise,
          deltaPaise: dup.amountPaise,
          details: {
            occurrence: i + 1,
            totalOccurrences: lines.length,
            firstSettlementRef: lines[0].settlementRef,
            duplicateSettlementRef: dup.settlementRef,
          },
          createdAt: ts,
        });
      }
    }

    const primary = lines[0];
    if (!internal) {
      exceptions.push({
        id: `rex_${randomUUID()}`,
        runId,
        exceptionType: "MISSING_INTERNAL",
        severity: "CRITICAL",
        intentId,
        settlementRef: primary.settlementRef,
        internalAmountPaise: null,
        externalAmountPaise: primary.amountPaise,
        deltaPaise: primary.amountPaise,
        details: {
          reason: "External settlement line references an intent not present in internal ledger",
          externalStatus: primary.externalStatus,
        },
        createdAt: ts,
      });
      continue;
    }

    const statusCompatible =
      (primary.externalStatus === "SETTLED" &&
        (internal.state === "CAPTURED" || internal.state === "SETTLED")) ||
      (primary.externalStatus === "CAPTURED" && internal.state === "CAPTURED") ||
      (primary.externalStatus === "REFUNDED" && internal.state === "REFUNDED");

    if (!statusCompatible) {
      exceptions.push({
        id: `rex_${randomUUID()}`,
        runId,
        exceptionType: "STATUS_MISMATCH",
        severity: "HIGH",
        intentId,
        settlementRef: primary.settlementRef,
        internalAmountPaise: internal.amountPaise,
        externalAmountPaise: primary.amountPaise,
        deltaPaise: primary.amountPaise - internal.amountPaise,
        details: {
          internalState: internal.state,
          externalStatus: primary.externalStatus,
        },
        createdAt: ts,
      });
      continue;
    }

    const grossMismatch = primary.amountPaise !== internal.amountPaise;
    const netMismatch = primary.netPaise !== null && primary.netPaise !== internal.netPaise;
    const currencyMismatch = primary.currency !== internal.currency;

    if (grossMismatch || netMismatch || currencyMismatch) {
      exceptions.push({
        id: `rex_${randomUUID()}`,
        runId,
        exceptionType: "AMOUNT_MISMATCH",
        severity: "HIGH",
        intentId,
        settlementRef: primary.settlementRef,
        internalAmountPaise: internal.amountPaise,
        externalAmountPaise: primary.amountPaise,
        deltaPaise: primary.amountPaise - internal.amountPaise,
        details: {
          internalGrossPaise: internal.amountPaise,
          externalGrossPaise: primary.amountPaise,
          internalNetPaise: internal.netPaise,
          externalNetPaise: primary.netPaise,
          internalCurrency: internal.currency,
          externalCurrency: primary.currency,
        },
        createdAt: ts,
      });
      continue;
    }

    if (lines.length === 1) {
      matched.push({
        intentId,
        settlementRef: primary.settlementRef,
        amountPaise: internal.amountPaise,
        netPaise: internal.netPaise,
        internalState: internal.state,
        externalStatus: primary.externalStatus,
      });
    }
  }

  if (includeMissingExternal) {
    for (const internal of internalCapturedOrSettled) {
      if (!seenIntentRefs.has(internal.id)) {
        exceptions.push({
          id: `rex_${randomUUID()}`,
          runId,
          exceptionType: "MISSING_EXTERNAL",
          severity: "MEDIUM",
          intentId: internal.id,
          settlementRef: null,
          internalAmountPaise: internal.amountPaise,
          externalAmountPaise: 0,
          deltaPaise: -internal.amountPaise,
          details: {
            internalState: internal.state,
            reason: "Internal captured/settled intent omitted from external settlement file",
          },
          createdAt: ts,
        });
      }
    }
  }

  const status = exceptions.length === 0 ? "MATCHED" : "EXCEPTIONS_DETECTED";

  db.prepare(
    `INSERT INTO reconciliation_runs (
       id, batch_ref, source_name, total_internal, total_external, matched_count, exception_count, status, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    runId,
    batchRef,
    sourceName,
    internalCapturedOrSettled.length,
    normalized.length,
    matched.length,
    exceptions.length,
    status,
    ts,
  );

  const insertExc = db.prepare(
    `INSERT INTO reconciliation_exceptions (
       id, run_id, exception_type, severity, intent_id, settlement_ref,
       internal_amount_paise, external_amount_paise, delta_paise, details_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const exc of exceptions) {
    insertExc.run(
      exc.id,
      exc.runId,
      exc.exceptionType,
      exc.severity,
      exc.intentId,
      exc.settlementRef,
      exc.internalAmountPaise,
      exc.externalAmountPaise,
      exc.deltaPaise,
      JSON.stringify(exc.details),
      exc.createdAt,
    );
  }

  return {
    run: {
      id: runId,
      batchRef,
      sourceName,
      totalInternal: internalCapturedOrSettled.length,
      totalExternal: normalized.length,
      matchedCount: matched.length,
      exceptionCount: exceptions.length,
      status,
      createdAt: ts,
    },
    matched,
    exceptions: listReconciliationExceptions(db, { runId }),
  };
}

export function listReconciliationRuns(db, { limit = 50 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  return db
    .prepare(
      `SELECT id, batch_ref, source_name, total_internal, total_external, matched_count, exception_count, status, created_at
       FROM reconciliation_runs
       ORDER BY seq DESC
       LIMIT ?`,
    )
    .all(safeLimit)
    .map((r) => ({
      id: r.id,
      batchRef: r.batch_ref,
      sourceName: r.source_name,
      totalInternal: r.total_internal,
      totalExternal: r.total_external,
      matchedCount: r.matched_count,
      exceptionCount: r.exception_count,
      status: r.status,
      createdAt: r.created_at,
    }));
}

export function listReconciliationExceptions(db, { runId = null, limit = 200 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const rows = runId
    ? db
        .prepare(
          `SELECT * FROM reconciliation_exceptions WHERE run_id = ? ORDER BY seq DESC LIMIT ?`,
        )
        .all(runId, safeLimit)
    : db
        .prepare(`SELECT * FROM reconciliation_exceptions ORDER BY seq DESC LIMIT ?`)
        .all(safeLimit);

  const getResolutions = db.prepare(
    `SELECT id, action, note, actor, created_at
     FROM reconciliation_resolutions
     WHERE exception_id = ?
     ORDER BY seq ASC`,
  );

  return rows.map((r) => {
    const resolutions = getResolutions.all(r.id).map((res) => ({
      id: res.id,
      action: res.action,
      note: res.note,
      actor: res.actor,
      createdAt: res.created_at,
    }));
    const latestResolution = resolutions.length > 0 ? resolutions[resolutions.length - 1] : null;
    return {
      id: r.id,
      runId: r.run_id,
      exceptionType: r.exception_type,
      severity: r.severity,
      intentId: r.intent_id,
      settlementRef: r.settlement_ref,
      internalAmountPaise: r.internal_amount_paise,
      externalAmountPaise: r.external_amount_paise,
      deltaPaise: r.delta_paise,
      details: JSON.parse(r.details_json || "{}"),
      resolutionState: latestResolution ? latestResolution.action : "OPEN",
      resolutions,
      createdAt: r.created_at,
    };
  });
}

export function appendExceptionResolution(db, { exceptionId, action = "ACKNOWLEDGED", note, actor = "recon-operator" }) {
  const existing = db
    .prepare(`SELECT id FROM reconciliation_exceptions WHERE id = ?`)
    .get(exceptionId);
  if (!existing) {
    throw Object.assign(new Error(`Reconciliation exception "${exceptionId}" not found`), {
      status: 404,
      code: "EXCEPTION_NOT_FOUND",
    });
  }
  const normalizedAction = typeof action === "string" ? action.trim().toUpperCase() : "";
  if (!["ACKNOWLEDGED", "RESOLVED", "ESCALATED"].includes(normalizedAction)) {
    throw Object.assign(new Error("action must be ACKNOWLEDGED, RESOLVED, or ESCALATED"), {
      status: 400,
      code: "INVALID_RESOLUTION_ACTION",
    });
  }
  const cleanNote = typeof note === "string" && note.trim() ? note.trim().slice(0, 500) : "Operator review logged";
  const resId = `rres_${randomUUID()}`;
  const ts = nowIso();
  db.prepare(
    `INSERT INTO reconciliation_resolutions (id, exception_id, action, note, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(resId, exceptionId, normalizedAction, cleanNote, actor, ts);

  return {
    id: resId,
    exceptionId,
    action: normalizedAction,
    note: cleanNote,
    actor,
    createdAt: ts,
  };
}
