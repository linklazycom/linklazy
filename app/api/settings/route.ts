import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { validateSetting } from "@/lib/setting-rules";
import { EXTERNAL_APIS_FLAG, FEATURE_FLAGS } from "@/lib/feature-flags";

/**
 * Admin platform settings. Batch D: PostgreSQL, and NOT public — there
 * is no GET here and none is added, so no setting (secret, internal or
 * signup state) is exposed by this route.
 *
 * The old route upserted ANY key an admin session sent. This is now a
 * fixed allowlist of exactly the keys its callers write, each with its
 * own value shape:
 *  - Admin > Platform settings simple strings + nav/footer links
 *  - Admin > Ads global switch (ads_enabled: "off" | "all")
 *  - Admin > API Providers switches (external APIs + 4 feature flags)
 *  - Admin > AI detection providers / confidence
 * Signup, maintenance and order chat stay on /api/admin/site-toggles;
 * tool switches on /api/admin/features; deposit bonus, link limits,
 * outreach and usage pricing on their own routes. Nothing else can be
 * written through here.
 */

const ON_OFF_KEYS = new Set<string>([EXTERNAL_APIS_FLAG, ...FEATURE_FLAGS.map((f) => f.key)]);

const STRING_KEYS = new Set([
  "ga_measurement_id",
  "gsc_verification_code",
  "gsc_site_url",
  "bing_verification_code",
  "pinterest_verification_code",
  "yandex_verification_code",
]);

const DIGITS_KEYS = new Set([
  "ga4_property_id",
  "trust_starting_order_count",
  "trust_starting_resolved_disputes_count",
]);

type Check = { ok: true; value: unknown } | { ok: false; error: string };
const invalid = (error = "Invalid value for this setting."): Check => ({ ok: false, error });

function validHref(href: string): boolean {
  if (href.startsWith("/") && !href.startsWith("//")) return true;
  if (/^https?:\/\/[^\s]+$/i.test(href)) return true;
  return /^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(href);
}

function checkLinks(value: unknown, max: number): { label: string; href: string }[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const out: { label: string; href: string }[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { label, href } = item as { label?: unknown; href?: unknown };
    if (typeof label !== "string" || typeof href !== "string") return null;
    if (!label.trim() || label.length > 80 || href.length > 500 || !validHref(href.trim())) return null;
    out.push({ label, href });
  }
  return out;
}

function checkSetting(key: string, value: unknown): Check {
  if (key === "bdt_per_usd") return validateSetting(key, value);
  if (ON_OFF_KEYS.has(key)) {
    return value === "on" || value === "off" ? { ok: true, value } : invalid('This switch must be "on" or "off".');
  }
  if (key === "ads_enabled") {
    return value === "off" || value === "all" ? { ok: true, value } : invalid();
  }
  if (key === "contact_email") {
    return typeof value === "string" && value.length <= 200 &&
      (value === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()))
      ? { ok: true, value }
      : invalid("Enter a valid email address, or leave it empty.");
  }
  if (STRING_KEYS.has(key)) {
    return typeof value === "string" && value.length <= 500 && !/[\u0000-\u001F\u007F]/.test(value)
      ? { ok: true, value }
      : invalid();
  }
  if (DIGITS_KEYS.has(key)) {
    return typeof value === "string" && (value === "" || /^\d{1,12}$/.test(value.trim()))
      ? { ok: true, value }
      : invalid("Enter a plain whole number, or leave it empty.");
  }
  if (key === "nav_links") {
    const links = checkLinks(value, 20);
    return links ? { ok: true, value: links } : invalid("Each link needs a label and a /path or http(s) address.");
  }
  if (key === "footer_links") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 10) return invalid();
    const out: Record<string, { label: string; href: string }[]> = {};
    for (const [column, links] of entries) {
      if (!column.trim() || column.length > 80) return invalid();
      const checked = checkLinks(links, 20);
      if (!checked) return invalid("Each link needs a label and a /path or http(s) address.");
      out[column] = checked;
    }
    return { ok: true, value: out };
  }
  if (key === "ai_niche_detection_providers") {
    const allowed = new Set(["claude", "openai", "gemini"]);
    return Array.isArray(value) && value.every((v) => typeof v === "string" && allowed.has(v))
      ? { ok: true, value: [...new Set(value as string[])] }
      : invalid();
  }
  if (key === "ai_niche_detection_min_confidence") {
    const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
    const n = Number(text);
    return /^\d{1,3}(\.\d+)?$/.test(text) && n >= 0 && n <= 100
      ? { ok: true, value: text }
      : invalid("Confidence must be a number from 0 to 100.");
  }
  return invalid("That setting cannot be changed here.");
}

export async function POST(request: Request) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });

  const body = (await request.json().catch(() => null)) as { key?: unknown; value?: unknown } | null;
  if (!body || typeof body.key !== "string" || !body.key) {
    return NextResponse.json({ error: "Missing key" }, { status: 400 });
  }
  const checked = checkSetting(body.key, body.value);
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });

  const db = await import("@/lib/db/admin-content");
  try {
    await db.saveSettingPg(admin.adminId, body.key, checked.value);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save this setting." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
