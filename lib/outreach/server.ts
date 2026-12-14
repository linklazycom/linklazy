import { eq, inArray } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { outreachContacts, outreachSuppressions, siteSettings } from "@/lib/db/schema";
import { logOutreachAdminTx, requireOutreachAdminTx } from "@/lib/outreach/db-server";
import { OUTREACH_SENDER_ADDRESS_KEY, OUTREACH_SENDER_NAME_KEY } from "@/lib/outreach/sender";

/**
 * Shared outreach server helpers on AdminBolt PostgreSQL (Batch E3).
 * Reads here are server-side only and carry no contact data beyond the
 * exact emails an admin import already supplied; the one write (the
 * sending switch) re-checks the admin in PG inside its transaction.
 */

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Which of these emails already exist in the given list (two fixed tables, lookups in bounded chunks). */
export async function existingEmails(table: "outreach_contacts" | "outreach_suppressions", emails: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const unique = [...new Set(emails)].slice(0, 10_000);
  for (const group of chunk(unique, 500)) {
    if (group.length === 0) continue;
    const rows =
      table === "outreach_contacts"
        ? await getDb().select({ email: outreachContacts.email }).from(outreachContacts).where(inArray(outreachContacts.email, group))
        : await getDb().select({ email: outreachSuppressions.email }).from(outreachSuppressions).where(inArray(outreachSuppressions.email, group));
    for (const r of rows) found.add(r.email);
  }
  return found;
}

export async function getSenderIdentity(): Promise<{ name: string; address: string }> {
  const data = await getDb()
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings)
    .where(inArray(siteSettings.key, [OUTREACH_SENDER_NAME_KEY, OUTREACH_SENDER_ADDRESS_KEY]));
  const map = new Map(data.map((r) => [r.key, r.value]));
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return { name: str(map.get(OUTREACH_SENDER_NAME_KEY)), address: str(map.get(OUTREACH_SENDER_ADDRESS_KEY)) };
}

// ---------------------------------------------------------------------------
// Sending switch (Batch 16B-2). Unlike the other feature flags, a MISSING value means OFF.
// ---------------------------------------------------------------------------
export const OUTREACH_PUSH_KEY = "outreach_push_enabled";

export async function isPushEnabled(): Promise<boolean> {
  const [row] = await getDb().select({ value: siteSettings.value }).from(siteSettings).where(eq(siteSettings.key, OUTREACH_PUSH_KEY)).limit(1);
  return row?.value === true || row?.value === "true";
}

/** Admin re-checked in PG; the switch and its audit row land in one transaction. Throws on failure. */
export async function setPushEnabled(enabled: boolean, adminId: string): Promise<void> {
  await getDb().transaction(async (tx) => {
    await requireOutreachAdminTx(tx, adminId);
    const now = new Date();
    await tx
      .insert(siteSettings)
      .values({ key: OUTREACH_PUSH_KEY, value: enabled, updatedBy: adminId, updatedAt: now })
      .onConflictDoUpdate({ target: siteSettings.key, set: { value: enabled, updatedBy: adminId, updatedAt: now } });
    await logOutreachAdminTx(tx, adminId, enabled ? "outreach_switch_on" : "outreach_switch_off", "site_settings", null, {});
  });
}

export const startOfUtcDay = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();

/** ISO timestamp for "n days ago" (kept out of page components, which must stay pure). */
export const daysAgoIso = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString();
