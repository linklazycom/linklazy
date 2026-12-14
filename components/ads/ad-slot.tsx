import { AdHtmlRenderer } from "@/components/ads/ad-html-renderer";

/**
 * Renders nothing if:
 *  - the global site_settings.ads_enabled kill switch is "off"
 *    (a missing row counts as off), or
 *  - no active ad_slots row exists for this known placement, or
 *  - the database cannot be read — an ad must never crash a public page,
 *    which is how the old component behaved too.
 *
 * Batch D: PostgreSQL, lazy-imported so pg never loads at module import
 * time. HTML creatives are admin-supplied and rendered exactly as
 * before (AdHtmlRenderer, scripts included) — no wider than the old
 * component; the missing CSP around this is Batch G.
 */
export async function AdSlot({ placement }: { placement: string }) {
  let slot: Awaited<ReturnType<typeof import("@/lib/db/admin-content").getPublicAdPg>>;
  try {
    const { getPublicAdPg } = await import("@/lib/db/admin-content");
    slot = await getPublicAdPg(placement);
  } catch {
    return null;
  }
  if (!slot) return null;

  if (slot.kind === "html" && slot.html_code) {
    return (
      <div className="ad-slot my-4" data-placement={placement}>
        <AdHtmlRenderer html={slot.html_code} />
      </div>
    );
  }

  if (slot.kind === "image_link" && slot.image_url) {
    const img = (
      // eslint-disable-next-line @next/next/no-img-element -- ad creative is arbitrary admin-supplied content, not an optimizable local asset
      <img src={slot.image_url} alt={slot.alt_text ?? "Advertisement"} className="mx-auto max-w-full rounded-chip" />
    );
    return (
      <div className="ad-slot my-4 text-center" data-placement={placement}>
        <p className="mb-1 text-[10px] uppercase tracking-wide text-muted">Sponsored</p>
        {slot.link_url ? (
          <a href={slot.link_url} target="_blank" rel="noopener noreferrer nofollow sponsored">
            {img}
          </a>
        ) : (
          img
        )}
      </div>
    );
  }

  return null;
}
