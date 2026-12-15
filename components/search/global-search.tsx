"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { Money } from "@/components/currency/money";

interface SearchResult {
  id: string;
  domain: string;
  niche: string;
  da: number | null;
  dr: number | null;
  dr_verified: number | null;
  price_amount: number | null;
  link_type: string;
}

/**
 * Debounced autocomplete over /api/search. `browseHref` lets the two
 * headers (marketing vs dashboard) point results at the right detail
 * route — /browse/[id] for logged-out visitors, /dashboard/browse/[id]
 * for authenticated users.
 */
export function GlobalSearch({
  browseHref = "/browse",
  className,
  placeholder = "Search by niche…",
}: {
  browseHref?: string;
  className?: string;
  placeholder?: string;
}) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputId = useId();
  const listboxId = `${inputId}-listbox`;
  const optionId = (i: number) => `${inputId}-option-${i}`;
  const expanded = open && !loading && results.length > 0;
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);

    if (query.trim().length < 2) {
      setResults([]);
      return;
    }

    debounceRef.current = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(query.trim())}`);
        const body = await res.json();
        setResults(body.results ?? []);
        setOpen(true);
      } finally {
        setLoading(false);
      }
    }, 300);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query]);

  useEffect(() => {
    if (activeIndex >= 0) document.getElementById(optionId(activeIndex))?.scrollIntoView({ block: "nearest" });
    // optionId is derived from the stable inputId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex]);

  function goToSite(id: string) {
    setOpen(false);
    setQuery("");
    router.push(`${browseHref}/${id}`);
  }

  return (
    <div ref={containerRef} className={cn("relative w-full max-w-xs", className)}>
      <label htmlFor={inputId} className="sr-only">
        Search sites by niche or domain
      </label>
      <input
        id={inputId}
        type="search"
        autoComplete="off"
        value={query}
        onChange={(e) => { setQuery(e.target.value); setActiveIndex(-1); }}
        onFocus={() => results.length > 0 && setOpen(true)}
        role="combobox"
        aria-expanded={expanded}
        aria-controls={listboxId}
        aria-autocomplete="list"
        aria-activedescendant={expanded && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open) { setOpen(false); setActiveIndex(-1); e.stopPropagation(); return; }
          if (!results.length) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
            const step = e.key === "ArrowDown" ? 1 : -1;
            setActiveIndex((i) =>
              i < 0 ? (step > 0 ? 0 : results.length - 1) : (i + step + results.length) % results.length
            );
          } else if (e.key === "Enter" && expanded && activeIndex >= 0) {
            e.preventDefault();
            goToSite(results[activeIndex].id);
          }
        }}
        placeholder={placeholder}
        className="w-full rounded-chip border border-line bg-white px-3 py-1.5 text-sm outline-none focus:border-signal"
      />
      {open && (
        <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-80 overflow-y-auto rounded-chip border border-line bg-white shadow-lg">
          {/* Screen readers get the outcome without moving focus; the
              results are a listbox driven from the combobox input
              (arrow keys + Enter, aria-activedescendant). */}
          <p role="status" className="sr-only">
            {loading ? "Searching" : results.length ? `${results.length} sites found` : `No sites match ${query}`}
          </p>
          {loading && <p className="p-3 text-xs text-muted">Searching…</p>}
          {!loading && !results.length && (
            <p className="p-3 text-xs text-muted">No sites match &quot;{query}&quot;.</p>
          )}
          {!loading && results.length > 0 && (
            <ul role="listbox" id={listboxId} aria-label="Matching sites">
              {results.map((r, i) => (
                <li
                  key={r.id}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === activeIndex}
                  onClick={() => goToSite(r.id)}
                  onMouseEnter={() => setActiveIndex(i)}
                  className={cn(
                    "block w-full cursor-pointer border-b border-line px-3 py-2 text-left text-sm last:border-b-0 hover:bg-paper",
                    i === activeIndex && "bg-paper"
                  )}
                >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-medium">{r.domain}</span>
                  {r.price_amount != null && (
                    <span className="text-xs text-muted">
                      <Money amount={r.price_amount} />
                    </span>
                  )}
                </div>
                <div className="mt-0.5 flex flex-wrap gap-2 text-xs text-muted">
                  <span>{r.niche}</span>
                  {r.da != null && <span>DA {r.da}</span>}
                  {(r.dr_verified ?? r.dr) != null && <span>DR {r.dr_verified ?? r.dr}</span>}
                </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
