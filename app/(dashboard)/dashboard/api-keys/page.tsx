import Link from "next/link";
import { ApiKeyManager, type ApiKeyView } from "@/components/api-keys/api-key-manager";
import { getLinkLimits, isLinkFeatureOn } from "@/lib/links/server";
import { getGuardUser } from "@/lib/auth/guard";

export const metadata = { title: "API keys" };

export default async function ApiKeysPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  if (!(await isLinkFeatureOn())) {
    return (
      <div>
        <h1 className="mb-2 font-display text-2xl font-medium">API keys</h1>
        <p className="text-muted">Link management is temporarily turned off. Please check back soon.</p>
      </div>
    );
  }

  // api_keys is server-only (not even hashes leave the server): read it
  // here from PostgreSQL, scoped to this user, hash never selected.
  const { dbDashboardApiKeys } = await import("@/lib/links/db");
  const [{ keys: rows, role }, limits] = await Promise.all([dbDashboardApiKeys(user.id), getLinkLimits()]);
  const nowMs = new Date().getTime();
  const keys: ApiKeyView[] = rows.map((k) => ({ ...k, expired: !!k.expires_at && Date.parse(k.expires_at) <= nowMs }));
  const isAdmin = role === "admin";
  const active = keys.filter((k) => !k.revoked_at).length;
  const max = limits.api_max_keys_per_user;

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-medium">API keys</h1>
        <p className="text-sm text-muted">
          Create short links and read click statistics from your own tools. Limit: {limits.api_rate_per_minute} requests per minute per key.{" "}
          <Link href="/api-docs" className="underline">
            API documentation
          </Link>
        </p>
      </div>
      {max === 0 && !isAdmin ? (
        <p className="rounded-chip border border-line bg-white p-4 text-sm text-muted">API keys are not available right now.</p>
      ) : (
        <ApiKeyManager keys={keys} canCreate={isAdmin || active < max} />
      )}
    </div>
  );
}
