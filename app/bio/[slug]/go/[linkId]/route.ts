import { NextResponse, after } from "next/server";
import { isPlausibleSlug, normalizeSlug } from "@/lib/links/slug";
import { isSafeRedirectTarget, hostMatchesDomain } from "@/lib/links/url";
import { isLikelyBot } from "@/lib/links/bot";
import { getLinkBlocklist, isLinkFeatureOn } from "@/lib/links/server";
import { bumpBioLinkClick, getPublicBioLink } from "@/lib/bio/service";

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store, max-age=0", "X-Robots-Tag": "noindex, nofollow" };

/** Counts a click on a bio-page link, then redirects. Re-checks takedown/blocklist on every click. */
export async function GET(request: Request, { params }: { params: Promise<{ slug: string; linkId: string }> }) {
  const { slug: rawSlug, linkId } = await params;
  const slug = normalizeSlug(rawSlug);
  const back = new NextResponse(null, { status: 404, headers: HEADERS });
  if (!isPlausibleSlug(slug) || !/^[0-9a-f-]{36}$/i.test(linkId)) return back;
  if (!(await isLinkFeatureOn())) return back;

  // Batch E1: AdminBolt PG; published, not-disabled page + active link only.
  const link = await getPublicBioLink(slug, linkId);
  if (!link || !isSafeRedirectTarget(link.url)) return back;

  const blocklist = await getLinkBlocklist();
  const host = new URL(link.url).hostname;
  if (blocklist.domains.some((d) => hostMatchesDomain(host, d))) return back;

  if (!isLikelyBot(request.headers.get("user-agent"))) {
    after(async () => {
      await bumpBioLinkClick(link.id);
    });
  }
  return NextResponse.redirect(link.url, { status: 302, headers: HEADERS });
}
