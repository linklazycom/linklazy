"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Field } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/components/links/api";
import { cn } from "@/lib/utils";

export interface DomainView {
  id: string;
  hostname: string;
  status: "pending" | "verified" | "active" | "disabled";
  root_redirect_url: string | null;
  last_checked_at: string | null;
}

const STATUS_STYLE: Record<DomainView["status"], string> = {
  pending: "bg-amber-soft text-amber-dark",
  verified: "bg-brand-soft text-brand-violet",
  active: "bg-signal-soft text-signal-dark",
  disabled: "bg-red-50 text-red-700",
};
const STATUS_LABEL: Record<DomainView["status"], string> = {
  pending: "Waiting for DNS",
  verified: "Ownership confirmed",
  active: "Active",
  disabled: "Disabled",
};

/**
 * Batch E1: custom-domain provisioning is off (lib/domains/availability.ts),
 * so there is no add form, no DNS instructions and no "Check again" here —
 * showing them would promise a connection the server cannot make. Domains
 * already on the account are listed exactly as stored; the owner can still
 * edit an active domain's bare-domain redirect or remove the domain.
 */
function DomainCard({ d }: { d: DomainView }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [root, setRoot] = useState(d.root_redirect_url ?? "");
  const [rootMsg, setRootMsg] = useState<string | null>(null);

  async function remove() {
    if (!window.confirm(`Remove ${d.hostname}? Links will stop working on this domain (they keep working on linklazy.com).`)) return;
    setBusy(true);
    const res = await apiRequest(`/api/domains/${d.id}`, "DELETE");
    setBusy(false);
    if (!res.ok) return setMsg(res.error);
    router.refresh();
  }
  async function saveRoot(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setRootMsg(null);
    const res = await apiRequest(`/api/domains/${d.id}`, "PATCH", { root_redirect_url: root.trim() || null });
    setBusy(false);
    setRootMsg(res.ok ? "Saved." : res.error);
    if (res.ok) router.refresh();
  }

  return (
    <div className="space-y-4 rounded-chip border border-line bg-white p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="break-all font-mono text-base font-medium">{d.hostname}</h3>
        <span className={cn("rounded-chip px-2 py-0.5 text-xs font-medium", STATUS_STYLE[d.status])}>{STATUS_LABEL[d.status]}</span>
      </div>

      {d.status === "disabled" && <p className="text-sm text-red-700">This domain was switched off by an administrator. Contact support if you think this is a mistake.</p>}

      <p className="text-sm text-muted">
        This domain is kept on your account as it is. Custom-domain connection is not available right now, so we cannot connect it or confirm it is
        serving your links. Your short links keep working on linklazy.com.
      </p>

      {msg && <p className="text-sm text-red-600">{msg}</p>}

      {d.status === "active" && (
        <form onSubmit={saveRoot} className="space-y-2 border-t border-line pt-4">
          <Field
            id={`root-${d.id}`}
            label="Where should the bare domain go? (optional)"
            hint={`Visitors who open https://${d.hostname}/ without a slug are sent here. Leave empty to show a "not found" page.`}
            placeholder="https://yourbrand.com"
            value={root}
            onChange={(e) => setRoot(e.target.value)}
          />
          <div className="flex items-center gap-3">
            <Button size="sm" variant="secondary" type="submit" disabled={busy}>
              Save
            </Button>
            {rootMsg && <span className={cn("text-xs", rootMsg === "Saved." ? "text-signal-dark" : "text-red-600")}>{rootMsg}</span>}
          </div>
        </form>
      )}

      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={remove}>
          Remove
        </Button>
      </div>
    </div>
  );
}

export function DomainManager({ domains, unavailableMessage }: { domains: DomainView[]; unavailableMessage: string }) {
  return (
    <div className="space-y-6">
      <p className="rounded-chip border border-line bg-white p-4 text-sm text-muted">{unavailableMessage}</p>
      {domains.map((d) => (
        <DomainCard key={d.id} d={d} />
      ))}
    </div>
  );
}
