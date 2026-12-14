import Link from "next/link";
import { DomainManager, type DomainView } from "@/components/domains/domain-manager";
import { isLinkFeatureOn, getLinkLimits } from "@/lib/links/server";
import { listDomainsForUser } from "@/lib/domains/service";
import { CUSTOM_DOMAINS_UNAVAILABLE_MESSAGE } from "@/lib/domains/availability";
import { getGuardUser } from "@/lib/auth/guard";

export const metadata = { title: "Custom domains" };

export default async function DomainsPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  if (!(await isLinkFeatureOn())) {
    return (
      <div>
        <h1 className="mb-2 font-display text-2xl font-medium">Custom domains</h1>
        <p className="text-muted">Link management is temporarily turned off. Please check back soon.</p>
      </div>
    );
  }

  // Batch E1: AdminBolt PG only, scoped to this owner; the role comes
  // from PG profiles via getGuardUser(). Provisioning is off, so the
  // page lists existing rows and says so (lib/domains/availability.ts).
  const [list, limits] = await Promise.all([listDomainsForUser(user.id), getLinkLimits()]);
  const isAdmin = user.role === "admin";
  const max = limits.domain_max_per_user;

  const domains: DomainView[] = list.map((r) => ({
    id: r.id,
    hostname: r.hostname,
    status: r.status as DomainView["status"],
    root_redirect_url: r.root_redirect_url,
    last_checked_at: r.last_checked_at,
  }));

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-medium">Custom domains</h1>
        <p className="text-sm text-muted">
          Use your own domain for short links, for example <code className="font-mono">go.yourbrand.com/sale</code>.{" "}
          {isAdmin ? `${list.length} domains` : `${list.length} of ${max} domains used`}.{" "}
          <Link href="/dashboard/links" className="underline">
            Back to short links
          </Link>
        </p>
      </div>
      <DomainManager domains={domains} unavailableMessage={CUSTOM_DOMAINS_UNAVAILABLE_MESSAGE} />
      <p className="text-sm text-muted">
        There is no self-service setup and no DNS record to add right now. If you need a custom domain,{" "}
        <Link href="/dashboard/support" className="underline">
          contact support
        </Link>{" "}
        to ask about manual setup — please do not change your DNS unless support confirms the setup and gives you the exact records.
      </p>
      <p className="text-xs text-muted">
        Your links keep working on linklazy.com. When custom domains return, only redirects are served on your domain — nothing else from LinkLazy.
      </p>
    </div>
  );
}
