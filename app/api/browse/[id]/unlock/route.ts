import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: siteId } = await params;

  // Identity comes from getGuardUser() (better-auth session + PG
  // profile) before anything else; the unlock itself is PG only.
  const { user } = await getGuardUser();

  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) {
    return NextResponse.json(
      { error: "Your account cannot unlock listings." },
      { status: 403 }
    );
  }
  if (!user.emailVerified) {
    return NextResponse.json(
      { error: "Please verify your email before unlocking listings." },
      { status: 403 }
    );
  }
  if (!UUID_RE.test(siteId)) {
    return NextResponse.json({ error: "Site not found." }, { status: 404 });
  }

  // Pay-per-view from the wallet is the only way to unlock a site now. The old
  // subscription "quota" method was retired together with the plans, so it
  // no longer reads or writes profiles.buyer_* or credits_ledger. Clients that
  // still send method "quota" get a clear message instead of a silent charge.
  let method: "quota" | "wallet" = "wallet";
  try {
    const body = await request.json();
    if (body?.method === "quota") method = "quota";
  } catch {
    // no body sent - wallet is the default
  }

  if (method === "quota") {
    return NextResponse.json(
      { error: "Plan views are no longer available. Please unlock with your wallet (pay per view)." },
      { status: 410 }
    );
  }
  // The buyer is always the session user, never an id from the body.
  return handleWalletUnlock(user.id, siteId);
}

async function handleWalletUnlock(userId: string, siteId: string) {
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Unlocking is temporarily unavailable." }, { status: 503 });
  }
  try {
    const { unlockSiteWithWalletPg } = await import("@/lib/db/money/unlock");
    const result = await unlockSiteWithWalletPg({ buyerId: userId, siteId });
    if (!result.ok) {
      return NextResponse.json({ error: result.error ?? "Could not unlock this site." }, { status: 402 });
    }
    return NextResponse.json({ ok: true, expiresAt: result.expiresAt });
  } catch {
    // Never surface the raw DB error. A retry is safe: an unlock that
    // did land is returned idempotently, without a second charge.
    return NextResponse.json({ error: "Could not unlock this site. Please try again." }, { status: 500 });
  }
}
