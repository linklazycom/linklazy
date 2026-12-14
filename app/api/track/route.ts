import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
import { insertPageViewPg } from "@/lib/links/db";
import { sanitizeTrackPayload, TRACK_LIMITS } from "@/lib/track-payload";
import { createMemoryRateLimiter } from "@/lib/memory-rate-limit";

// Best-effort per-instance limit: 60 beacons / minute / client IP. A real
// visitor sends about one beacon per page navigation.
const limiter = createMemoryRateLimiter({ max: 60, windowMs: 60_000 });

function clientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  return (forwarded?.split(",")[0] ?? request.headers.get("x-real-ip") ?? "unknown").trim();
}

export async function POST(request: Request) {
  // Analytics must never break a page, so over-limit / junk input still
  // answers 200 — but nothing is written.
  if (!limiter.allow(clientIp(request))) return NextResponse.json({ ok: true });

  const raw = await request.text().catch(() => "");
  if (raw.length > TRACK_LIMITS.body) return NextResponse.json({ ok: true });

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: true });
  }
  const payload = sanitizeTrackPayload(parsed);
  if (!payload) return NextResponse.json({ ok: true });

  const { user } = await getGuardUser();

  // Server-side PostgreSQL insert of the sanitised fields only, so
  // nobody can write page_views directly. Best effort: analytics must
  // never break a page, so a DB failure still answers 200.
  await insertPageViewPg({ ...payload, userId: user?.id ?? null }).catch(() => {});
  return NextResponse.json({ ok: true });
}
