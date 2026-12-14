import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

// Admin money/support data: never shared, never cached.
const HEADERS = { "Cache-Control": "private, no-store" };

/**
 * The three admin core reads whose pages are client components (Batch D
 * part 1): one dispute with its order and messages, the pay-per-view
 * unlock list, and the filtered wallet ledger. Purpose-built named reads,
 * not a table proxy — `read` selects one of the fixed queries in
 * lib/db/queries/admin-core.ts, each with its own field allowlist, and no
 * caller-supplied table, column or ordering is accepted.
 *
 * Identity comes from getGuardUser() and the PG profiles row is re-checked
 * before anything is read: signed out is 401; a non-admin, banned or
 * suspended admin is 403. A malformed or missing dispute id is the same
 * 404. PG code is lazy-imported so the pg driver stays out of the route's
 * static bundle, matching the Batch B/C reads, and failures answer a
 * generic message — never a raw database error. Write actions keep their
 * existing routes and contracts (dispute resolve, unlock reverse).
 */
export async function GET(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401, headers: HEADERS });

  const params = new URL(request.url).searchParams;
  const read = params.get("read");

  try {
    const core = await import("@/lib/db/queries/admin-core");
    if (!(await core.isActiveAdminPg(user))) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: HEADERS });
    }

    if (read === "dispute") {
      const data = await core.dbAdminDisputeDetail(user, params.get("id") ?? "");
      if (!data) return NextResponse.json({ error: "Dispute not found" }, { status: 404, headers: HEADERS });
      return NextResponse.json(data, { headers: HEADERS });
    }
    if (read === "ppv-unlocks") {
      return NextResponse.json({ unlocks: await core.dbAdminPpvUnlocks(user) }, { headers: HEADERS });
    }
    if (read === "wallet-ledger") {
      const rows = await core.dbAdminWalletLedger(user, {
        type: params.get("type"),
        userId: params.get("userId"),
      });
      return NextResponse.json({ rows }, { headers: HEADERS });
    }
    return NextResponse.json({ error: "Unknown read" }, { status: 400, headers: HEADERS });
  } catch {
    return NextResponse.json({ error: "Could not load this data." }, { status: 500, headers: HEADERS });
  }
}
