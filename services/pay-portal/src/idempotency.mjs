/**
 * Mandatory Idempotency-Key enforcement.
 *
 * - Missing Idempotency-Key header -> 400 IDEMPOTENCY_KEY_REQUIRED
 * - Exact replay (same key + method + path + canonical request hash) ->
 *     returns stored status & JSON with Idempotency-Replayed: true
 * - Conflicting payload on same key -> 409 IDEMPOTENCY_CONFLICT
 */

import { createHash } from "node:crypto";
import { nowIso, withTransaction } from "./store.mjs";

export function canonicalizeValue(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) {
      sorted[key] = canonicalizeValue(value[key]);
    }
  }
  return sorted;
}

export function hashRequest({ method, path, body }) {
  const canonical = JSON.stringify({
    method: method.toUpperCase(),
    path,
    body: canonicalizeValue(body ?? {}),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function extractIdempotencyKey(headers) {
  const raw = headers["idempotency-key"];
  const key = Array.isArray(raw) ? raw[0] : raw;
  if (typeof key !== "string" || key.trim().length === 0 || key.length > 255) {
    throw Object.assign(new Error("Idempotency-Key header is required for mutating requests"), {
      status: 400,
      code: "IDEMPOTENCY_KEY_REQUIRED",
    });
  }
  return key.trim();
}

export function executeIdempotent(db, { idempotencyKey, method, path, body }, fn) {
  const upperMethod = method.toUpperCase();
  const reqHash = hashRequest({ method: upperMethod, path, body });

  const existing = db
    .prepare(
      `SELECT request_hash, status_code, response_json
       FROM idempotency_keys
       WHERE idempotency_key = ? AND method = ? AND path = ?`,
    )
    .get(idempotencyKey, upperMethod, path);

  if (existing) {
    if (existing.request_hash !== reqHash) {
      throw Object.assign(
        new Error(`Idempotency-Key "${idempotencyKey}" already used with a different request payload`),
        {
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          details: { idempotencyKey, method: upperMethod, path },
        },
      );
    }
    return {
      replayed: true,
      statusCode: existing.status_code,
      body: JSON.parse(existing.response_json),
    };
  }

  return withTransaction(db, () => {
    const insideExisting = db
      .prepare(
        `SELECT request_hash, status_code, response_json
         FROM idempotency_keys
         WHERE idempotency_key = ? AND method = ? AND path = ?`,
      )
      .get(idempotencyKey, upperMethod, path);

    if (insideExisting) {
      if (insideExisting.request_hash !== reqHash) {
        throw Object.assign(
          new Error(`Idempotency-Key "${idempotencyKey}" already used with a different request payload`),
          {
            status: 409,
            code: "IDEMPOTENCY_CONFLICT",
            details: { idempotencyKey, method: upperMethod, path },
          },
        );
      }
      return {
        replayed: true,
        statusCode: insideExisting.status_code,
        body: JSON.parse(insideExisting.response_json),
      };
    }

    const result = fn();
    const statusCode = result.statusCode ?? 200;
    const responseBody = result.body;

    db.prepare(
      `INSERT INTO idempotency_keys (
         idempotency_key, method, path, request_hash, status_code, response_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      idempotencyKey,
      upperMethod,
      path,
      reqHash,
      statusCode,
      JSON.stringify(responseBody),
      nowIso(),
    );

    return {
      replayed: false,
      statusCode,
      body: responseBody,
    };
  });
}
