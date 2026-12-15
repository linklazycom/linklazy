import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { siteSubmissionSchema } from "@/lib/validators/site";
import { csvToObjects } from "@/lib/csv";
import { fetchDomainRating } from "@/lib/ahrefs";

// This route loops sequentially over many items with an external API call
// per item, so it can run for a while; keep the extended duration.
export const maxDuration = 300;

// Hard cap so a single import request can't hammer the DB/Ahrefs. Bigger
// lists should be split into a few CSV files — 100/batch is the practical
// ceiling the admin actually uses.
const MAX_ROWS = 100;

// Gap between per-row Ahrefs DR checks — keeps us well inside Ahrefs'
// free-endpoint rate limit instead of firing 100 requests back to back.
const DR_CHECK_DELAY_MS = 400;

const requestSchema = z.object({
  csv: z.string().min(1, "CSV content is required").max(1_000_000),
  // true = validate and report per row only: no site, log or DR write,
  // and no Ahrefs call. Rows that would import come back "would_create".
  dry_run: z.boolean().optional().default(false),
});

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  const v = value.trim().toLowerCase();
  if (["true", "yes", "y", "1"].includes(v)) return true;
  if (["false", "no", "n", "0"].includes(v)) return false;
  return fallback;
}

// Undefined out any empty-string values so zod's `.optional()` numeric
// coercion doesn't choke on "" (z.coerce.number() turns "" into NaN).
function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

// Strips protocol, "www.", and path/query, so https://Example.com/,
// http://www.example.com, and example.com collapse to the same key for
// duplicate detection.
function normalizeHost(input: string): string {
  try {
    const url = input.includes("://") ? input : `https://${input}`;
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return input
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split("/")[0]
      .toLowerCase();
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RowResult {
  row: number;
  url: string | null;
  owner_email: string | null;
  status: "created" | "would_create" | "error";
  site_id?: string;
  dr_checked?: number | null;
  error?: string;
}

/**
 * Bulk site listing from a CSV upload. Mirrors the single-site admin flow
 * (POST /api/admin/sites/assign) row by row: each row must resolve to an
 * existing account (matched by owner_email), goes straight to
 * status="approved", and is logged the same way. We do NOT create new
 * accounts here — a bad/unknown email just fails that row.
 *
 * Batch D: PostgreSQL. Owner map from PG profiles + better-auth emails;
 * each created row is its own transaction (admin re-checked in PG, $25
 * paid floor at the live PG rate, site + admin log together), so one bad
 * row never rolls back or half-writes another, and errors stay per row.
 * Raw database/provider error text is never returned.
 *
 * PROVENANCE: no ownership-verified row is created. The old code tried
 * method "admin_bulk_import", which is not a verification_method enum
 * value, and never checked the error — it never saved. See
 * createAdminSitePg in lib/db/admin-content.ts.
 *
 * Expected CSV headers (case-insensitive, extra columns are ignored):
 * owner_email, url, niche, language, da, pa, dr, organic_traffic,
 * referring_domains, total_backlinks, indexed_pages, post_count,
 * spam_score, accepts_exchange, accepts_paid, price_amount, link_type,
 * placement, turnaround_hours, guidelines
 */
export async function POST(request: Request) {
  const check = await requireAdmin();
  if ("error" in check) {
    return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  }
  const { adminId } = check;

  const parsedBody = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsedBody.success) {
    return NextResponse.json({ error: "Send { csv: string } with the file contents." }, { status: 400 });
  }

  const { rows } = csvToObjects(parsedBody.data.csv);
  if (rows.length === 0) {
    return NextResponse.json({ error: "No data rows found in this CSV." }, { status: 400 });
  }
  if (rows.length > MAX_ROWS) {
    return NextResponse.json(
      { error: `This CSV has ${rows.length} rows — please split it into batches of ${MAX_ROWS} or fewer.` },
      { status: 400 }
    );
  }

  const db = await import("@/lib/db/admin-content");
  let emailToId: Map<string, { id: string; full_name: string | null }>;
  const existingHosts = new Set<string>();
  try {
    await db.assertAdminPg(adminId);
    emailToId = await (await import("@/lib/db/admin-users")).ownerEmailMapPg();
    for (const s of await db.listedSiteHostsPg(adminId)) {
      if (s.domain) existingHosts.add(String(s.domain).toLowerCase());
      if (s.url) existingHosts.add(normalizeHost(s.url));
    }
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not start this import." }, { status: 500 });
  }

  const dryRun = parsedBody.data.dry_run;
  const results: RowResult[] = [];
  const seenInBatch = new Set<string>();
  let created = 0;
  let wouldCreate = 0;

  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2; // +1 for 0-index, +1 for header row
    const url = clean(raw.url) ?? null;
    const ownerEmail = clean(raw.owner_email)?.toLowerCase() ?? null;
    const fail = (error: string) =>
      results.push({ row: rowNum, url, owner_email: ownerEmail, status: "error", error });

    if (!ownerEmail) {
      results.push({ row: rowNum, url, owner_email: null, status: "error", error: "Missing owner_email" });
      continue;
    }
    const owner = emailToId.get(ownerEmail);
    if (!owner) {
      fail("No account found with this email — create the account first, then re-import this row.");
      continue;
    }
    if (!url) {
      fail("Missing url");
      continue;
    }

    const host = normalizeHost(url);
    if (existingHosts.has(host)) {
      fail("This URL is already listed on the platform");
      continue;
    }
    if (seenInBatch.has(host)) {
      fail("Duplicate URL within this CSV — only the first occurrence is imported");
      continue;
    }

    const parsed = siteSubmissionSchema.safeParse({
      url: clean(raw.url),
      niche: clean(raw.niche),
      language: clean(raw.language) ?? "en",
      da: clean(raw.da),
      pa: clean(raw.pa),
      dr: clean(raw.dr),
      organic_traffic: clean(raw.organic_traffic),
      referring_domains: clean(raw.referring_domains),
      total_backlinks: clean(raw.total_backlinks),
      indexed_pages: clean(raw.indexed_pages),
      post_count: clean(raw.post_count),
      spam_score: clean(raw.spam_score),
      accepts_exchange: parseBool(raw.accepts_exchange, true),
      accepts_paid: parseBool(raw.accepts_paid, true),
      price_amount: clean(raw.price_amount),
      link_type: clean(raw.link_type) ?? "dofollow",
      placement: clean(raw.placement) ?? "in_content",
      turnaround_hours: clean(raw.turnaround_hours) ?? "48",
      guidelines: clean(raw.guidelines),
    });
    if (!parsed.success) {
      fail(Object.values(parsed.error.flatten().fieldErrors)[0]?.[0] ?? "Invalid row");
      continue;
    }

    if (dryRun) {
      // Same bounds / $25 floor / owner checks as the insert, no writes.
      try {
        await db.checkAdminSitePg(adminId, owner.id, parsed.data);
      } catch (err) {
        if (err instanceof db.ContentError && err.status === 403) {
          return NextResponse.json({ error: err.message }, { status: 403 });
        }
        fail(err instanceof db.ContentError ? err.message : "Check failed");
        continue;
      }
      // Claim the host as a real import would, so a later duplicate row
      // in this CSV is reported the same way in both modes.
      seenInBatch.add(host);
      existingHosts.add(host);
      results.push({ row: rowNum, url, owner_email: ownerEmail, status: "would_create" });
      wouldCreate += 1;
      continue;
    }

    let siteId: string;
    try {
      // One transaction per row; the $25 floor, bounds, owner existence
      // and duplicate constraint all surface as this row's own error.
      siteId = await db.createAdminSitePg(adminId, owner.id, parsed.data, "bulk_import");
    } catch (err) {
      if (err instanceof db.ContentError && err.status === 403) {
        return NextResponse.json({ error: err.message }, { status: 403 });
      }
      fail(err instanceof db.ContentError ? err.message : "Insert failed");
      continue;
    }

    seenInBatch.add(host);
    existingHosts.add(host);

    // Best-effort trusted DR check — never blocks the row from counting
    // as created, and provider error text is never surfaced.
    let drChecked: number | null = null;
    try {
      const drResult = await fetchDomainRating(parsed.data.url);
      if (drResult.ok && drResult.domainRating != null) {
        await db.setSiteDrPg(adminId, siteId, drResult.domainRating);
        drChecked = drResult.domainRating;
      } else {
        await db.setSiteDrPg(adminId, siteId, null);
      }
    } catch {
      // Weekly cron is the safety net.
    }
    await sleep(DR_CHECK_DELAY_MS);

    results.push({ row: rowNum, url, owner_email: ownerEmail, status: "created", site_id: siteId, dr_checked: drChecked });
    created += 1;
  }

  return NextResponse.json({
    total: rows.length,
    dry_run: dryRun,
    created,
    would_create: wouldCreate,
    failed: results.filter((r) => r.status === "error").length,
    results,
  });
}
