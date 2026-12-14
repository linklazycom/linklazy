import { publicLimit } from "@/lib/public-limit";
import { NextResponse } from "next/server";

/**
 * Client-safe counterpart to components/ads/ad-slot.tsx (a server
 * component), for "use client" pages.
 *
 * Batch D: PostgreSQL. Public allowlist only — a known placement, the
 * global ads switch not "off" (missing = off), active slots only, and
 * exactly { id, kind, image_url, link_url, html_code, alt_text } for at
 * most one slot. No settings, sort order, timestamps or admin data. A
 * database error means no ad, as the old route behaved.
 */
export async function GET(request: Request) {
  const limited = publicLimit(request, "ads", 120);
  if (limited) return limited;
  const placement = new URL(request.url).searchParams.get("placement");
  if (!placement) return NextResponse.json({ slot: null });

  try {
    const { getPublicAdPg } = await import("@/lib/db/admin-content");
    const slot = await getPublicAdPg(placement);
    if (!slot) return NextResponse.json({ slot: null });
    const { placement: _placement, ...publicSlot } = slot;
    void _placement;
    return NextResponse.json({ slot: publicSlot });
  } catch {
    return NextResponse.json({ slot: null });
  }
}
