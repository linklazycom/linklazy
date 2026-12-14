import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { outreachConnection } from "@/lib/db/schema";
import { decryptSecret, encryptSecret } from "@/lib/provider-crypto";
import { isEncryptionConfigured } from "@/lib/api-providers";
import { safeFetch, SafeFetchError } from "@/lib/safe-fetch";
import { sanitizeError } from "@/lib/task-utils";
import { assertOutreachAdmin, logOutreachAdminTx, requireOutreachAdminTx } from "@/lib/outreach/db-server";
import { parseSequences, SALESHANDY_BASE, type FieldMap } from "@/lib/outreach/saleshandy";

/**
 * Saleshandy connection on AdminBolt PostgreSQL (Batch E3). The provider
 * API key stays encrypted at rest in exactly the old format
 * (lib/provider-crypto, PROVIDER_KEY_ENCRYPTION_SECRET) and is never
 * logged or sent to the browser; the webhook secret is only ever compared
 * in constant time and shown to a PG-re-checked admin building the webhook
 * URL. Every admin write re-checks the admin in PG inside its transaction
 * and writes its audit row there too.
 */

export interface ConnectionRow {
  id: number;
  api_key_encrypted: string | null;
  api_key_hint: string | null;
  webhook_secret: string;
  field_map: FieldMap;
  last_test_at: string | null;
  last_test_ok: boolean | null;
  last_test_message: string | null;
}

const newSecret = () => randomBytes(24).toString("base64url"); // 32 URL-safe characters

export async function loadConnection(): Promise<ConnectionRow | null> {
  const [row] = await getDb()
    .select({
      id: outreachConnection.id,
      apiKeyEncrypted: outreachConnection.apiKeyEncrypted,
      apiKeyHint: outreachConnection.apiKeyHint,
      webhookSecret: outreachConnection.webhookSecret,
      fieldMap: outreachConnection.fieldMap,
      lastTestAt: outreachConnection.lastTestAt,
      lastTestOk: outreachConnection.lastTestOk,
      lastTestMessage: outreachConnection.lastTestMessage,
    })
    .from(outreachConnection)
    .where(eq(outreachConnection.id, 1))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    api_key_encrypted: row.apiKeyEncrypted,
    api_key_hint: row.apiKeyHint,
    webhook_secret: row.webhookSecret,
    field_map: (row.fieldMap ?? {}) as FieldMap,
    last_test_at: row.lastTestAt?.toISOString() ?? null,
    last_test_ok: row.lastTestOk,
    last_test_message: row.lastTestMessage,
  };
}

/** Creates the single connection row (with its webhook secret) the first time it is needed. Admin only. */
export async function ensureConnection(adminId: string): Promise<ConnectionRow> {
  await assertOutreachAdmin(adminId);
  const existing = await loadConnection();
  if (existing) return existing;
  await getDb()
    .insert(outreachConnection)
    .values({ id: 1, provider: "saleshandy", webhookSecret: newSecret(), fieldMap: {}, updatedBy: adminId })
    .onConflictDoNothing();
  const row = await loadConnection();
  if (!row) throw new Error("Could not create the connection");
  return row;
}

export async function saveApiKey(adminId: string, apiKey: string): Promise<void> {
  if (!isEncryptionConfigured()) throw new Error("PROVIDER_KEY_ENCRYPTION_SECRET is not set, so keys cannot be stored safely.");
  await ensureConnection(adminId);
  const secret = process.env.PROVIDER_KEY_ENCRYPTION_SECRET as string;
  const encrypted = encryptSecret(apiKey, secret);
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    await tx
      .update(outreachConnection)
      .set({ apiKeyEncrypted: encrypted, apiKeyHint: apiKey.slice(-4), lastTestAt: null, lastTestOk: null, lastTestMessage: null, updatedBy: adminId, updatedAt: new Date() })
      .where(eq(outreachConnection.id, 1));
    await logOutreachAdminTx(tx, adminId, "outreach_saleshandy_key_saved", "outreach_connection", null, {});
  });
}

export async function saveFieldMap(adminId: string, fieldMap: FieldMap): Promise<void> {
  await ensureConnection(adminId);
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    await tx.update(outreachConnection).set({ fieldMap, updatedBy: adminId, updatedAt: new Date() }).where(eq(outreachConnection.id, 1));
    await logOutreachAdminTx(tx, adminId, "outreach_saleshandy_fields_saved", "outreach_connection", null, {});
  });
}

export async function disconnectConnection(adminId: string): Promise<void> {
  await ensureConnection(adminId);
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    await tx
      .update(outreachConnection)
      .set({ apiKeyEncrypted: null, apiKeyHint: null, lastTestAt: null, lastTestOk: null, lastTestMessage: null, updatedBy: adminId, updatedAt: new Date() })
      .where(eq(outreachConnection.id, 1));
    await logOutreachAdminTx(tx, adminId, "outreach_saleshandy_disconnected", "outreach_connection", null, {});
  });
}

export async function rotateWebhookSecret(adminId: string): Promise<string> {
  await ensureConnection(adminId);
  const secret = newSecret();
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    await tx.update(outreachConnection).set({ webhookSecret: secret, updatedBy: adminId, updatedAt: new Date() }).where(eq(outreachConnection.id, 1));
    await logOutreachAdminTx(tx, adminId, "outreach_saleshandy_webhook_rotated", "outreach_connection", null, {});
  });
  return secret;
}

export function decryptApiKey(row: ConnectionRow): string | null {
  if (!row.api_key_encrypted || !isEncryptionConfigured()) return null;
  try {
    return decryptSecret(row.api_key_encrypted, process.env.PROVIDER_KEY_ENCRYPTION_SECRET as string);
  } catch {
    return null;
  }
}

/** Constant-time check of the secret in the webhook URL (digests, so length leaks nothing either). */
export function webhookSecretMatches(row: ConnectionRow | null, given: string): boolean {
  if (!row || typeof given !== "string" || given.length > 200) return false;
  const a = createHash("sha256").update(row.webhook_secret).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

export interface ShResponse {
  status: number;
  json: unknown;
}

/** One call to Saleshandy through the SSRF-safe client (fixed host, no redirects). */
export async function shRequest(apiKey: string, path: string, init: { method: "GET" | "POST"; body?: unknown } = { method: "GET" }): Promise<ShResponse> {
  let res;
  try {
    res = await safeFetch(`${SALESHANDY_BASE}${path}`, {
      method: init.method,
      headers: { "x-api-key": apiKey, Accept: "application/json", ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      timeoutMs: 25_000,
      maxBytes: 2 * 1024 * 1024,
      maxRedirects: 0,
    });
  } catch (err) {
    if (err instanceof SafeFetchError) throw new Error(`Could not reach Saleshandy (${err.code}).`);
    throw err;
  }
  let json: unknown = null;
  try {
    json = JSON.parse(res.text);
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

/** "Test connection": lists the sequences. 401/403 means the key is wrong. Admin only. */
export async function testSaleshandy(adminId: string): Promise<{ ok: boolean; message: string; sequences: { id: string; name: string }[] }> {
  await assertOutreachAdmin(adminId);
  const row = await loadConnection();
  const key = row ? decryptApiKey(row) : null;
  if (!row || !key) return { ok: false, message: "Save your Saleshandy API key first.", sequences: [] };

  let result: { ok: boolean; message: string; sequences: { id: string; name: string }[] };
  try {
    const res = await shRequest(key, "/sequences");
    if (res.status === 401 || res.status === 403) result = { ok: false, message: "Saleshandy rejected this API key (wrong, deleted or no API access on the plan).", sequences: [] };
    else if (res.status < 200 || res.status >= 300) result = { ok: false, message: `Saleshandy answered HTTP ${res.status}. Try again in a moment.`, sequences: [] };
    else {
      const sequences = parseSequences(res.json);
      result = { ok: true, message: sequences.length > 0 ? `Connected. ${sequences.length} sequence(s) found.` : "Connected. No sequences could be listed (you can still type a sequence id by hand).", sequences };
    }
  } catch (err) {
    result = { ok: false, message: sanitizeError(err, 160), sequences: [] };
  }
  await getDb()
    .update(outreachConnection)
    .set({ lastTestAt: new Date(), lastTestOk: result.ok, lastTestMessage: result.message.slice(0, 300), updatedBy: adminId })
    .where(eq(outreachConnection.id, 1));
  return result;
}
