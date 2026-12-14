import { NextResponse } from "next/server";
import { requireProjectUser } from "@/lib/projects/auth";
import { isUsageAction } from "@/lib/usage/actions";
import { buildQuote } from "@/lib/usage/pricing";
import { getUsagePricing } from "@/lib/usage/server";

/** What the next use of an action costs this user, so the price is shown BEFORE they pay. Read-only, own rows only (Batch E4a: PostgreSQL). */
export async function GET(request: Request) {
  const gate = await requireProjectUser();
  if ("error" in gate) return gate.error;

  const action = new URL(request.url).searchParams.get("action");
  if (!isUsageAction(action)) return NextResponse.json({ error: "Unknown action." }, { status: 400 });

  const pricing = await getUsagePricing();
  if (gate.ctx.isAdmin) {
    return NextResponse.json({ quote: { charging: false, price: pricing.actions[action].price, freePerDay: 0, freeLeftToday: 0, nextUseCosts: false, balance: null } });
  }

  try {
    const { getUsageQuoteDataPg } = await import("@/lib/db/usage-content");
    const { usedToday, balance } = await getUsageQuoteDataPg(gate.ctx.userId, action);
    return NextResponse.json({ quote: buildQuote(pricing, action, usedToday, balance) });
  } catch {
    return NextResponse.json({ error: "Could not load pricing." }, { status: 500 });
  }
}
