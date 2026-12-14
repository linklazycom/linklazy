import { NextResponse } from "next/server";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { checkCoupon, couponAttemptAllowed, createCouponPg } from "@/lib/coupons";

/** Same extraction as lib/rate-limit.ts getRequestIp() (later batch). */
function requestIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim() || "unknown";
  return request.headers.get("x-real-ip") ?? "unknown";
}

/** Public coupon preview on AdminBolt PG (Batch C). */
export async function GET(request: Request) {
  // Anyone can call this, so cap guessing of coupon codes (DB-backed).
  let allowed = false;
  try {
    allowed = await couponAttemptAllowed(requestIp(request));
  } catch {
    return NextResponse.json({ valid: false, error: "Coupon check is unavailable." }, { status: 503 });
  }
  if (!allowed) {
    return NextResponse.json(
      { valid: false, error: "Too many attempts. Please wait a few minutes." },
      { status: 429 }
    );
  }

  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code")?.trim().toUpperCase();
  const rawAmount = Number(searchParams.get("amount") ?? 0);
  const amount = Number.isFinite(rawAmount) && rawAmount >= 0 ? rawAmount : 0;

  if (!code || code.length > 64) {
    return NextResponse.json({ valid: false, error: "Missing code" }, { status: 400 });
  }

  const result = await checkCoupon(null, code, amount);
  if (!result.ok || !result.coupon) {
    return NextResponse.json({ valid: false, error: result.error });
  }

  return NextResponse.json({
    valid: true,
    couponId: result.coupon.id,
    discountType: result.coupon.discount_type,
    discountValue: result.coupon.discount_value,
    discountAmount: result.discountAmount,
    finalAmount: result.finalAmount,
  });
}

const createSchema = z.object({
  code: z.string().trim().min(2).max(64),
  discount_type: z.enum(["percent", "fixed"]),
  discount_value: z.number().finite().positive(),
  max_redemptions: z.number().int().positive().nullable().optional(),
  expires_at: z.string().max(40).nullable().optional(),
});

/**
 * Admin coupon creation. This was a browser insert relying on RLS
 * (components/dashboard/coupon-form.tsx); with better-auth there is no
 * RLS session, so it is a server route: session + admin role here, role
 * re-checked in the PG transaction. It lives on this route because Batch C
 * owned no admin coupons route — Batch D may move it to /api/admin/coupons.
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.role !== "admin" || user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Check the coupon details." }, { status: 400 });
  const d = parsed.data;
  if (d.discount_type === "percent" && d.discount_value > 100) {
    return NextResponse.json({ error: "A percent coupon cannot be over 100%." }, { status: 400 });
  }
  const expiresAt = d.expires_at ? new Date(d.expires_at) : null;
  if (expiresAt && Number.isNaN(expiresAt.getTime())) {
    return NextResponse.json({ error: "Check the expiry date." }, { status: 400 });
  }
  try {
    const result = await createCouponPg(user.id, {
      code: d.code,
      discountType: d.discount_type,
      discountValue: d.discount_value,
      maxRedemptions: d.max_redemptions ?? null,
      expiresAt,
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  } catch {
    return NextResponse.json({ error: "The coupon could not be created." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
