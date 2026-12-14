/**
 * QuantPay Sandbox Portal — Zero-Dependency Node 24 ESM HTTP Server (ADR-011, ADR-031).
 */

import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

import { openStore } from "./store.mjs";
import { loadRegulatoryConfig, assertRailPermitted, isUpiRail, isWalletRail, normalizeRail } from "./regulatory.mjs";
import { extractIdempotencyKey, executeIdempotent } from "./idempotency.mjs";
import { listJournals, verifyZeroSum } from "./ledger.mjs";
import { createPaymentIntent, getPaymentIntent, listPaymentIntents, transitionPaymentIntent } from "./payments.mjs";
import {
  appendExceptionResolution,
  listReconciliationExceptions,
  listReconciliationRuns,
  runReconciliation,
} from "./reconciliation.mjs";

const MAX_BODY_BYTES = 1024 * 1024;
const WEB_ROOT = resolve(fileURLToPath(new URL("../../../apps/web", import.meta.url)));

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".mjs", "application/javascript; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".json", "application/json; charset=utf-8"],
]);

function applySecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self'; img-src 'self' data:; connect-src 'self' https://cloudflareinsights.com; frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader("X-QuantPay-Mode", "SANDBOX_ONLY_ZERO_REAL_MONEY");
}

function sendJson(res, status, body, extraHeaders = {}) {
  applySecurityHeaders(res);
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function sendStatic(res, filePath) {
  const ext = extname(filePath);
  const contentType = MIME_TYPES.get(ext) || "application/octet-stream";
  const body = readFileSync(filePath);
  applySecurityHeaders(res);
  res.writeHead(200, {
    "content-type": contentType,
    "content-length": body.length,
    "cache-control": "no-cache",
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectPromise(Object.assign(new Error("Request payload too large"), { status: 413, code: "PAYLOAD_TOO_LARGE" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolvePromise({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return rejectPromise(Object.assign(new Error("JSON body must be an object"), { status: 400, code: "INVALID_JSON" }));
        }
        return resolvePromise(parsed);
      } catch {
        return rejectPromise(Object.assign(new Error("Malformed JSON body"), { status: 400, code: "INVALID_JSON" }));
      }
    });
    req.on("error", rejectPromise);
  });
}

function sendError(res, err) {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  const code = err?.code || "INTERNAL_ERROR";
  const body = {
    error: code,
    code,
    message: err?.message || "Unexpected error",
    ...(err?.details ? { details: err.details } : {}),
  };
  sendJson(res, status, body);
}

export function createPayPortal(options = {}) {
  const dbPath =
    options.dbPath ??
    process.env.QUANT_PAY_DB_PATH ??
    resolve(process.cwd(), "data/quant-pay-portal.sqlite");
  const db = openStore(dbPath);
  const regulatory = loadRegulatoryConfig(options.regulatory);
  const webRoot = options.webRoot ?? WEB_ROOT;

  const server = createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = parsedUrl.pathname;
      const method = (req.method || "GET").toUpperCase();

      // Static Merchant + Consumer Sandbox Preview UI
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const indexPath = join(webRoot, "index.html");
        if (existsSync(indexPath)) return sendStatic(res, indexPath);
      }
      if (method === "GET" && (pathname === "/styles.css" || pathname === "/app.mjs" || pathname === "/favicon.svg")) {
        const assetPath = join(webRoot, pathname.slice(1));
        if (existsSync(assetPath)) return sendStatic(res, assetPath);
      }

      if (method === "GET" && pathname === "/healthz") {
        return sendJson(res, 200, {
          ok: true,
          service: "quant-pay-portal",
          sandboxOnly: true,
          realMoneyEnabled: false,
          regulatory,
        });
      }

      if (method === "GET" && pathname === "/api/v1/regulatory/status") {
        return sendJson(res, 200, regulatory);
      }

      // Dedicated regulated UPI / Wallet route gates (451 fail-closed by default)
      if (pathname === "/api/v1/upi" || pathname.startsWith("/api/v1/upi/")) {
        assertRailPermitted("UPI", regulatory);
        const body = method === "POST" ? await readJson(req) : {};
        const idempotencyKey = extractIdempotencyKey(req.headers);
        const result = executeIdempotent(db, { idempotencyKey, method, path: pathname, body }, () => ({
          statusCode: 201,
          body: { intent: createPaymentIntent(db, { ...body, rail: "UPI" }, regulatory) },
        }));
        return sendJson(res, result.statusCode, result.body, {
          "Idempotency-Replayed": String(result.replayed),
        });
      }

      if (pathname === "/api/v1/wallet" || pathname.startsWith("/api/v1/wallet/")) {
        assertRailPermitted("WALLET", regulatory);
        const body = method === "POST" ? await readJson(req) : {};
        const idempotencyKey = extractIdempotencyKey(req.headers);
        const result = executeIdempotent(db, { idempotencyKey, method, path: pathname, body }, () => ({
          statusCode: 201,
          body: { intent: createPaymentIntent(db, { ...body, rail: "WALLET" }, regulatory) },
        }));
        return sendJson(res, result.statusCode, result.body, {
          "Idempotency-Replayed": String(result.replayed),
        });
      }

      // Payment Intents
      if (method === "GET" && pathname === "/api/v1/payment-intents") {
        const state = parsedUrl.searchParams.get("state");
        const limit = parsedUrl.searchParams.get("limit");
        const intents = listPaymentIntents(db, { state, limit });
        return sendJson(res, 200, { intents, count: intents.length, sandboxOnly: true });
      }

      if (method === "POST" && pathname === "/api/v1/payment-intents") {
        const body = await readJson(req);
        const requestedRail = normalizeRail(body?.rail ?? "SANDBOX_CARD");
        if (isUpiRail(requestedRail) || isWalletRail(requestedRail)) {
          assertRailPermitted(requestedRail, regulatory);
        }
        const idempotencyKey = extractIdempotencyKey(req.headers);
        const result = executeIdempotent(db, { idempotencyKey, method, path: pathname, body }, () => {
          const intent = createPaymentIntent(db, body, regulatory);
          return {
            statusCode: 201,
            body: { intent, sandboxOnly: true },
          };
        });
        return sendJson(res, result.statusCode, result.body, {
          "Idempotency-Replayed": String(result.replayed),
        });
      }

      const intentGetMatch = /^\/api\/v1\/payment-intents\/([^/]+)$/.exec(pathname);
      if (method === "GET" && intentGetMatch) {
        const intentId = decodeURIComponent(intentGetMatch[1]);
        const intent = getPaymentIntent(db, intentId);
        if (!intent) {
          return sendJson(res, 404, { error: "INTENT_NOT_FOUND", code: "INTENT_NOT_FOUND", message: "Payment intent not found" });
        }
        const journals = listJournals(db, { intentId });
        return sendJson(res, 200, { intent, journals, sandboxOnly: true });
      }

      const transitionMatch = /^\/api\/v1\/payment-intents\/([^/]+)\/(authorize|capture|settle|refund|dispute)$/.exec(pathname);
      if (method === "POST" && transitionMatch) {
        const intentId = decodeURIComponent(transitionMatch[1]);
        const action = transitionMatch[2];
        const body = await readJson(req);
        const idempotencyKey = extractIdempotencyKey(req.headers);

        const actionToState = {
          authorize: "AUTHORIZED",
          capture: "CAPTURED",
          settle: "SETTLED",
          refund: "REFUNDED",
          dispute: "DISPUTED",
        };

        const result = executeIdempotent(db, { idempotencyKey, method, path: pathname, body }, () => {
          const out = transitionPaymentIntent(db, {
            intentId,
            toState: actionToState[action],
            reason: typeof body?.reason === "string" ? body.reason : "",
            actor: typeof body?.actor === "string" && body.actor.trim() ? body.actor.trim() : "sandbox-merchant",
          });
          return {
            statusCode: 200,
            body: {
              intent: out.intent,
              journal: out.journal,
              sandboxOnly: true,
            },
          };
        });

        return sendJson(res, result.statusCode, result.body, {
          "Idempotency-Replayed": String(result.replayed),
        });
      }

      // Ledger inspection
      if (method === "GET" && pathname === "/api/v1/ledger/journals") {
        const intentId = parsedUrl.searchParams.get("intentId");
        const limit = parsedUrl.searchParams.get("limit");
        const journals = listJournals(db, { intentId, limit });
        return sendJson(res, 200, { journals, count: journals.length, sandboxOnly: true });
      }

      if (method === "GET" && pathname === "/api/v1/ledger/summary") {
        return sendJson(res, 200, {
          ...verifyZeroSum(db),
          sandboxOnly: true,
        });
      }

      // Settlement Reconciliation
      if (method === "POST" && pathname === "/api/v1/reconciliations/run") {
        const body = await readJson(req);
        const idempotencyKey = extractIdempotencyKey(req.headers);
        const result = executeIdempotent(db, { idempotencyKey, method, path: pathname, body }, () => {
          const recon = runReconciliation(db, body);
          return {
            statusCode: 201,
            body: {
              ...recon,
              sandboxOnly: true,
            },
          };
        });
        return sendJson(res, result.statusCode, result.body, {
          "Idempotency-Replayed": String(result.replayed),
        });
      }

      if (method === "GET" && pathname === "/api/v1/reconciliations/runs") {
        const limit = parsedUrl.searchParams.get("limit");
        const runs = listReconciliationRuns(db, { limit });
        return sendJson(res, 200, { runs, count: runs.length });
      }

      if (method === "GET" && pathname === "/api/v1/reconciliations/exceptions") {
        const runId = parsedUrl.searchParams.get("runId");
        const limit = parsedUrl.searchParams.get("limit");
        const exceptions = listReconciliationExceptions(db, { runId, limit });
        return sendJson(res, 200, { exceptions, count: exceptions.length });
      }

      const resolveMatch = /^\/api\/v1\/reconciliations\/exceptions\/([^/]+)\/resolve$/.exec(pathname);
      if (method === "POST" && resolveMatch) {
        const exceptionId = decodeURIComponent(resolveMatch[1]);
        const body = await readJson(req);
        const idempotencyKey = extractIdempotencyKey(req.headers);
        const result = executeIdempotent(db, { idempotencyKey, method, path: pathname, body }, () => {
          const resolution = appendExceptionResolution(db, {
            exceptionId,
            action: body?.action ?? "ACKNOWLEDGED",
            note: body?.note ?? "",
            actor: body?.actor ?? "recon-operator",
          });
          return {
            statusCode: 201,
            body: { resolution },
          };
        });
        return sendJson(res, result.statusCode, result.body, {
          "Idempotency-Replayed": String(result.replayed),
        });
      }

      return sendJson(res, 404, { error: "NOT_FOUND", code: "NOT_FOUND", message: `Route ${method} ${pathname} not found` });
    } catch (err) {
      return sendError(res, err);
    }
  });

  return {
    db,
    server,
    regulatory,
    listen(port = 4310, host = "127.0.0.1") {
      return new Promise((resolvePromise, rejectPromise) => {
        server.once("error", rejectPromise);
        server.listen(port, host, () => {
          server.removeListener("error", rejectPromise);
          const addr = server.address();
          const actualPort = typeof addr === "object" && addr ? addr.port : port;
          const actualHost = typeof addr === "object" && addr ? addr.address : host;
          resolvePromise({
            host: actualHost,
            port: actualPort,
            url: `http://${actualHost}:${actualPort}`,
          });
        });
      });
    },
    async close() {
      await new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
      try {
        db.close();
      } catch {
        // already closed
      }
    },
  };
}
