import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

// Per-admin data: never shared, never cached.
const HEADERS = { "Cache-Control": "private, no-store" };

/**
 * The client-side admin page reads that have no existing API route
 * (Batch D part 2): the /admin/settings fields, the /admin/ads kill
 * switch, one listing for /admin/sites/[id], and the /admin/users
 * fraud signals. Those four pages used to read the legacy database
 * directly from the browser; everything else they call keeps its
 * existing admin route and payload.
 *
 * Purpose-built, not a table or settings proxy: `view` is a fixed
 * allowlist, each view runs one fixed allowlisted query in
 * lib/db/queries/admin-pages.ts, and no table, column or settings key
 * ever comes from the client. signup_open is not reachable here — the
 * site toggles keep their Batch C endpoint, where signup fails safe
 * to closed.
 *
 * Identity comes from getGuardUser() (better-auth session + PG
 * profiles in PG mode; the legacy client it also returns is ignored).
 * Signed out is 401; a non-admin, banned or suspended admin is 403 —
 * stricter than lib/require-admin.ts, which does not refuse suspended
 * admins — and the query module re-checks the same rule. A missing or
 * malformed listing id is the same 404. Errors are generic; raw DB
 * errors never reach the client. PG code is lazy-imported so the pg
 * driver stays out of the route's static bundle, matching the Batch
 * B/C migrated reads. There is no legacy fallback: production flags
 * are on, DATABASE_URL is required.
 */
const VIEWS = ["settings", "ads-audience", "site", "fraud-signals"] as const;
type View = (typeof VIEWS)[number];

export async function GET(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401, headers: HEADERS });
  if (user.role !== "admin" || user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: HEADERS });
  }

  const { searchParams } = new URL(request.url);
  const view = searchParams.get("view");
  if (!VIEWS.includes(view as View)) {
    return NextResponse.json({ error: "Not found" }, { status: 404, headers: HEADERS });
  }

  try {
    const queries = await import("@/lib/db/queries/admin-pages");
    const data =
      view === "settings"
        ? await queries.dbAdminSettingsPage(user)
        : view === "ads-audience"
          ? await queries.dbAdminAdsAudience(user)
          : view === "fraud-signals"
            ? await queries.dbAdminFraudSignals(user)
            : await queries.dbAdminSiteDetail(user, searchParams.get("id") ?? "");
    if (!data) return NextResponse.json({ error: "Not found" }, { status: 404, headers: HEADERS });
    return NextResponse.json(data, { headers: HEADERS });
  } catch {
    return NextResponse.json({ error: "Could not load this admin page." }, { status: 500, headers: HEADERS });
  }
}
