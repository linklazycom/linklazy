import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { authUser } from "@/lib/auth/schema";
import { getDb } from "@/lib/db/client";
import type { Tx } from "@/lib/db/money/wallet";
import {
  pressReleaseFulfillment,
  pressReleaseOrderItems,
  pressReleaseOrders,
  pressReleaseProducts,
  profiles,
} from "@/lib/db/schema";
import {
  canMovePress,
  expectedDeliveryAt,
  validateDeliveryUrl,
  validateSupplierCost,
  type PressStatus,
} from "@/lib/press-release-flow";
import type { CreatePressReleaseOrderInput } from "@/lib/validators/press-release";

/**
 * Press releases on AdminBolt PostgreSQL (Batch E4b).
 *
 * There is no RLS in front of this connection, so every entry point
 * carries its own rule: dashboard reads are scoped to the signed-in
 * user's id, and admin reads/writes re-check the actor against PG
 * `profiles` (admin, neither banned nor suspended) on top of the route
 * guard — writes with the profile row locked inside the transaction.
 * Payloads are explicit allowlists in the snake_case shape the pages
 * already consumed; supplier/cost/internal note only ever leave through
 * the admin functions.
 *
 * Money: a press-release order is a pending_review request — no wallet
 * or provider payment exists in this subsystem — but its total is still
 * money, so creation is one transaction: the buyer profile and the
 * selected product rows are locked FOR UPDATE, prices/names/delivery
 * days come only from those DB rows (never the client), the total is
 * computed in integer cents from the numeric(12,2) strings, and the
 * order plus its items commit together. There is no idempotency-key
 * column (or client key), so a per-user advisory lock plus an exact
 * duplicate check inside a two-minute window makes a double-click /
 * retry return the first order instead of creating a second one; a
 * deliberate identical request later is still a new order, as before.
 * The admin status move locks the order row and writes the order and
 * its fulfillment row in one transaction, replacing the old
 * claim-then-best-effort-upsert (which could save half an update).
 */

export class PressError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "PressError";
    this.status = status;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const iso = (v: Date | null) => v?.toISOString() ?? null;
const num = (v: string | number | null) => (v === null ? null : Number(v));

/** numeric(12,2) string -> integer cents; null when it is not a plain decimal. */
function toCents(value: string): number | null {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!m) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? (m[1] ? -cents : cents) : null;
}

function fromCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/** Admin re-check for reads: PG role, banned/suspended refused. */
async function isAdminPg(adminId: string): Promise<boolean> {
  if (!UUID_RE.test(adminId)) return false;
  const [row] = await getDb()
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .limit(1);
  return Boolean(row && row.role === "admin" && !row.isBanned && !row.isSuspended);
}

/** Same check inside a write transaction, profile row locked. */
async function requireAdminTx(tx: Tx, adminId: string): Promise<void> {
  if (!UUID_RE.test(adminId)) throw new PressError("Forbidden", 403);
  const [row] = await tx
    .select({ role: profiles.role, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, adminId))
    .for("update");
  if (!row || row.role !== "admin" || row.isBanned || row.isSuspended) throw new PressError("Forbidden", 403);
}

async function itemsByOrder(orderIds: string[]) {
  const map = new Map<string, { product_name: string; unit_price: number }[]>();
  if (!orderIds.length) return map;
  const rows = await getDb()
    .select({
      orderId: pressReleaseOrderItems.orderId,
      productName: pressReleaseOrderItems.productName,
      unitPrice: pressReleaseOrderItems.unitPrice,
    })
    .from(pressReleaseOrderItems)
    .where(inArray(pressReleaseOrderItems.orderId, orderIds));
  for (const r of rows) {
    const list = map.get(r.orderId) ?? [];
    list.push({ product_name: r.productName, unit_price: Number(r.unitPrice) });
    map.set(r.orderId, list);
  }
  return map;
}

/** The signed-in client's own requests, newest first. No supplier fields. */
export async function dbOwnPressOrders(userId: string) {
  if (!UUID_RE.test(userId)) return [];
  const rows = await getDb()
    .select({
      id: pressReleaseOrders.id,
      headline: pressReleaseOrders.headline,
      websiteUrl: pressReleaseOrders.websiteUrl,
      status: pressReleaseOrders.status,
      totalAmount: pressReleaseOrders.totalAmount,
      adminNote: pressReleaseOrders.adminNote,
      createdAt: pressReleaseOrders.createdAt,
      deliveryUrl: pressReleaseOrders.deliveryUrl,
      expectedDeliveryAt: pressReleaseOrders.expectedDeliveryAt,
    })
    .from(pressReleaseOrders)
    .where(eq(pressReleaseOrders.userId, userId))
    .orderBy(desc(pressReleaseOrders.createdAt))
    .limit(500);
  const items = await itemsByOrder(rows.map((r) => r.id));
  return rows.map((r) => ({
    id: r.id,
    headline: r.headline,
    website_url: r.websiteUrl,
    status: r.status,
    total_amount: Number(r.totalAmount),
    admin_note: r.adminNote,
    created_at: r.createdAt.toISOString(),
    delivery_url: r.deliveryUrl,
    expected_delivery_at: iso(r.expectedDeliveryAt),
    press_release_order_items: items.get(r.id) ?? [],
  }));
}

/** Admin queue (latest 200, as before) + fulfillment, or null when not an eligible admin. */
export async function dbAdminPressQueue(adminId: string) {
  if (!(await isAdminPg(adminId))) return null;
  const db = getDb();
  const rows = await db
    .select({
      id: pressReleaseOrders.id,
      headline: pressReleaseOrders.headline,
      websiteUrl: pressReleaseOrders.websiteUrl,
      status: pressReleaseOrders.status,
      totalAmount: pressReleaseOrders.totalAmount,
      createdAt: pressReleaseOrders.createdAt,
      expectedDeliveryAt: pressReleaseOrders.expectedDeliveryAt,
      fullName: profiles.fullName,
    })
    .from(pressReleaseOrders)
    .leftJoin(profiles, eq(profiles.id, pressReleaseOrders.userId))
    .orderBy(desc(pressReleaseOrders.createdAt))
    .limit(200);
  const ids = rows.map((r) => r.id);
  const fulfillment = ids.length
    ? await db
        .select({
          orderId: pressReleaseFulfillment.orderId,
          supplierName: pressReleaseFulfillment.supplierName,
          supplierCost: pressReleaseFulfillment.supplierCost,
        })
        .from(pressReleaseFulfillment)
        .where(inArray(pressReleaseFulfillment.orderId, ids))
    : [];
  return {
    orders: rows.map((r) => ({
      id: r.id,
      headline: r.headline,
      website_url: r.websiteUrl,
      status: r.status,
      total_amount: Number(r.totalAmount),
      created_at: r.createdAt.toISOString(),
      expected_delivery_at: iso(r.expectedDeliveryAt),
      profiles: { full_name: r.fullName },
    })),
    fulfillment: fulfillment.map((f) => ({
      order_id: f.orderId,
      supplier_name: f.supplierName,
      supplier_cost: num(f.supplierCost),
    })),
  };
}

/** One request for the admin detail page, or null (not admin / malformed / missing). */
export async function dbAdminPressDetail(adminId: string, id: string) {
  if (!UUID_RE.test(id) || !(await isAdminPg(adminId))) return null;
  const db = getDb();
  const [r] = await db
    .select({
      id: pressReleaseOrders.id,
      headline: pressReleaseOrders.headline,
      websiteUrl: pressReleaseOrders.websiteUrl,
      targetUrl: pressReleaseOrders.targetUrl,
      summary: pressReleaseOrders.summary,
      notes: pressReleaseOrders.notes,
      adminNote: pressReleaseOrders.adminNote,
      status: pressReleaseOrders.status,
      totalAmount: pressReleaseOrders.totalAmount,
      deliveryUrl: pressReleaseOrders.deliveryUrl,
      expectedDeliveryAt: pressReleaseOrders.expectedDeliveryAt,
      fullName: profiles.fullName,
      email: authUser.email,
    })
    .from(pressReleaseOrders)
    .leftJoin(profiles, eq(profiles.id, pressReleaseOrders.userId))
    .leftJoin(authUser, eq(authUser.id, pressReleaseOrders.userId))
    .where(eq(pressReleaseOrders.id, id))
    .limit(1);
  if (!r) return null;
  const [items, [f]] = await Promise.all([
    itemsByOrder([r.id]),
    db
      .select({
        supplierName: pressReleaseFulfillment.supplierName,
        supplierCost: pressReleaseFulfillment.supplierCost,
        internalNote: pressReleaseFulfillment.internalNote,
      })
      .from(pressReleaseFulfillment)
      .where(eq(pressReleaseFulfillment.orderId, id))
      .limit(1),
  ]);
  return {
    order: {
      id: r.id,
      headline: r.headline,
      website_url: r.websiteUrl,
      target_url: r.targetUrl,
      summary: r.summary,
      notes: r.notes,
      admin_note: r.adminNote,
      status: r.status,
      total_amount: Number(r.totalAmount),
      delivery_url: r.deliveryUrl,
      expected_delivery_at: iso(r.expectedDeliveryAt),
      profiles: { full_name: r.fullName, email: r.email },
      press_release_order_items: items.get(r.id) ?? [],
    },
    fulfillment: f
      ? { supplier_name: f.supplierName, supplier_cost: num(f.supplierCost), internal_note: f.internalNote }
      : null,
  };
}

/* ------------------------------- catalog -------------------------------- */

export interface PressProductInput {
  name: string;
  description?: string | null;
  category: string;
  price_amount: number;
  outlet_count?: number | null;
  domain_authority?: number | null;
  monthly_visitors?: string | null;
  delivery_days?: number | null;
  featured: boolean;
  active: boolean;
  sort_order: number;
}

const productColumns = {
  id: pressReleaseProducts.id,
  name: pressReleaseProducts.name,
  description: pressReleaseProducts.description,
  category: pressReleaseProducts.category,
  priceAmount: pressReleaseProducts.priceAmount,
  outletCount: pressReleaseProducts.outletCount,
  domainAuthority: pressReleaseProducts.domainAuthority,
  monthlyVisitors: pressReleaseProducts.monthlyVisitors,
  featured: pressReleaseProducts.featured,
  active: pressReleaseProducts.active,
  sortOrder: pressReleaseProducts.sortOrder,
  createdAt: pressReleaseProducts.createdAt,
  deliveryDays: pressReleaseProducts.deliveryDays,
};

type ProductRow = {
  id: string; name: string; description: string | null; category: string; priceAmount: string;
  outletCount: number | null; domainAuthority: number | null; monthlyVisitors: string | null;
  featured: boolean; active: boolean; sortOrder: number; createdAt: Date; deliveryDays: number | null;
};

const productOut = (r: ProductRow) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  category: r.category,
  price_amount: Number(r.priceAmount),
  outlet_count: r.outletCount,
  domain_authority: r.domainAuthority,
  monthly_visitors: r.monthlyVisitors,
  featured: r.featured,
  active: r.active,
  sort_order: r.sortOrder,
  created_at: r.createdAt.toISOString(),
  delivery_days: r.deliveryDays,
});

function productValues(input: PressProductInput, partial = false) {
  // On edit an omitted optional field keeps its stored value (the old
  // update dropped undefined keys); an explicit null still clears it.
  const opt = <T,>(v: T | null | undefined) => (partial && v === undefined ? undefined : v ?? null);
  if (!Number.isFinite(input.price_amount)) throw new PressError("Invalid package", 400);
  return {
    name: input.name,
    description: opt(input.description),
    category: input.category,
    // numeric(12,2): round the admin-entered taka amount to cents once.
    priceAmount: fromCents(Math.round(input.price_amount * 100)),
    outletCount: opt(input.outlet_count),
    domainAuthority: opt(input.domain_authority),
    monthlyVisitors: opt(input.monthly_visitors),
    deliveryDays: opt(input.delivery_days),
    featured: input.featured,
    active: input.active,
    sortOrder: input.sort_order,
  };
}

export async function dbAdminPressProducts(adminId: string) {
  if (!(await isAdminPg(adminId))) throw new PressError("Forbidden", 403);
  const rows = await getDb()
    .select(productColumns)
    .from(pressReleaseProducts)
    .orderBy(asc(pressReleaseProducts.sortOrder), asc(pressReleaseProducts.name))
    .limit(500);
  return rows.map(productOut);
}

export async function createPressProductPg(adminId: string, input: PressProductInput) {
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    const [row] = await tx.insert(pressReleaseProducts).values(productValues(input)).returning(productColumns);
    return productOut(row);
  });
}

export async function updatePressProductPg(adminId: string, id: string, input: PressProductInput) {
  if (!UUID_RE.test(id)) throw new PressError("Not found", 404);
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    const [existing] = await tx
      .select({ id: pressReleaseProducts.id })
      .from(pressReleaseProducts)
      .where(eq(pressReleaseProducts.id, id))
      .for("update");
    if (!existing) throw new PressError("Not found", 404);
    const [row] = await tx
      .update(pressReleaseProducts)
      .set(productValues(input, true))
      .where(eq(pressReleaseProducts.id, id))
      .returning(productColumns);
    return productOut(row);
  });
}

/* -------------------------------- orders --------------------------------- */

const DUPLICATE_WINDOW_MS = 2 * 60_000;

/**
 * Creates one pending_review request. Prices come from the locked
 * product rows only; a missing/inactive/duplicated selection is refused
 * exactly as before. Returns the order id (the first order's id for an
 * exact retry inside the duplicate window).
 */
export async function createPressOrderPg(userId: string, input: CreatePressReleaseOrderInput): Promise<string> {
  if (!UUID_RE.test(userId)) throw new PressError("Please log in to place an order", 401);
  const productIds = input.product_ids;
  if (productIds.length > 100 || new Set(productIds).size !== productIds.length) {
    throw new PressError("One or more selected options are no longer available", 400);
  }
  const notes = input.notes || null;
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`press-release:${userId}`}, 0))`);
    const [buyer] = await tx
      .select({ id: profiles.id, isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
      .from(profiles)
      .where(eq(profiles.id, userId))
      .for("update");
    if (!buyer) throw new PressError("Please log in to place an order", 401);
    if (buyer.isBanned || buyer.isSuspended) throw new PressError("Your account cannot place an order.", 403);

    // Retry / double-click: the identical still-pending request created
    // moments ago (same fields, same product set) is the same order.
    const recent = await tx
      .select({ id: pressReleaseOrders.id })
      .from(pressReleaseOrders)
      .where(
        and(
          eq(pressReleaseOrders.userId, userId),
          eq(pressReleaseOrders.status, "pending_review"),
          eq(pressReleaseOrders.quantity, input.quantity),
          eq(pressReleaseOrders.headline, input.headline),
          eq(pressReleaseOrders.websiteUrl, input.website_url),
          eq(pressReleaseOrders.targetUrl, input.target_url),
          eq(pressReleaseOrders.summary, input.summary),
          notes === null ? sql`${pressReleaseOrders.notes} is null` : eq(pressReleaseOrders.notes, notes),
          gte(pressReleaseOrders.createdAt, new Date(Date.now() - DUPLICATE_WINDOW_MS))
        )
      )
      .orderBy(desc(pressReleaseOrders.createdAt))
      .limit(5);
    for (const candidate of recent) {
      const items = await tx
        .select({ productId: pressReleaseOrderItems.productId })
        .from(pressReleaseOrderItems)
        .where(eq(pressReleaseOrderItems.orderId, candidate.id));
      const have = new Set(items.map((i) => i.productId));
      if (have.size === productIds.length && productIds.every((id) => have.has(id))) return candidate.id;
    }

    const products = await tx
      .select({
        id: pressReleaseProducts.id,
        name: pressReleaseProducts.name,
        priceAmount: pressReleaseProducts.priceAmount,
        deliveryDays: pressReleaseProducts.deliveryDays,
      })
      .from(pressReleaseProducts)
      .where(and(inArray(pressReleaseProducts.id, productIds), eq(pressReleaseProducts.active, true)))
      .orderBy(pressReleaseProducts.id)
      .for("update");
    if (products.length !== productIds.length) {
      throw new PressError("One or more selected options are no longer available", 400);
    }
    let unitCents = 0;
    for (const p of products) {
      const cents = toCents(p.priceAmount);
      if (cents === null || cents < 0) throw new PressError("One or more selected options are no longer available", 400);
      unitCents += cents;
    }
    const now = new Date();
    const [order] = await tx
      .insert(pressReleaseOrders)
      .values({
        userId,
        quantity: input.quantity,
        headline: input.headline,
        websiteUrl: input.website_url,
        targetUrl: input.target_url,
        summary: input.summary,
        notes,
        totalAmount: fromCents(unitCents * input.quantity),
        status: "pending_review",
        statusChangedAt: now,
        // SLA: the slowest selected package decides the expected date.
        expectedDeliveryAt: expectedDeliveryAt(now, products.map((p) => p.deliveryDays)),
      })
      .returning({ id: pressReleaseOrders.id });
    await tx.insert(pressReleaseOrderItems).values(
      products.map((p) => ({ orderId: order.id, productId: p.id, productName: p.name, unitPrice: p.priceAmount }))
    );
    return order.id;
  });
}

export interface PressOrderUpdate {
  status: PressStatus;
  admin_note?: string | null;
  delivery_url?: string | null;
  expected_delivery_date?: string | null;
  supplier_name?: string | null;
  supplier_cost?: number | string | null;
  internal_note?: string | null;
}

/**
 * Admin status/field update in one transaction: admin re-checked, order
 * locked FOR UPDATE (two admins cannot both move it — the second sees
 * the committed status and the transition rules judge that), order and
 * fulfillment written together. The caller emails the client after the
 * commit when `changed`.
 */
export async function updatePressOrderPg(adminId: string, id: string, input: PressOrderUpdate) {
  if (!UUID_RE.test(id)) throw new PressError("Not found", 404);
  return getDb().transaction(async (tx) => {
    await requireAdminTx(tx, adminId);
    const [order] = await tx
      .select({
        id: pressReleaseOrders.id,
        userId: pressReleaseOrders.userId,
        headline: pressReleaseOrders.headline,
        status: pressReleaseOrders.status,
        deliveryUrl: pressReleaseOrders.deliveryUrl,
        expectedDeliveryAt: pressReleaseOrders.expectedDeliveryAt,
      })
      .from(pressReleaseOrders)
      .where(eq(pressReleaseOrders.id, id))
      .for("update");
    if (!order) throw new PressError("Not found", 404);

    const changed = order.status !== input.status;
    if (!canMovePress(order.status, input.status)) {
      throw new PressError(
        `A ${order.status.replaceAll("_", " ")} order cannot be moved to ${input.status.replaceAll("_", " ")}.`,
        409
      );
    }

    let deliveryUrl: string | null = order.deliveryUrl ?? null;
    if (input.delivery_url !== undefined) {
      const raw = (input.delivery_url ?? "").trim();
      if (raw) {
        const checked = validateDeliveryUrl(raw);
        if (!checked.ok) throw new PressError(checked.error, 400);
        deliveryUrl = checked.value;
      } else {
        deliveryUrl = null;
      }
    }
    if (input.status === "published") {
      const checked = validateDeliveryUrl(deliveryUrl);
      if (!checked.ok) throw new PressError(checked.error, 400);
    }

    let expectedAt: Date | null = order.expectedDeliveryAt ?? null;
    if (input.expected_delivery_date !== undefined) {
      const raw = (input.expected_delivery_date ?? "").trim();
      if (!raw) expectedAt = null;
      else if (/^\d{4}-\d{2}-\d{2}$/.test(raw) && Number.isFinite(new Date(`${raw}T00:00:00Z`).getTime())) {
        expectedAt = new Date(`${raw}T00:00:00Z`);
      } else {
        throw new PressError("Expected delivery must be a date (YYYY-MM-DD).", 400);
      }
    }

    const cost = validateSupplierCost(input.supplier_cost);
    if (!cost.ok) throw new PressError(cost.error, 400);

    const now = new Date();
    await tx
      .update(pressReleaseOrders)
      .set({
        status: input.status,
        adminNote: input.admin_note ?? null,
        deliveryUrl,
        expectedDeliveryAt: expectedAt,
        ...(changed ? { statusChangedAt: now } : {}),
        ...(changed && input.status === "published" ? { deliveredAt: now } : {}),
      })
      .where(eq(pressReleaseOrders.id, id));

    // Admin-only fields (never visible to the client), same transaction.
    if (input.supplier_name !== undefined || input.supplier_cost !== undefined || input.internal_note !== undefined) {
      const values = {
        orderId: id,
        supplierName: input.supplier_name || null,
        supplierCost: cost.value === null ? null : fromCents(Math.round(cost.value * 100)),
        internalNote: input.internal_note || null,
        updatedAt: now,
      };
      await tx
        .insert(pressReleaseFulfillment)
        .values(values)
        .onConflictDoUpdate({ target: pressReleaseFulfillment.orderId, set: values });
    }

    return {
      changed,
      userId: order.userId,
      headline: order.headline,
      deliveryUrl,
      expectedAt: iso(expectedAt),
    };
  });
}
