"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";

// Batch B part 2: the viewer's own saved searches come from
// GET /api/dashboard/reads/saved-searches on AdminBolt PostgreSQL; the
// server scopes the read to the signed-in user. The type import is
// type-only, so no PG code reaches the client bundle. Deleting a search
// keeps its existing write route (Batch C).
import type { SavedSearchRow } from "@/lib/db/queries/dashboard-client";

function filtersToQueryString(filters: Record<string, string>): string {
  const params = new URLSearchParams(filters);
  return params.toString();
}

function filtersToSummary(filters: Record<string, string>): string {
  const parts: string[] = [];
  if (filters.niche) parts.push(`niche: ${filters.niche}`);
  if (filters.da_min || filters.da_max) {
    parts.push(`DA ${filters.da_min ?? "0"}–${filters.da_max ?? "100"}`);
  }
  if (filters.price_max) parts.push(`under ৳${filters.price_max}`);
  if (filters.link_type) parts.push(filters.link_type);
  if (filters.exchange_only === "1") parts.push("exchange only");
  return parts.length ? parts.join(" · ") : "All sites";
}

export default function SavedSearchesPage() {
  const [searches, setSearches] = useState<SavedSearchRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  async function load() {
    try {
      const res = await fetch("/api/dashboard/reads/saved-searches", { cache: "no-store" });
      const body = (await res.json().catch(() => null)) as { searches: SavedSearchRow[] } | null;
      if (!res.ok || !body) {
        setLoadError("Could not load your saved searches. Please try again.");
        return;
      }
      setSearches(body.searches);
      setLoadError(null);
    } catch {
      setLoadError("Could not reach the server. Please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function remove(id: string) {
    await fetch(`/api/saved-searches/${id}`, { method: "DELETE" });
    load();
  }

  if (loading) return <p className="text-muted">Loading…</p>;
  if (loadError) return <p className="text-muted">{loadError}</p>;

  return (
    <div>
      <h1 className="mb-2 font-display text-2xl font-medium">Saved searches</h1>
      <p className="mb-6 text-sm text-muted">
        You&apos;ll get an email when a newly approved site matches one of
        these filters.
      </p>

      <div className="space-y-3">
        {searches.map((s) => (
          <div key={s.id} className="rounded-chip border border-line bg-white p-4">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-medium">{s.name || "Untitled search"}</span>
              <Button size="sm" variant="ghost" onClick={() => remove(s.id)}>
                Delete
              </Button>
            </div>
            <p className="mb-3 text-sm text-muted">{filtersToSummary(s.filters)}</p>
            <Link
              href={`/dashboard/browse?${filtersToQueryString(s.filters)}`}
              className="text-sm text-brand-violet underline"
            >
              Run this search
            </Link>
          </div>
        ))}
        {!searches.length && (
          <p className="text-muted">
            No saved searches yet — save one from the{" "}
            <Link href="/dashboard/browse" className="underline">
              Browse
            </Link>{" "}
            page.
          </p>
        )}
      </div>
    </div>
  );
}
