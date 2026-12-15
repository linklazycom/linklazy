import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { encryptProviderKey, isEncryptionConfigured } from "@/lib/api-providers";
import { assertPublicHttpUrl } from "@/lib/safe-url";
import type { ProviderPatchPg } from "@/lib/db/usage-content";

/**
 * One API provider (Batch E4a: PostgreSQL). Explicit field allowlist;
 * a replacement key is stored only as ciphertext, and the admin log
 * records field NAMES only — never values or keys.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;

  const body = (await readJson(request, 10_000)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request" }, { status: 400 });

  const update: ProviderPatchPg = {};
  const changed: string[] = [];

  if (typeof body.enabled === "boolean") { update.enabled = body.enabled; changed.push("enabled"); }
  if (typeof body.name === "string") {
    const name = body.name.trim().slice(0, 80);
    if (!name) return NextResponse.json({ error: "Name is required" }, { status: 400 });
    update.name = name; changed.push("name");
  }
  if (typeof body.model === "string") {
    const model = body.model.trim().slice(0, 120);
    if (!model) return NextResponse.json({ error: "Model is required" }, { status: 400 });
    update.model = model; changed.push("model");
  }
  if (typeof body.base_url === "string") {
    const raw = body.base_url.trim().slice(0, 1_000);
    if (raw) {
      try {
        update.baseUrl = assertPublicHttpUrl(raw).toString().replace(/\/+$/, "");
      } catch {
        // Fixed copy: the validator's detail names internal-address rules.
        return NextResponse.json({ error: "Base URL must be a public http(s) address." }, { status: 400 });
      }
    } else {
      update.baseUrl = null;
    }
    changed.push("base_url");
  }
  if (body.priority !== undefined) {
    const p = Number(body.priority);
    if (!Number.isFinite(p)) return NextResponse.json({ error: "Priority must be a number" }, { status: 400 });
    update.priority = Math.max(0, Math.min(10000, Math.floor(p))); changed.push("priority");
  }
  for (const [field, column] of [["daily_limit", "dailyLimit"], ["monthly_limit", "monthlyLimit"]] as const) {
    if (body[field] !== undefined) {
      if (body[field] === "" || body[field] === null) {
        update[column] = null;
      } else {
        const n = Number(body[field]);
        if (!Number.isFinite(n) || n < 0) return NextResponse.json({ error: "Limits must be non-negative numbers" }, { status: 400 });
        update[column] = Math.min(2_000_000_000, Math.floor(n));
      }
      changed.push(field);
    }
  }
  if (typeof body.notes === "string") { update.notes = body.notes.slice(0, 500) || null; changed.push("notes"); }
  if (typeof body.api_key === "string" && body.api_key.trim()) {
    if (body.api_key.trim().length > 4_000) return NextResponse.json({ error: "API key is too long" }, { status: 400 });
    if (!isEncryptionConfigured()) {
      return NextResponse.json({ error: "PROVIDER_KEY_ENCRYPTION_SECRET is not set on the server." }, { status: 400 });
    }
    update.apiKeyEncrypted = encryptProviderKey(body.api_key.trim());
    changed.push("api_key");
  }

  if (changed.length === 0) return NextResponse.json({ error: "Nothing to update" }, { status: 400 });

  const db = await import("@/lib/db/usage-content");
  try {
    await db.updateProviderPg(auth.adminId, id, update, changed);
  } catch (err) {
    if (err instanceof db.UsageContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not update provider" }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  const { id } = await params;

  const db = await import("@/lib/db/usage-content");
  try {
    await db.deleteProviderPg(auth.adminId, id);
  } catch (err) {
    if (err instanceof db.UsageContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not delete provider" }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
