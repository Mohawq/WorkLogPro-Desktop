// Expense receipt files in R2 (binding RECEIPTS). The expense row in D1
// only carries receipt_id/file_name/file_type; the bytes live here under
// "<user_id>/<receipt_id>". The user id comes from the session, never the
// request, so one user can't read or overwrite another's files (the same
// rule data.js follows for rows).
//
// The client uploads a receipt BEFORE it pushes the expense row that names
// it (core/sync.js's ensureReceiptUploaded()), so a receipt_id another
// device pulls always points at a file that exists here.

import { CORS_HEADERS, HttpError, requireUuid } from "./http.js";

// Phone photos are a few MB; PDFs of receipts less. Far below the Workers
// request limit (100 MB), and keeps a mistaken huge upload out.
export const MAX_RECEIPT_BYTES = 20 * 1024 * 1024;

function bucket(env) {
  if (!env.RECEIPTS) throw new HttpError(503, "other", "Receipt storage isn't set up");
  return env.RECEIPTS;
}

function cleanType(value) {
  const t = String(value || "").split(";")[0].trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(t) && t.length <= 100 ? t : "application/octet-stream";
}

export async function putReceipt(request, env, userId, id) {
  const key = `${userId}/${requireUuid(id, "receipt id")}`;
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_RECEIPT_BYTES) throw new HttpError(413, "too-large", "Receipt file is too large");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_RECEIPT_BYTES) {
    throw new HttpError(413, "too-large", "Receipt file is too large");
  }
  if (bytes.byteLength === 0) throw new HttpError(400, "other", "Empty receipt file");
  await bucket(env).put(key, bytes, {
    httpMetadata: { contentType: cleanType(request.headers.get("Content-Type")) },
  });
  return { ok: true, size: bytes.byteLength };
}

// The raw file, or a JSON 404 (kind "not-found") if it isn't stored.
export async function getReceipt(env, userId, id) {
  const key = `${userId}/${requireUuid(id, "receipt id")}`;
  const obj = await bucket(env).get(key);
  if (!obj) throw new HttpError(404, "not-found", "Receipt file not found");
  const type = cleanType(obj.httpMetadata && obj.httpMetadata.contentType);
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": type,
      "Content-Disposition": "attachment",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      ...CORS_HEADERS,
    },
  });
}
