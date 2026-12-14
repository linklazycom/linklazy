import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { readJson } from "@/lib/links/http";
import { cleanLine } from "@/lib/projects/rules";
import { normalizeEmail } from "@/lib/outreach/email";
import { normalizeCountry } from "@/lib/outreach/regions";
import { cleanTags, isContactSource } from "@/lib/outreach/rules";
import { parseContactsCsv, planImport } from "@/lib/outreach/import";
import { existingEmails } from "@/lib/outreach/server";
import { assertOutreachAdmin, importContactsPg, outreachErrorResponse } from "@/lib/outreach/db-server";

export const maxDuration = 60;

/**
 * Contact import (Batch 16B-1, admin only). "dry_run: true" only reports what WOULD happen; the real import needs
 * the admin's written declaration and records where the list came from. Emails already in the list, on the
 * do-not-email list, duplicated in the file or invalid are skipped; EU/EEA/UK/CH and "bought or collected"
 * lists are imported as HELD, never active.
 */
export async function POST(request: Request) {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });

  const body = await readJson(request, 2_500_000);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "The file is too large or the request is invalid." }, { status: 400 });
  const b = body as Record<string, unknown>;

  if (typeof b.csv !== "string" || !b.csv.trim()) return NextResponse.json({ error: "Choose a file or paste your list first." }, { status: 400 });
  if (!isContactSource(b.source)) return NextResponse.json({ error: "Tell us how you got these emails.", field: "source" }, { status: 400 });
  const dryRun = b.dry_run === true;
  if (!dryRun && b.declaration !== true) {
    return NextResponse.json({ error: "Please confirm the declaration to import.", field: "declaration" }, { status: 400 });
  }
  let defaultCountry: string | null = null;
  if (typeof b.default_country === "string" && b.default_country.trim()) {
    defaultCountry = normalizeCountry(b.default_country);
    if (!defaultCountry) return NextResponse.json({ error: "Use a 2-letter country code such as BD or US.", field: "default_country" }, { status: 400 });
  }

  try {
    await assertOutreachAdmin(auth.adminId);
  } catch (err) {
    return outreachErrorResponse(err, "Could not check your existing contacts. Please try again.");
  }
  const parsed = parseContactsCsv(b.csv);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  // Look up the SAME normalised form the planner will use (e.g. "<A@B.com>" -> "a@b.com"), or existing/suppressed matches would be missed.
  const emails: string[] = [];
  for (const r of parsed.rows) {
    const e = normalizeEmail(r.email);
    if (e.ok) emails.push(e.email);
  }
  let existing: Set<string>;
  let suppressed: Set<string>;
  try {
    [existing, suppressed] = await Promise.all([existingEmails("outreach_contacts", emails), existingEmails("outreach_suppressions", emails)]);
  } catch {
    return NextResponse.json({ error: "Could not check your existing contacts. Please try again." }, { status: 500 });
  }

  const tags = cleanTags(b.tags);
  const plan = planImport(parsed.rows, { source: b.source, defaultCountry, tags }, existing, suppressed);
  const problems = plan.problems.slice(0, 100);

  if (dryRun) return NextResponse.json({ ok: true, dryRun: true, counts: plan.counts, problems });

  if (plan.contacts.length === 0) {
    return NextResponse.json({ error: "There is nothing new to import from this file.", counts: plan.counts, problems }, { status: 400 });
  }

  const fileName = cleanLine(b.file_name, 200);
  let inserted: number;
  try {
    // One transaction: a failure rolls the whole import back, and contacts
    // another import added a moment ago are skipped, not overwritten.
    inserted = await importContactsPg(auth.adminId, { fileName, source: b.source, tags, plan });
  } catch (err) {
    return outreachErrorResponse(err, "The import did not go through. Run it again: contacts already added are skipped.");
  }

  return NextResponse.json({ ok: true, dryRun: false, counts: { ...plan.counts, toAdd: inserted }, problems });
}
