import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { siteSubmissionSchema } from "@/lib/validators/site";
import { fetchDomainRating } from "@/lib/ahrefs";

/**
 * Admin-created listing: same fields as the seller-facing submission form,
 * plus an explicit owner_id chosen by the admin (any account — buyer,
 * seller, or both). Goes straight to "approved", since the admin is
 * vouching for it directly.
 *
 * Batch D: PostgreSQL, $25 paid floor at the live PG rate, site + admin
 * log in one transaction with the admin re-checked in PG.
 *
 * PROVENANCE: this does NOT mark ownership verified. The old code tried
 * to insert a site_verifications row with method "admin_assigned", which
 * is not a value of the verification_method enum, and never checked the
 * error — so no such row has ever existed. See createAdminSitePg in
 * lib/db/admin-content.ts; making admin vouching count as ownership
 * verification is a product decision, not a migration detail.
 */
const adminSiteSchema = siteSubmissionSchema.extend({
  owner_id: z.string().uuid("Pick an account to assign this site to"),
});

export async function POST(request: Request) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });

  const parsed = adminSiteSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const { owner_id, ...siteFields } = parsed.data;

  const db = await import("@/lib/db/admin-content");
  let siteId: string;
  try {
    siteId = await db.createAdminSitePg(check.adminId, owner_id, siteFields);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not create this site. It may already be listed." }, { status: 500 });
  }

  // Best-effort trusted DR check, same as the normal submission flow.
  // Provider errors are swallowed, never echoed.
  try {
    const result = await fetchDomainRating(siteFields.url);
    if (result.ok && result.domainRating != null) {
      await db.setSiteDrPg(check.adminId, siteId, result.domainRating);
    }
  } catch {
    // Weekly cron is the safety net.
  }

  return NextResponse.json({ id: siteId });
}

const reassignSchema = z.object({
  site_id: z.string().uuid(),
  owner_id: z.string().uuid(),
});

/**
 * Reassign an EXISTING site to a different account — for cases like a
 * seller transferring a property, an account being consolidated, or a
 * site originally listed under the wrong account. Ownership
 * verification rows are left exactly as they are.
 */
export async function PATCH(request: Request) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });

  const parsed = reassignSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const db = await import("@/lib/db/admin-content");
  try {
    await db.reassignSitePg(check.adminId, parsed.data.site_id, parsed.data.owner_id);
  } catch (err) {
    if (err instanceof db.ContentError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not reassign this site." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
