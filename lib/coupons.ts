import { and, count, eq, gte, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { couponRedemptions, coupons, profiles, rateLimitEvents } from "@/lib/db/schema";

/**
 * Coupons on AdminBolt PostgreSQL (Batch C). Server-only.
 *
 * The first parameter of checkCoupon / recordCouponRedemption is a legacy
 * client argument kept only so callers in other batches keep compiling
 * until they drop it; it is ignored and no legacy client is ever used.
 */

interface CouponRow {
  id: string;
  code: string;
  discount_type: "percent" | "fixed";
  discount_value: number;
  max_redemptions: number | null;
  redemption_count: number;
  active: boolean;
  expires_at: string | null;
}

interface CouponCheckResult {
  ok: boolean;
  error?: string;
  coupon?: CouponRow;
  discountAmount?: number;
  finalAmount?: number;
}

/**
 * Single source of truth for "is this coupon usable, and what does it
 * discount `amount` down to" — shared by the /api/coupons/validate preview
 * endpoint and actual order creation, so a coupon that previews as valid
 * can't turn out to be rejected (or accepted with different math) once the
 * buyer actually places the order.
 *
 * This is a read: two buyers racing for the last redemption can both pass
 * it. Closing that window needs the coupon row locked inside the order
 * transaction itself (orders batch); recordCouponRedemption below at
 * least counts every redemption exactly once.
 */
export async function checkCoupon(
  _legacyClient: unknown,
  code: string,
  amount: number
): Promise<CouponCheckResult> {
  const rows = await getDb()
    .select()
    .from(coupons)
    .where(eq(coupons.code, code.trim().toUpperCase()))
    .limit(2);
  // code has no unique constraint in the schema — never guess between rows.
  const row = rows.length === 1 ? rows[0] : null;
  if (!row || !row.active) {
    return { ok: false, error: "Invalid or inactive coupon code." };
  }
  const coupon: CouponRow = {
    id: row.id,
    code: row.code,
    discount_type: row.discountType === "percent" ? "percent" : "fixed",
    discount_value: Number(row.discountValue),
    max_redemptions: row.maxRedemptions,
    redemption_count: row.redemptionCount,
    active: row.active,
    expires_at: row.expiresAt ? row.expiresAt.toISOString() : null,
  };
  if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
    return { ok: false, error: "This coupon has expired." };
  }
  if (coupon.max_redemptions !== null && coupon.redemption_count >= coupon.max_redemptions) {
    return { ok: false, error: "This coupon has reached its usage limit." };
  }

  const discountAmount =
    coupon.discount_type === "percent"
      ? Math.round(amount * (coupon.discount_value / 100))
      : Math.min(amount, Math.round(coupon.discount_value));

  return {
    ok: true,
    coupon,
    discountAmount,
    finalAmount: Math.max(0, amount - discountAmount),
  };
}

/**
 * Bookkeeping after a coupon has actually been applied to a placed order:
 * bumps coupons.redemption_count and logs the redemption for the
 * /admin/revenue "revenue given up" figure. Wrapped by the caller so a
 * failure here never blocks order creation — the discount was already
 * applied to price_amount either way.
 *
 * One transaction under the coupon row lock, with an atomic increment
 * (never the count the caller read earlier) and an idempotency check, so
 * concurrent orders cannot lose a count and a retried call for the same
 * order cannot double-count. coupon_redemptions has no order_id column in
 * this schema (the old insert named one and must have been failing into
 * the caller's catch); the order is recorded in `context` as `order:<id>`,
 * which is also the idempotency key.
 */
export async function recordCouponRedemption(
  _legacyClient: unknown,
  params: { couponId: string; currentRedemptionCount: number; orderId: string; userId: string; discountAmount: number }
) {
  const context = `order:${params.orderId}`;
  await getDb().transaction(async (tx) => {
    const locked = await tx
      .select({ id: coupons.id })
      .from(coupons)
      .where(eq(coupons.id, params.couponId))
      .for("update");
    if (!locked[0]) return;
    const existing = await tx
      .select({ id: couponRedemptions.id })
      .from(couponRedemptions)
      .where(and(eq(couponRedemptions.couponId, params.couponId), eq(couponRedemptions.context, context)))
      .limit(1);
    if (existing[0]) return;
    await tx
      .update(coupons)
      .set({ redemptionCount: sql`${coupons.redemptionCount} + 1` })
      .where(eq(coupons.id, params.couponId));
    await tx.insert(couponRedemptions).values({
      couponId: params.couponId,
      userId: params.userId,
      context,
      discountAmount: Math.round(params.discountAmount),
    });
  });
}

/**
 * Admin coupon creation (was a browser insert behind RLS). The route
 * checks the session; the admin role is re-checked here against PG inside
 * the transaction, and a duplicate code is refused rather than creating
 * the ambiguity checkCoupon would then have to reject.
 */
export async function createCouponPg(
  adminId: string,
  input: {
    code: string;
    discountType: "percent" | "fixed";
    discountValue: number;
    maxRedemptions: number | null;
    expiresAt: Date | null;
  }
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  return getDb().transaction(async (tx) => {
    const me = await tx
      .select({ role: profiles.role, isBanned: profiles.isBanned })
      .from(profiles)
      .where(eq(profiles.id, adminId))
      .for("update");
    if (me[0]?.role !== "admin" || me[0].isBanned) {
      return { ok: false as const, status: 403, error: "Forbidden" };
    }
    const code = input.code.trim().toUpperCase();
    const dupe = await tx.select({ id: coupons.id }).from(coupons).where(eq(coupons.code, code)).limit(1);
    if (dupe[0]) return { ok: false as const, status: 409, error: "A coupon with this code already exists." };
    await tx.insert(coupons).values({
      code,
      discountType: input.discountType,
      discountValue: String(input.discountValue),
      // Orders are the only thing a coupon can discount (plans were removed).
      appliesTo: "order",
      maxRedemptions: input.maxRedemptions,
      expiresAt: input.expiresAt,
    });
    return { ok: true as const };
  });
}

/**
 * DB-backed attempt limit for the public coupon preview, on PG
 * rate_limit_events (same table and semantics as lib/rate-limit.ts, which
 * belongs to a later batch). Advisory-locked per bucket+identifier so
 * concurrent guesses cannot all pass the count check.
 */
export async function couponAttemptAllowed(identifier: string): Promise<boolean> {
  const bucket = "coupon_validate";
  const since = new Date(Date.now() - 10 * 60 * 1000);
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${bucket}:${identifier}`}))`);
    const [row] = await tx
      .select({ n: count() })
      .from(rateLimitEvents)
      .where(
        and(
          eq(rateLimitEvents.bucket, bucket),
          eq(rateLimitEvents.identifier, identifier),
          gte(rateLimitEvents.createdAt, since)
        )
      );
    if (Number(row?.n ?? 0) >= 30) return false;
    await tx.insert(rateLimitEvents).values({ bucket, identifier });
    return true;
  });
}
