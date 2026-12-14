import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { MetricChip } from "@/components/ui/metric-chip";
import { ChatWindow } from "@/components/orders/chat-window";
import { getGuardUser } from "@/lib/auth/guard";
import { dbOrderMessagesHeader } from "@/lib/db/queries/dashboard-pages";

export default async function OrderMessagesPage({
  params,
}: {
  params: Promise<{ orderId: string }>;
}) {
  const { orderId } = await params;
  const { user } = await getGuardUser();
  if (!user) redirect("/login");

  // PG read with the party check in the query itself (buyer or seller
  // only); the real domain is correct for an order party. The chat
  // window itself is still Batch F (realtime).
  const order = await dbOrderMessagesHeader(orderId, user);
  if (!order) notFound();
  const domain = order.domain;

  return (
    <div className="max-w-2xl">
      <Link href={`/dashboard/orders/${order.id}`} className="mb-4 inline-block text-sm text-muted underline">
        ← Back to order
      </Link>

      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="font-display text-2xl font-medium">{domain ?? "Order"} — messages</h1>
          <p className="mt-1 truncate text-xs text-muted">{order.target_url}</p>
        </div>
        <MetricChip label="Status" value={order.status} tone={order.status === "accepted" ? "verified" : "price"} />
      </div>

      <ChatWindow orderId={order.id} userId={user.id} />
    </div>
  );
}
