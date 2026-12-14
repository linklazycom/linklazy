import type { ReactNode } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";

export const dynamic = "force-dynamic";

// A bKash/PayPal payment still "initiated" after this long was either abandoned
// or paid-but-not-confirmed (browser closed, callback failed). Worth a look.
const STUCK_AFTER_MINUTES = 30;

function shortId(id: string) {
  return id.slice(0, 8);
}

function Section({
  title,
  hint,
  count,
  children,
}: {
  title: string;
  hint: string;
  count: number;
  children: ReactNode;
}) {
  return (
    <section className="mb-8">
      <div className="mb-2 flex items-baseline justify-between">
        <h2 className="font-display text-lg font-medium">{title}</h2>
        <span className={`text-sm ${count > 0 ? "font-medium text-red-600" : "text-muted"}`}>
          {count > 0 ? `${count} to review` : "All clear"}
        </span>
      </div>
      <p className="mb-3 text-sm text-muted">{hint}</p>
      {children}
    </section>
  );
}

/** Time N minutes ago (kept outside the page so the render stays pure). */
function minutesAgo(minutes: number): Date {
  return new Date(Date.now() - minutes * 60_000);
}

export default async function AdminPaymentHealthPage() {
  const { user } = await getGuardUser();
  if (!user) redirect("/login?next=/admin");
  const { dbAdminPaymentHealth, isActiveAdminPg } = await import("@/lib/db/queries/admin-core");
  if (!(await isActiveAdminPg(user))) redirect("/dashboard");
  // 1) payments that never finished, 2) paid orders with no payment
  // record, 3) accepted orders without a seller payout — see
  // lib/db/queries/admin-core.ts for the exact windows.
  const { stuck, missingPayment, noPayout } = await dbAdminPaymentHealth(
    user,
    minutesAgo(STUCK_AFTER_MINUTES)
  );

  return (
    <div>
      <h1 className="mb-2 font-display text-2xl font-medium">Payment health</h1>
      <p className="mb-8 text-sm text-muted">
        Read-only checks that catch money that is stuck or does not add up. Nothing here changes data.
      </p>

      <Section
        title="Payments stuck in “initiated”"
        hint={`bKash/PayPal payments older than ${STUCK_AFTER_MINUTES} minutes that never completed. Check the payment in the provider's dashboard before doing anything: if the customer was charged, the wallet/order must be fixed by hand; otherwise it was simply abandoned.`}
        count={stuck.length}
      >
        <div className="space-y-2">
          {stuck.map((p) => (
            <div key={p.id} className="rounded-chip border border-line bg-white p-3 text-sm">
              <span className="font-medium">
                {p.provider} · {p.amount} {p.currency}
              </span>
              {p.credit_amount_bdt ? <span className="text-muted"> (wallet top-up ৳{p.credit_amount_bdt})</span> : null}
              <span className="text-muted"> · {new Date(p.created_at).toLocaleString()}</span>
              {p.order_id ? (
                <Link href={`/admin/orders/${p.order_id}`} className="ml-2 underline">
                  order {shortId(p.order_id)}
                </Link>
              ) : (
                <span className="ml-2 text-muted">top-up · payment {shortId(p.id)}</span>
              )}
            </div>
          ))}
        </div>
      </Section>

      <Section
        title="Paid orders with no payment record"
        hint="These orders are past the payment step but nothing proves money is held. They cannot be paid out until a payment record exists."
        count={missingPayment.length}
      >
        <div className="space-y-2">
          {missingPayment.map((o) => (
            <div key={o.id} className="rounded-chip border border-line bg-white p-3 text-sm">
              <Link href={`/admin/orders/${o.id}`} className="font-medium underline">
                order {shortId(o.id)}
              </Link>
              <span className="text-muted">
                {" "}
                · {o.status} · ৳{o.price_amount} · {new Date(o.created_at).toLocaleString()}
              </span>
            </div>
          ))}
        </div>
      </Section>

      <Section
        title="Accepted orders without a seller payout"
        hint="The order is accepted, but no matching “Order payout” entry was found in the seller's wallet ledger within 30 minutes of acceptance. The check is approximate, so confirm in the wallet ledger first."
        count={noPayout.length}
      >
        <div className="space-y-2">
          {noPayout.map((o) => (
            <div key={o.id} className="rounded-chip border border-line bg-white p-3 text-sm">
              <Link href={`/admin/orders/${o.id}`} className="font-medium underline">
                order {shortId(o.id)}
              </Link>
              <span className="text-muted">
                {" "}
                · ৳{o.price_amount} · accepted {o.accepted_at ? new Date(o.accepted_at).toLocaleString() : ""}
              </span>
            </div>
          ))}
        </div>
      </Section>

      <p className="text-xs text-muted">
        Showing up to the 300 most recent paid orders and 100 stuck payments.
      </p>
    </div>
  );
}
