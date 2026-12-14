"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { useToolOn } from "@/components/dashboard/tool-flags";

export function WatchlistButton({ siteId, className }: { siteId: string; className?: string }) {
  const toolOn = useToolOn("feature_tool_watchlist");
  const [watching, setWatching] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    async function check() {
      // Identity is resolved server-side by getGuardUser() in the route
      // (better-auth/PG when AUTH_PG is on); guests get watching: false,
      // matching the old logged-out rendering.
      try {
        const res = await fetch(`/api/watchlist/${siteId}`);
        if (res.ok) {
          const body = await res.json().catch(() => null);
          setWatching(Boolean(body?.watching));
        }
      } catch {
        // Keep the default not-watching state on a network error.
      }
      setLoading(false);
    }
    check();
  }, [siteId]);

  async function toggle() {
    setBusy(true);
    const res = await fetch(`/api/watchlist/${siteId}`, {
      method: watching ? "DELETE" : "POST",
    });
    if (res.ok) setWatching(!watching);
    setBusy(false);
  }

  if (loading || !toolOn) return null;

  return (
    <button
      type="button"
      onClick={toggle}
      disabled={busy}
      className={cn(
        "inline-flex items-center gap-1 rounded-chip border px-2 py-1 text-xs transition-colors",
        watching
          ? "border-brand-violet/30 bg-brand-soft text-brand-violet"
          : "border-line bg-white text-muted hover:text-ink",
        className
      )}
      aria-pressed={watching}
    >
      <span>{watching ? "♥" : "♡"}</span>
      {watching ? "Watching" : "Watch"}
    </button>
  );
}
