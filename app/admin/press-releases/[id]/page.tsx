import { notFound } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { MetricChip } from "@/components/ui/metric-chip";
import { isOverdue, marginOf } from "@/lib/press-release-flow";
import { AdminOrderStatus } from "@/components/press-releases/admin-order-status";

export default async function AdminPressReleaseDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await getGuardUser();
  if (!user) return null;
  // Batch E4b: AdminBolt PG (lazy import), admin re-checked in PG.
  const { dbAdminPressDetail } = await import("@/lib/press-release-db");
  const data = await dbAdminPressDetail(user.id, id);
  if (!data) notFound();
  const { order, fulfillment } = data;
  const margin = marginOf(Number(order.total_amount), fulfillment?.supplier_cost);
  const overdue = isOverdue(order, new Date());
  const client = order.profiles;
  return <div className="mx-auto max-w-4xl"><div className="mb-6"><p className="text-sm text-muted">Press release request</p><h1 className="font-display text-2xl font-medium">{order.headline}</h1></div><div className="grid gap-6 lg:grid-cols-[1fr_320px]"><div className="space-y-5 rounded-chip border border-line bg-white p-5"><div className="flex flex-wrap gap-2"><MetricChip label="Client" value={client?.full_name ?? client?.email ?? "Unknown"}/><MetricChip label="Total" value={`৳${Number(order.total_amount).toLocaleString()}`} tone="price" />{margin && <MetricChip label="Margin" value={`৳${margin.margin.toLocaleString()} (${margin.percent}%)`} />}{order.expected_delivery_at && <MetricChip label={overdue ? "Overdue since" : "Expected"} value={new Date(order.expected_delivery_at).toISOString().slice(0, 10)} tone={overdue ? "price" : "default"} />}</div><dl className="space-y-4 text-sm"><div><dt className="text-muted">Website</dt><dd><a className="underline" href={order.website_url} target="_blank">{order.website_url}</a></dd></div><div><dt className="text-muted">Target URL</dt><dd><a className="underline" href={order.target_url} target="_blank">{order.target_url}</a></dd></div><div><dt className="text-muted">Brief</dt><dd className="mt-1 whitespace-pre-wrap">{order.summary}</dd></div>{order.notes && <div><dt className="text-muted">Notes</dt><dd className="mt-1 whitespace-pre-wrap">{order.notes}</dd></div>}<div><dt className="text-muted">Selected options</dt><dd className="mt-2 flex flex-wrap gap-2">{order.press_release_order_items.map((item) => <MetricChip key={item.product_name} label={item.product_name} value={`৳${Number(item.unit_price).toLocaleString()}`} />)}</dd></div></dl></div><AdminOrderStatus orderId={order.id} currentStatus={order.status} currentAdminNote={order.admin_note} totalAmount={Number(order.total_amount)} deliveryUrl={order.delivery_url ?? null} expectedDate={order.expected_delivery_at ? new Date(order.expected_delivery_at).toISOString().slice(0, 10) : ""} supplierName={fulfillment?.supplier_name ?? null} supplierCost={fulfillment?.supplier_cost === null || fulfillment?.supplier_cost === undefined ? null : Number(fulfillment.supplier_cost)} internalNote={fulfillment?.internal_note ?? null} /></div></div>;
}
