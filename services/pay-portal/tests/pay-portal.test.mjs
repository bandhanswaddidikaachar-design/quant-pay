import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPayPortal } from "../src/server.mjs";

async function startTestPortal(options = {}) {
  const portal = createPayPortal({
    dbPath: options.dbPath ?? ":memory:",
    regulatory: options.regulatory,
  });
  const { url } = await portal.listen(0, "127.0.0.1");
  return { portal, url };
}

async function api(url, path, { method = "GET", headers = {}, body } = {}) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

test("1. Zero-sum double-entry invariant across PENDING -> AUTHORIZED -> CAPTURED -> SETTLED", async () => {
  const { portal, url } = await startTestPortal();
  try {
    // Float amounts must be rejected
    const floatRes = await api(url, "/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": "k-float-1" },
      body: { merchantId: "m_alpha", amountPaise: 100.5, rail: "SANDBOX_CARD" },
    });
    assert.equal(floatRes.status, 400);
    assert.equal(floatRes.json.code, "INVALID_AMOUNT_PAISE");

    // Create ₹1,000.00 (100000 paise) intent
    const createRes = await api(url, "/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": "k-create-1" },
      body: {
        merchantId: "m_alpha",
        customerRef: "cust_1",
        amountPaise: 100000,
        rail: "SANDBOX_CARD",
        description: "Order #1",
      },
    });
    assert.equal(createRes.status, 201);
    const intent = createRes.json.intent;
    assert.equal(intent.state, "PENDING");
    assert.equal(intent.amountPaise, 100000);
    assert.equal(intent.feePaise, 2000); // 2%
    assert.equal(intent.gstPaise, 360);  // 18% of 2000
    assert.equal(intent.netPaise, 97640);
    assert.equal(intent.sandboxOnly, true);

    // Invalid transition PENDING -> CAPTURED must fail
    const badTrans = await api(url, `/api/v1/payment-intents/${intent.id}/capture`, {
      method: "POST",
      headers: { "Idempotency-Key": "k-bad-cap" },
      body: {},
    });
    assert.equal(badTrans.status, 409);
    assert.equal(badTrans.json.code, "INVALID_STATE_TRANSITION");

    // Authorize
    const authRes = await api(url, `/api/v1/payment-intents/${intent.id}/authorize`, {
      method: "POST",
      headers: { "Idempotency-Key": "k-auth-1" },
      body: {},
    });
    assert.equal(authRes.status, 200);
    assert.equal(authRes.json.intent.state, "AUTHORIZED");
    assert.equal(authRes.json.journal.journalType, "AUTH_HOLD");

    let summary = (await api(url, "/api/v1/ledger/summary")).json;
    assert.equal(summary.balanced, true);
    assert.equal(summary.unbalancedJournals.length, 0);
    assert.equal(summary.totalDebitsPaise, summary.totalCreditsPaise);

    // Capture
    const capRes = await api(url, `/api/v1/payment-intents/${intent.id}/capture`, {
      method: "POST",
      headers: { "Idempotency-Key": "k-cap-1" },
      body: {},
    });
    assert.equal(capRes.status, 200);
    assert.equal(capRes.json.intent.state, "CAPTURED");
    assert.equal(capRes.json.journal.journalType, "CAPTURE");

    summary = (await api(url, "/api/v1/ledger/summary")).json;
    assert.equal(summary.balanced, true);
    assert.equal(summary.totalDebitsPaise, summary.totalCreditsPaise);
    const byAcc = new Map(summary.accounts.map((a) => [a.account, a]));
    assert.equal(byAcc.get("partner_receivable:sandbox").netPaise, 100000);
    assert.equal(byAcc.get("merchant_payable:m_alpha").netPaise, -97640);
    assert.equal(byAcc.get("fee_revenue:sandbox").netPaise, -2000);
    assert.equal(byAcc.get("gst_output_payable").netPaise, -360);
    assert.equal(byAcc.get("auth_hold_receivable:m_alpha").netPaise, 0);
    assert.equal(byAcc.get("auth_hold_liability:m_alpha").netPaise, 0);

    // Settle
    const setRes = await api(url, `/api/v1/payment-intents/${intent.id}/settle`, {
      method: "POST",
      headers: { "Idempotency-Key": "k-settle-1" },
      body: {},
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.json.intent.state, "SETTLED");
    assert.equal(setRes.json.journal.journalType, "SETTLEMENT");

    summary = (await api(url, "/api/v1/ledger/summary")).json;
    assert.equal(summary.balanced, true);
    assert.equal(summary.totalDebitsPaise, summary.totalCreditsPaise);
    const byAccSettled = new Map(summary.accounts.map((a) => [a.account, a]));
    assert.equal(byAccSettled.get("merchant_payable:m_alpha").netPaise, 0);
    assert.equal(byAccSettled.get("partner_receivable:sandbox").netPaise, 2360); // fee + GST remaining
  } finally {
    await portal.close();
  }
});

test("2. Idempotency-Key enforcement: missing key 400, exact replay, and conflicting payload 409", async () => {
  const { portal, url } = await startTestPortal();
  try {
    // Missing header -> 400
    const missing = await api(url, "/api/v1/payment-intents", {
      method: "POST",
      body: { merchantId: "m_idem", amountPaise: 50000, rail: "SANDBOX_CARD" },
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.code, "IDEMPOTENCY_KEY_REQUIRED");

    // First call
    const first = await api(url, "/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": "idem-abc-123" },
      body: { merchantId: "m_idem", amountPaise: 50000, rail: "SANDBOX_CARD" },
    });
    assert.equal(first.status, 201);
    assert.equal(first.headers.get("idempotency-replayed"), "false");

    // Exact replay (with different JSON key order) -> returns exact original intent, no duplicate row
    const replay = await api(url, "/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": "idem-abc-123" },
      body: { rail: "SANDBOX_CARD", amountPaise: 50000, merchantId: "m_idem" },
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get("idempotency-replayed"), "true");
    assert.equal(replay.json.intent.id, first.json.intent.id);

    const list = await api(url, "/api/v1/payment-intents");
    assert.equal(list.json.count, 1);

    // Conflicting payload on same Idempotency-Key -> 409
    const conflict = await api(url, "/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": "idem-abc-123" },
      body: { merchantId: "m_idem", amountPaise: 75000, rail: "SANDBOX_CARD" },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, "IDEMPOTENCY_CONFLICT");
  } finally {
    await portal.close();
  }
});

test("3. Immutable reversals (REFUNDED & DISPUTED) + append-only SQLite trigger protection", async () => {
  const { portal, url } = await startTestPortal();
  try {
    // Intent A: CAPTURED -> REFUNDED
    const piA = (
      await api(url, "/api/v1/payment-intents", {
        method: "POST",
        headers: { "Idempotency-Key": "rev-a-create" },
        body: { merchantId: "m_rev", amountPaise: 200000, rail: "SANDBOX_NETBANKING" },
      })
    ).json.intent;
    await api(url, `/api/v1/payment-intents/${piA.id}/authorize`, {
      method: "POST",
      headers: { "Idempotency-Key": "rev-a-auth" },
      body: {},
    });
    const capA = (
      await api(url, `/api/v1/payment-intents/${piA.id}/capture`, {
        method: "POST",
        headers: { "Idempotency-Key": "rev-a-cap" },
        body: {},
      })
    ).json.journal;

    const refundA = await api(url, `/api/v1/payment-intents/${piA.id}/refund`, {
      method: "POST",
      headers: { "Idempotency-Key": "rev-a-refund" },
      body: { reason: "Customer requested refund" },
    });
    assert.equal(refundA.status, 200);
    assert.equal(refundA.json.intent.state, "REFUNDED");
    assert.equal(refundA.json.journal.journalType, "REFUND_REVERSAL");
    assert.equal(refundA.json.journal.reversalOfJournalId, capA.id);

    // Intent B: CAPTURED -> SETTLED -> DISPUTED
    const piB = (
      await api(url, "/api/v1/payment-intents", {
        method: "POST",
        headers: { "Idempotency-Key": "rev-b-create" },
        body: { merchantId: "m_rev", amountPaise: 150000, rail: "SANDBOX_CARD" },
      })
    ).json.intent;
    await api(url, `/api/v1/payment-intents/${piB.id}/authorize`, {
      method: "POST",
      headers: { "Idempotency-Key": "rev-b-auth" },
      body: {},
    });
    const capB = (
      await api(url, `/api/v1/payment-intents/${piB.id}/capture`, {
        method: "POST",
        headers: { "Idempotency-Key": "rev-b-cap" },
        body: {},
      })
    ).json.journal;
    await api(url, `/api/v1/payment-intents/${piB.id}/settle`, {
      method: "POST",
      headers: { "Idempotency-Key": "rev-b-settle" },
      body: {},
    });

    const disputeB = await api(url, `/api/v1/payment-intents/${piB.id}/dispute`, {
      method: "POST",
      headers: { "Idempotency-Key": "rev-b-dispute" },
      body: { reason: "Chargeback reason code 10.4" },
    });
    assert.equal(disputeB.status, 200);
    assert.equal(disputeB.json.intent.state, "DISPUTED");
    assert.equal(disputeB.json.journal.journalType, "DISPUTE_REVERSAL");
    assert.equal(disputeB.json.journal.reversalOfJournalId, capB.id);

    // Original journals remain intact and global ledger stays strictly zero-sum
    const journalsA = (await api(url, `/api/v1/ledger/journals?intentId=${piA.id}`)).json.journals;
    assert.equal(journalsA.length, 3); // AUTH_HOLD, CAPTURE, REFUND_REVERSAL
    const summary = (await api(url, "/api/v1/ledger/summary")).json;
    assert.equal(summary.balanced, true);
    assert.equal(summary.totalDebitsPaise, summary.totalCreditsPaise);

    // Verify SQLite append-only triggers reject destructive UPDATE / DELETE
    assert.throws(() => {
      portal.db.prepare("UPDATE ledger_entries SET amount_paise = 1 WHERE intent_id = ?").run(piA.id);
    }, /append-only/);
    assert.throws(() => {
      portal.db.prepare("DELETE FROM ledger_journals WHERE id = ?").run(capA.id);
    }, /append-only/);
    assert.throws(() => {
      portal.db.prepare("UPDATE payment_intents SET amount_paise = 999 WHERE id = ?").run(piA.id);
    }, /immutable/);
    assert.throws(() => {
      portal.db.prepare("DELETE FROM payment_events WHERE intent_id = ?").run(piA.id);
    }, /append-only/);
  } finally {
    await portal.close();
  }
});

test("4. Settlement reconciliation engine detects mismatches and routes to auditable exception queue", async () => {
  const { portal, url } = await startTestPortal();
  try {
    // Create 3 captured/settled intents + 1 pending intent
    const createAndAdvance = async (keyPrefix, amountPaise, finalStep) => {
      const pi = (
        await api(url, "/api/v1/payment-intents", {
          method: "POST",
          headers: { "Idempotency-Key": `${keyPrefix}-create` },
          body: { merchantId: "m_recon", amountPaise, rail: "SANDBOX_CARD" },
        })
      ).json.intent;
      if (finalStep === "PENDING") return pi;
      await api(url, `/api/v1/payment-intents/${pi.id}/authorize`, {
        method: "POST",
        headers: { "Idempotency-Key": `${keyPrefix}-auth` },
        body: {},
      });
      await api(url, `/api/v1/payment-intents/${pi.id}/capture`, {
        method: "POST",
        headers: { "Idempotency-Key": `${keyPrefix}-cap` },
        body: {},
      });
      if (finalStep === "SETTLED") {
        await api(url, `/api/v1/payment-intents/${pi.id}/settle`, {
          method: "POST",
          headers: { "Idempotency-Key": `${keyPrefix}-settle` },
          body: {},
        });
      }
      return (await api(url, `/api/v1/payment-intents/${pi.id}`)).json.intent;
    };

    const piMatched = await createAndAdvance("r1", 100000, "SETTLED");
    const piDrift = await createAndAdvance("r2", 50000, "CAPTURED");
    const piMissingExt = await createAndAdvance("r3", 30000, "CAPTURED");
    const piPending = await createAndAdvance("r4", 20000, "PENDING");

    // Run clean matched batch (when excluding missing external)
    const cleanRun = await api(url, "/api/v1/reconciliations/run", {
      method: "POST",
      headers: { "Idempotency-Key": "recon-clean" },
      body: {
        batchRef: "batch_clean_01",
        includeMissingExternal: false,
        records: [
          {
            settlement_ref: "stl_1",
            intent_id: piMatched.id,
            external_status: "SETTLED",
            amount_paise: 100000,
            net_paise: piMatched.netPaise,
            currency: "INR",
          },
        ],
      },
    });
    assert.equal(cleanRun.status, 201);
    assert.equal(cleanRun.json.run.status, "MATCHED");
    assert.equal(cleanRun.json.run.matchedCount, 1);
    assert.equal(cleanRun.json.run.exceptionCount, 0);

    // Run mismatch batch covering all 5 break classes
    const mismatchRun = await api(url, "/api/v1/reconciliations/run", {
      method: "POST",
      headers: { "Idempotency-Key": "recon-mismatch" },
      body: {
        batchRef: "batch_breaks_02",
        sourceName: "sandbox-bank-sftp",
        records: [
          // 1. Exact match + duplicate line -> DUPLICATE_EXTERNAL
          {
            settlement_ref: "stl_match_1",
            intent_id: piMatched.id,
            external_status: "SETTLED",
            amount_paise: 100000,
            currency: "INR",
          },
          {
            settlement_ref: "stl_dup_1",
            intent_id: piMatched.id,
            external_status: "SETTLED",
            amount_paise: 100000,
            currency: "INR",
          },
          // 2. 1 paisa drift -> AMOUNT_MISMATCH
          {
            settlement_ref: "stl_drift_2",
            intent_id: piDrift.id,
            external_status: "SETTLED",
            amount_paise: 49999,
            currency: "INR",
          },
          // 3. External claims SETTLED for PENDING intent -> STATUS_MISMATCH
          {
            settlement_ref: "stl_status_4",
            intent_id: piPending.id,
            external_status: "SETTLED",
            amount_paise: 20000,
            currency: "INR",
          },
          // 4. Unknown intent -> MISSING_INTERNAL
          {
            settlement_ref: "stl_unknown_999",
            intent_id: "pi_does_not_exist",
            external_status: "SETTLED",
            amount_paise: 12345,
            currency: "INR",
          },
          // 5. piMissingExt omitted -> MISSING_EXTERNAL
        ],
      },
    });

    assert.equal(mismatchRun.status, 201);
    assert.equal(mismatchRun.json.run.status, "EXCEPTIONS_DETECTED");
    const types = new Set(mismatchRun.json.exceptions.map((e) => e.exceptionType));
    assert.deepEqual(
      types,
      new Set([
        "DUPLICATE_EXTERNAL",
        "AMOUNT_MISMATCH",
        "STATUS_MISMATCH",
        "MISSING_INTERNAL",
        "MISSING_EXTERNAL",
      ]),
    );

    const driftExc = mismatchRun.json.exceptions.find((e) => e.exceptionType === "AMOUNT_MISMATCH");
    assert.equal(driftExc.deltaPaise, -1);
    assert.equal(driftExc.resolutionState, "OPEN");

    // Append resolution without mutating exception row
    const resAck = await api(url, `/api/v1/reconciliations/exceptions/${driftExc.id}/resolve`, {
      method: "POST",
      headers: { "Idempotency-Key": "ack-drift-1" },
      body: { action: "RESOLVED", note: "Partner confirmed 1 paisa rounding adjustment", actor: "finance-ops" },
    });
    assert.equal(resAck.status, 201);

    const excList = await api(url, `/api/v1/reconciliations/exceptions?runId=${mismatchRun.json.run.id}`);
    const updatedDrift = excList.json.exceptions.find((e) => e.id === driftExc.id);
    assert.equal(updatedDrift.resolutionState, "RESOLVED");
    assert.equal(updatedDrift.resolutions.length, 1);
    assert.equal(piMissingExt.id !== "", true);
  } finally {
    await portal.close();
  }
});

test("5. SQLite WAL persistence across process restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quant-pay-wal-"));
  const dbPath = join(dir, "pay-portal.sqlite");
  let createdIntentId;

  try {
    // Boot #1
    const boot1 = await startTestPortal({ dbPath });
    const modeRow = boot1.portal.db.prepare("PRAGMA journal_mode;").get();
    assert.equal(modeRow.journal_mode.toLowerCase(), "wal");

    const createRes = await api(boot1.url, "/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": "wal-create-1" },
      body: { merchantId: "m_wal", amountPaise: 250000, rail: "SANDBOX_CARD" },
    });
    assert.equal(createRes.status, 201);
    createdIntentId = createRes.json.intent.id;

    await api(boot1.url, `/api/v1/payment-intents/${createdIntentId}/authorize`, {
      method: "POST",
      headers: { "Idempotency-Key": "wal-auth-1" },
      body: {},
    });
    await api(boot1.url, `/api/v1/payment-intents/${createdIntentId}/capture`, {
      method: "POST",
      headers: { "Idempotency-Key": "wal-cap-1" },
      body: {},
    });
    await boot1.portal.close();

    // Boot #2 on same SQLite WAL file
    const boot2 = await startTestPortal({ dbPath });
    try {
      const fetched = await api(boot2.url, `/api/v1/payment-intents/${createdIntentId}`);
      assert.equal(fetched.status, 200);
      assert.equal(fetched.json.intent.state, "CAPTURED");
      assert.equal(fetched.json.journals.length, 2);

      // Idempotency key also survived restart
      const replay = await api(boot2.url, "/api/v1/payment-intents", {
        method: "POST",
        headers: { "Idempotency-Key": "wal-create-1" },
        body: { merchantId: "m_wal", amountPaise: 250000, rail: "SANDBOX_CARD" },
      });
      assert.equal(replay.status, 201);
      assert.equal(replay.headers.get("idempotency-replayed"), "true");
      assert.equal(replay.json.intent.id, createdIntentId);

      const summary = (await api(boot2.url, "/api/v1/ledger/summary")).json;
      assert.equal(summary.balanced, true);
      assert.equal(summary.totalDebitsPaise, summary.totalCreditsPaise);
    } finally {
      await boot2.portal.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. Hard India Regulatory Feature Gate returns 451 REGULATORY_APPROVAL_REQUIRED by default on UPI & Wallet", async () => {
  const { portal, url } = await startTestPortal();
  try {
    const regStatus = await api(url, "/api/v1/regulatory/status");
    assert.equal(regStatus.status, 200);
    assert.equal(regStatus.json.regulatedUpiEnabled, false);
    assert.equal(regStatus.json.regulatedWalletEnabled, false);

    // Direct UPI rail on payment-intents -> 451
    const upiIntent = await api(url, "/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": "gate-upi-1" },
      body: { merchantId: "m_gate", amountPaise: 50000, rail: "UPI" },
    });
    assert.equal(upiIntent.status, 451);
    assert.equal(upiIntent.json.code, "REGULATORY_APPROVAL_REQUIRED");

    // Direct Wallet rail on payment-intents -> 451
    const walletIntent = await api(url, "/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": "gate-wallet-1" },
      body: { merchantId: "m_gate", amountPaise: 50000, rail: "WALLET" },
    });
    assert.equal(walletIntent.status, 451);
    assert.equal(walletIntent.json.code, "REGULATORY_APPROVAL_REQUIRED");

    // Dedicated endpoints -> 451
    const upiEndpoint = await api(url, "/api/v1/upi/intents", { method: "POST", body: {} });
    assert.equal(upiEndpoint.status, 451);
    assert.equal(upiEndpoint.json.code, "REGULATORY_APPROVAL_REQUIRED");

    const walletEndpoint = await api(url, "/api/v1/wallet/intents", { method: "POST", body: {} });
    assert.equal(walletEndpoint.status, 451);
    assert.equal(walletEndpoint.json.code, "REGULATORY_APPROVAL_REQUIRED");

    // Zero intents were created while gated
    const list = await api(url, "/api/v1/payment-intents");
    assert.equal(list.json.count, 0);
  } finally {
    await portal.close();
  }

  // Unlocked only when explicit approval flags are enabled
  const unlocked = await startTestPortal({
    regulatory: { regulatedUpiEnabled: true, regulatedWalletEnabled: true },
  });
  try {
    const upiOk = await api(unlocked.url, "/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": "gate-upi-open" },
      body: { merchantId: "m_gate", amountPaise: 10000, rail: "UPI" },
    });
    assert.equal(upiOk.status, 201);
    assert.equal(upiOk.json.intent.rail, "UPI");

    const walletOk = await api(unlocked.url, "/api/v1/wallet/intents", {
      method: "POST",
      headers: { "Idempotency-Key": "gate-wallet-open" },
      body: { merchantId: "m_gate", amountPaise: 10000 },
    });
    assert.equal(walletOk.status, 201);
    assert.equal(walletOk.json.intent.rail, "WALLET");
  } finally {
    await unlocked.portal.close();
  }
});

test("7. Merchant Checkout & Reconciliation Web UI serves cleanly with SANDBOX banner and tabular-nums", async () => {
  const { portal, url } = await startTestPortal();
  try {
    const html = await api(url, "/");
    assert.equal(html.status, 200);
    assert.equal(html.headers.get("x-quantpay-mode"), "SANDBOX_ONLY_ZERO_REAL_MONEY");
    assert.match(html.text, /SANDBOX MODE/);
    assert.match(html.text, /ZERO REAL MONEY/);

    const css = await api(url, "/styles.css");
    assert.equal(css.status, 200);
    assert.match(css.text, /tabular-nums/);

    const js = await api(url, "/app.mjs");
    assert.equal(js.status, 200);
    assert.match(js.text, /Intl\.NumberFormat\("en-IN"/);
  } finally {
    await portal.close();
  }
});
