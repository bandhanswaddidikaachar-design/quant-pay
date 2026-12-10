const inrFormatter = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function formatPaise(paise) {
  if (typeof paise !== "number" || !Number.isFinite(paise)) return "-";
  return inrFormatter.format(paise / 100);
}

function makeKey(prefix) {
  const rand = globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${rand}`;
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code || "HTTP_ERROR";
    err.data = data;
    throw err;
  }
  return { status: res.status, data };
}

function showAlert(kind, text) {
  const el = document.getElementById("alert-banner");
  el.className = `alert-banner ${kind}`;
  el.textContent = text;
  el.hidden = false;
}

function clearAlert() {
  const el = document.getElementById("alert-banner");
  el.hidden = true;
  el.textContent = "";
}

function createStatusIcon(state) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");

  const path = document.createElementNS(ns, "path");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.7");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");

  if (state === "CAPTURED" || state === "SETTLED") {
    path.setAttribute("d", "M3.5 8.5 6.5 11.5 12.5 4.5");
  } else if (state === "AUTHORIZED") {
    path.setAttribute("d", "M8 4v4l2.5 1.5M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0Z");
  } else if (state === "REFUNDED") {
    path.setAttribute("d", "M5 5 2.5 7.5 5 10M3 7.5h7a3.5 3.5 0 1 1 0 7H8");
  } else if (state === "DISPUTED") {
    path.setAttribute("d", "M3.5 14V3m0 0h8l-1.5 2.5L11.5 8h-8");
  } else {
    path.setAttribute("d", "M8 10.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z");
  }
  svg.appendChild(path);
  return svg;
}

function renderStatusChip(state) {
  const span = document.createElement("span");
  span.className = `status-chip status-${state}`;
  span.appendChild(createStatusIcon(state));
  const label = document.createElement("span");
  label.textContent = state;
  span.appendChild(label);
  return span;
}

let cachedIntents = [];

function renderRegulatory(reg) {
  const upi = document.getElementById("gate-upi");
  const wallet = document.getElementById("gate-wallet");
  upi.className = `reg-chip ${reg.regulatedUpiEnabled ? "unlocked" : "locked"}`;
  upi.textContent = reg.regulatedUpiEnabled ? "UPI: ENABLED" : "UPI: LOCKED (451)";
  wallet.className = `reg-chip ${reg.regulatedWalletEnabled ? "unlocked" : "locked"}`;
  wallet.textContent = reg.regulatedWalletEnabled ? "WALLET: ENABLED" : "WALLET: LOCKED (451)";
}

function renderKpis(intents, summary, exceptions) {
  const captured = intents.filter((i) => i.state === "CAPTURED" || i.state === "SETTLED");
  const settled = intents.filter((i) => i.state === "SETTLED");

  const capturedSum = captured.reduce((acc, i) => acc + i.amountPaise, 0);
  const settledSum = settled.reduce((acc, i) => acc + i.amountPaise, 0);

  document.getElementById("kpi-captured").textContent = formatPaise(capturedSum);
  document.getElementById("kpi-captured-count").textContent = `${captured.length} captured/settled intent(s)`;
  document.getElementById("kpi-settled").textContent = formatPaise(settledSum);
  document.getElementById("kpi-settled-count").textContent = `${settled.length} settled intent(s)`;

  document.getElementById("kpi-debits").textContent = formatPaise(summary.totalDebitsPaise);
  document.getElementById("kpi-invariant").textContent = summary.balanced
    ? `Balanced: Debits = Credits (${summary.unbalancedJournals.length} unbalanced)`
    : `UNBALANCED (${summary.unbalancedJournals.length})`;

  const statusTag = document.getElementById("ledger-status-tag");
  statusTag.textContent = summary.balanced
    ? `Zero-Sum Verified (${summary.journalCount} journals)`
    : "Ledger Unbalanced";

  const openExc = exceptions.filter((e) => e.resolutionState === "OPEN");
  document.getElementById("kpi-exceptions").textContent = String(exceptions.length);
  document.getElementById("kpi-exceptions-meta").textContent = `${openExc.length} open exception(s)`;
}

function renderIntents(intents) {
  const tbody = document.getElementById("intents-tbody");
  tbody.textContent = "";
  document.getElementById("intents-count").textContent = `${intents.length} intent(s)`;

  if (intents.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 7;
    td.className = "empty-cell";
    td.textContent = "No sandbox payment intents yet. Create one above to exercise the immutable ledger.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  const actionsByState = {
    PENDING: [{ label: "Authorize", action: "authorize", cls: "btn-primary" }],
    AUTHORIZED: [{ label: "Capture", action: "capture", cls: "btn-primary" }],
    CAPTURED: [
      { label: "Settle", action: "settle", cls: "btn-primary" },
      { label: "Refund (Reversal)", action: "refund", cls: "btn-secondary" },
      { label: "Dispute (Reversal)", action: "dispute", cls: "btn-danger" },
    ],
    SETTLED: [
      { label: "Refund (Reversal)", action: "refund", cls: "btn-secondary" },
      { label: "Dispute (Reversal)", action: "dispute", cls: "btn-danger" },
    ],
    REFUNDED: [],
    DISPUTED: [],
  };

  for (const intent of intents) {
    const tr = document.createElement("tr");

    const idTd = document.createElement("td");
    const idDiv = document.createElement("div");
    idDiv.className = "mono";
    idDiv.textContent = intent.id;
    const descDiv = document.createElement("div");
    descDiv.className = "sub-line";
    descDiv.textContent = intent.description || intent.customerRef;
    idTd.append(idDiv, descDiv);

    const merchTd = document.createElement("td");
    const mDiv = document.createElement("div");
    mDiv.textContent = intent.merchantId;
    const rDiv = document.createElement("div");
    rDiv.className = "sub-line mono";
    rDiv.textContent = intent.rail;
    merchTd.append(mDiv, rDiv);

    const stateTd = document.createElement("td");
    stateTd.appendChild(renderStatusChip(intent.state));

    const grossTd = document.createElement("td");
    grossTd.className = "num";
    grossTd.textContent = formatPaise(intent.amountPaise);

    const feeTd = document.createElement("td");
    feeTd.className = "num";
    feeTd.textContent = formatPaise(intent.feePaise + intent.gstPaise);

    const netTd = document.createElement("td");
    netTd.className = "num";
    netTd.textContent = formatPaise(intent.netPaise);

    const actionTd = document.createElement("td");
    const row = document.createElement("div");
    row.className = "action-row";
    const allowed = actionsByState[intent.state] || [];
    if (allowed.length === 0) {
      const span = document.createElement("span");
      span.className = "sub-line";
      span.textContent = "Terminal (reversed)";
      row.appendChild(span);
    } else {
      for (const act of allowed) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `btn btn-xs ${act.cls}`;
        btn.textContent = act.label;
        btn.addEventListener("click", () => handleTransition(intent.id, act.action));
        row.appendChild(btn);
      }
    }
    actionTd.appendChild(row);

    tr.append(idTd, merchTd, stateTd, grossTd, feeTd, netTd, actionTd);
    tbody.appendChild(tr);
  }
}

function renderJournals(journals) {
  const container = document.getElementById("journals-list");
  container.textContent = "";
  document.getElementById("journals-count").textContent = `${journals.length} journal(s)`;

  if (journals.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-cell";
    empty.textContent = "No double-entry journals posted yet.";
    container.appendChild(empty);
    return;
  }

  for (const j of journals) {
    const card = document.createElement("div");
    card.className = "journal-card";

    const head = document.createElement("div");
    head.className = "journal-head";

    const title = document.createElement("span");
    title.className = "mono";
    title.textContent = `${j.journalType} (${j.id.slice(0, 14)})`;

    const ref = document.createElement("span");
    ref.className = "sub-line mono";
    ref.textContent = j.reversalOfJournalId
      ? `Reversal of ${j.reversalOfJournalId.slice(0, 14)}`
      : `Intent ${j.intentId.slice(0, 14)}`;

    head.append(title, ref);

    const legs = document.createElement("div");
    legs.className = "journal-entries";
    for (const entry of j.entries) {
      const leg = document.createElement("div");
      leg.className = `journal-leg ${entry.direction === "DEBIT" ? "leg-dr" : "leg-cr"}`;
      const left = document.createElement("span");
      left.textContent = `${entry.direction === "DEBIT" ? "DR" : "CR"} ${entry.account}`;
      const right = document.createElement("span");
      right.className = "money";
      right.textContent = formatPaise(entry.amountPaise);
      leg.append(left, right);
      legs.appendChild(leg);
    }

    card.append(head, legs);
    container.appendChild(card);
  }
}

function renderExceptions(exceptions) {
  const tbody = document.getElementById("exceptions-tbody");
  tbody.textContent = "";
  document.getElementById("exceptions-count").textContent = `${exceptions.length} exception(s)`;

  if (exceptions.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 6;
    td.className = "empty-cell";
    td.textContent = "No reconciliation breaks detected.";
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const exc of exceptions) {
    const tr = document.createElement("tr");

    const typeTd = document.createElement("td");
    const tDiv = document.createElement("div");
    tDiv.className = "mono";
    tDiv.textContent = exc.exceptionType;
    const sDiv = document.createElement("div");
    sDiv.className = "sub-line";
    sDiv.textContent = `Severity: ${exc.severity}`;
    typeTd.append(tDiv, sDiv);

    const refTd = document.createElement("td");
    const iDiv = document.createElement("div");
    iDiv.className = "mono";
    iDiv.textContent = exc.intentId || "-";
    const rDiv = document.createElement("div");
    rDiv.className = "sub-line mono";
    rDiv.textContent = exc.settlementRef || "(no external ref)";
    refTd.append(iDiv, rDiv);

    const intTd = document.createElement("td");
    intTd.className = "num";
    intTd.textContent = exc.internalAmountPaise === null ? "-" : formatPaise(exc.internalAmountPaise);

    const extTd = document.createElement("td");
    extTd.className = "num";
    extTd.textContent = exc.externalAmountPaise === null ? "-" : formatPaise(exc.externalAmountPaise);

    const deltaTd = document.createElement("td");
    deltaTd.className = "num";
    deltaTd.textContent = exc.deltaPaise === null ? "-" : formatPaise(exc.deltaPaise);

    const statusTd = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = "mono-tag";
    badge.textContent = exc.resolutionState;
    statusTd.appendChild(badge);
    if (exc.resolutionState === "OPEN") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-xs btn-secondary";
      btn.textContent = "Acknowledge";
      btn.style.marginLeft = "6px";
      btn.addEventListener("click", () => handleResolveException(exc.id));
      statusTd.appendChild(btn);
    }

    tr.append(typeTd, refTd, intTd, extTd, deltaTd, statusTd);
    tbody.appendChild(tr);
  }
}

async function refreshAll() {
  try {
    const [regRes, intentsRes, summaryRes, journalsRes, excRes] = await Promise.all([
      apiFetch("/api/v1/regulatory/status"),
      apiFetch("/api/v1/payment-intents"),
      apiFetch("/api/v1/ledger/summary"),
      apiFetch("/api/v1/ledger/journals"),
      apiFetch("/api/v1/reconciliations/exceptions"),
    ]);

    cachedIntents = intentsRes.data.intents || [];
    renderRegulatory(regRes.data);
    renderKpis(cachedIntents, summaryRes.data, excRes.data.exceptions || []);
    renderIntents(cachedIntents);
    renderJournals(journalsRes.data.journals || []);
    renderExceptions(excRes.data.exceptions || []);
  } catch (err) {
    showAlert("error", `Failed to refresh sandbox portal: ${err.message}`);
  }
}

async function handleTransition(intentId, action) {
  clearAlert();
  try {
    await apiFetch(`/api/v1/payment-intents/${encodeURIComponent(intentId)}/${action}`, {
      method: "POST",
      headers: { "Idempotency-Key": makeKey(`ui-${action}`) },
      body: JSON.stringify({ actor: "sandbox-merchant-ui" }),
    });
    await refreshAll();
  } catch (err) {
    showAlert("error", `[${err.status || 500} ${err.code}] ${err.message}`);
  }
}

async function handleResolveException(exceptionId) {
  clearAlert();
  try {
    await apiFetch(`/api/v1/reconciliations/exceptions/${encodeURIComponent(exceptionId)}/resolve`, {
      method: "POST",
      headers: { "Idempotency-Key": makeKey("ui-recon-ack") },
      body: JSON.stringify({ action: "ACKNOWLEDGED", note: "Reviewed in sandbox workbench" }),
    });
    await refreshAll();
  } catch (err) {
    showAlert("error", `[${err.status || 500} ${err.code}] ${err.message}`);
  }
}

async function probeGate(path) {
  clearAlert();
  try {
    await apiFetch(path, {
      method: "POST",
      headers: { "Idempotency-Key": makeKey("ui-probe") },
      body: JSON.stringify({ merchantId: "merch_quantcooks_sbx", amountPaise: 50000 }),
    });
  } catch (err) {
    showAlert("error", `Regulatory Gate Enforced — HTTP ${err.status} ${err.code}: ${err.message}`);
  }
}

document.getElementById("amount-paise").addEventListener("input", (e) => {
  const val = Number(e.target.value);
  document.getElementById("amount-preview").textContent =
    Number.isSafeInteger(val) && val > 0 ? formatPaise(val) : "Invalid paise";
});

document.getElementById("create-intent-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  clearAlert();
  try {
    const payload = {
      merchantId: document.getElementById("merchant-id").value.trim(),
      customerRef: document.getElementById("customer-ref").value.trim(),
      amountPaise: Number(document.getElementById("amount-paise").value),
      rail: document.getElementById("payment-rail").value,
      description: document.getElementById("intent-description").value.trim(),
      currency: "INR",
    };
    const { data } = await apiFetch("/api/v1/payment-intents", {
      method: "POST",
      headers: { "Idempotency-Key": makeKey("ui-create") },
      body: JSON.stringify(payload),
    });
    showAlert("info", `Created sandbox intent ${data.intent.id} (${formatPaise(data.intent.amountPaise)})`);
    await refreshAll();
  } catch (err) {
    showAlert("error", `[HTTP ${err.status || 500} ${err.code}] ${err.message}`);
  }
});

document.getElementById("test-upi-gate-btn").addEventListener("click", () => probeGate("/api/v1/upi/intents"));
document.getElementById("test-wallet-gate-btn").addEventListener("click", () => probeGate("/api/v1/wallet/intents"));
document.getElementById("refresh-btn").addEventListener("click", () => {
  clearAlert();
  refreshAll();
});

document.getElementById("load-matching-batch-btn").addEventListener("click", () => {
  const active = cachedIntents.filter((i) => i.state === "CAPTURED" || i.state === "SETTLED");
  const records = active.map((i, idx) => ({
    settlement_ref: `sbx_stl_${idx + 1}`,
    intent_id: i.id,
    external_status: "SETTLED",
    amount_paise: i.amountPaise,
    net_paise: i.netPaise,
    currency: "INR",
  }));
  document.getElementById("recon-payload").value = JSON.stringify(
    { batchRef: `batch_match_${Date.now()}`, sourceName: "sandbox-bank-file", records },
    null,
    2,
  );
});

document.getElementById("load-mismatch-batch-btn").addEventListener("click", () => {
  const active = cachedIntents.filter((i) => i.state === "CAPTURED" || i.state === "SETTLED");
  const records = active.slice(0, 1).map((i) => ({
    settlement_ref: "sbx_stl_drift_1",
    intent_id: i.id,
    external_status: "SETTLED",
    amount_paise: i.amountPaise - 1, // 1 paisa drift
    currency: "INR",
  }));
  records.push({
    settlement_ref: "sbx_stl_orphan",
    intent_id: "pi_unknown_external_999",
    external_status: "SETTLED",
    amount_paise: 42000,
    currency: "INR",
  });
  document.getElementById("recon-payload").value = JSON.stringify(
    { batchRef: `batch_mismatch_${Date.now()}`, sourceName: "sandbox-bank-file", records },
    null,
    2,
  );
});

document.getElementById("run-recon-btn").addEventListener("click", async () => {
  clearAlert();
  try {
    const raw = document.getElementById("recon-payload").value.trim();
    const parsed = raw ? JSON.parse(raw) : { batchRef: `batch_${Date.now()}`, records: [] };
    const { data } = await apiFetch("/api/v1/reconciliations/run", {
      method: "POST",
      headers: { "Idempotency-Key": makeKey("ui-recon") },
      body: JSON.stringify(parsed),
    });
    showAlert(
      data.run.exceptionCount === 0 ? "info" : "error",
      `Reconciliation ${data.run.status}: ${data.run.matchedCount} matched, ${data.run.exceptionCount} exception(s).`,
    );
    await refreshAll();
  } catch (err) {
    showAlert("error", `[Recon Error] ${err.message}`);
  }
});

await refreshAll();
