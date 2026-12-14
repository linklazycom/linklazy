import Link from "next/link";
import { redirect } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";

export default async function AdminOverviewPage() {
  const { user } = await getGuardUser();
  if (!user) redirect("/login?next=/admin");
  const { dbAdminOverview, isActiveAdminPg } = await import("@/lib/db/queries/admin-core");
  if (!(await isActiveAdminPg(user))) redirect("/dashboard");
  const { pendingSites, openDisputes, totalUsers, flaggedUsers, activeOrders, newContactMessages } =
    await dbAdminOverview(user);

  const cards = [
    { label: "Pending site approvals", value: pendingSites, href: "/admin/sites", urgent: !!pendingSites },
    { label: "Open disputes", value: openDisputes, href: "/admin/disputes", urgent: !!openDisputes },
    { label: "Total users", value: totalUsers, href: "/admin/users", urgent: false },
    { label: "Flagged accounts", value: flaggedUsers, href: "/admin/users", urgent: !!flaggedUsers },
    { label: "Active orders", value: activeOrders, href: "/admin/orders", urgent: false },
    { label: "New contact messages", value: newContactMessages, href: "/admin/contact-messages", urgent: !!newContactMessages },
  ];

  return (
    <div>
      <h1 className="mb-6 font-display text-2xl font-medium">Overview</h1>
      <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-3">
        {cards.map((c) => (
          <Link
            key={c.label}
            href={c.href}
            className={`rounded-chip border p-5 hover:border-brand-violet ${
              c.urgent ? "border-amber/40 bg-amber-soft" : "border-line bg-white"
            }`}
          >
            <p className="mb-1 text-xs text-muted">{c.label}</p>
            <p className={`font-display text-2xl font-medium ${c.urgent ? "text-amber" : ""}`}>
              {c.value}
            </p>
          </Link>
        ))}
      </div>
    </div>
  );
}
