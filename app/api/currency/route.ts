import { publicLimit } from "@/lib/public-limit";
import { NextResponse } from "next/server";
import { dbBdtPerUsd } from "@/lib/db/queries/public";

/**
 * BDT-per-USD display rate from PostgreSQL site_settings (Batch B; the
 * shared lib/exchange-rate.ts helper belongs to a later batch, so the
 * read lives in lib/db/queries/public.ts). Database errors are reported
 * without detail — the currency provider keeps its own default rate.
 */
export async function GET(request: Request) {
  const limited = publicLimit(request, "currency", 120);
  if (limited) return limited;
  try {
    return NextResponse.json({ bdt_per_usd: await dbBdtPerUsd() });
  } catch {
    return NextResponse.json({ error: "Exchange rate unavailable." }, { status: 500 });
  }
}
