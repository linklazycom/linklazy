import { NextResponse } from "next/server";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { maskDomain } from "@/lib/mask-domain";
import { CANDIDATE_SCAN_TIMEOUT_MS, scanBuyerSite } from "@/lib/site-scanner";
import { classifyNicheWithAi } from "@/lib/ai-niche-detect";
import { mayAutoOrderForNiche, NICHES } from "@/lib/niches";
import { autoOrderSiteCap } from "@/lib/order-limits";

const scanSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1, "URL is required")
    .max(2048)
    .refine((v) => /^https?:\/\//.test(v), "Include http:// or https://"),
  auto_order: z.boolean().default(false),
  target_url: z.string().url().max(2048).optional(),
  anchor_text: z.string().trim().min(1).max(200).optional(),
  max_budget: z.coerce.number().int().min(1).max(100_000_000).optional(),
  max_sites: z.coerce.number().int().min(1).max(10).optional(),
  // If the buyer overrides the auto-detected niche (either because
  // detection failed or picked the wrong one), skip keyword matching
  // and use this niche directly for the site-matching step.
  manual_niche: z.enum(NICHES as unknown as [string, ...string[]]).optional(),
});

const RESULT_LIMIT = 30;

/**
 * A fetch failure in words that are safe to store and show: the scanner's
 * own private-address and HTTP-status messages, nothing raw (a network
 * error can carry hosts, redirects or request details).
 */
function safeScanError(err: unknown): string {
  const msg = err instanceof Error ? err.message : "";
  if (msg.startsWith("This URL points to a private or internal address")) return msg;
  if (/^Site responded with status \d{3}$/.test(msg)) return msg;
  return "The site could not be reached.";
}

/**
 * POST /api/buyer-scan
 *
 * 1. Fetches the buyer's URL and detects a niche via keyword matching.
 * 2. Finds approved, paid-accepting seller sites in that niche.
 * 3. If auto_order was requested AND the niche was picked by the buyer
 *    or maps exactly to the same-named listing category
 *    (mayAutoOrderForNiche — the checkbox is ticked before candidates
 *    are seen, so a broadened auto-detected match never spends wallet
 *    money unconfirmed), places a wallet-paid bulk order
 *    against the top matches (bounded by max_budget/max_sites) using
 *    the PG money transaction (lib/db/money/orders.ts: buyer and site
 *    rows locked FOR UPDATE, prices re-read from the locked rows).
 *
 * Batch E4b: AdminBolt PG only (lib/buyer-scan-db.ts). History and scan
 * writes are scoped to the buyer, candidates are approved-only with
 * masked domains unless the sites_public identity rules allow the real
 * one, the seller's id/name never leave the server, outbound fetches
 * stay in lib/site-scanner.ts (safe-fetch SSRF protection, capped time
 * and size), and provider/AI errors are reduced to a plain flag so no
 * key or request URL can leak.
 *
 * If auto_order is true, target_url + anchor_text are required (there's
 * nothing to auto-order without them).
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Your account cannot use this feature." }, { status: 403 });
  }

  const parsed = scanSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const input = parsed.data;

  if (input.auto_order && (!input.target_url || !input.anchor_text)) {
    return NextResponse.json(
      { error: "target_url and anchor_text are required when auto_order is on" },
      { status: 400 }
    );
  }

  const scanDb = await import("@/lib/buyer-scan-db");
  // 1. Rate-limit (5 scans/hour/buyer — each scan can trigger up to ~16
  // outbound fetches), insert the pending row so the buyer has a record
  // even if the fetch fails, and prune old unsaved history: one locked
  // transaction, so parallel requests cannot race past the limit.
  let scanId: string | null;
  try {
    scanId = await scanDb.startBuyerScanPg(user.id, {
      url: input.url,
      autoOrder: input.auto_order,
      maxBudget: input.max_budget ?? null,
      maxSites: input.max_sites ?? null,
    });
  } catch {
    return NextResponse.json({ error: "Could not start scan" }, { status: 500 });
  }
  if (!scanId) {
    return NextResponse.json(
      { error: `You've hit the limit of ${scanDb.SCAN_LIMIT_PER_HOUR} scans per hour. Please try again later.` },
      { status: 429 }
    );
  }
  const scanRow = { id: scanId };

  // 2. Run the scan. If the buyer already supplied a manual_niche
  // (either a retry after a failed auto-detect, or an explicit
  // override), skip keyword matching entirely and trust their pick —
  // we still attempt the fetch so confidence/matchedKeywords are
  // filled in for display, but a fetch failure here is non-fatal.
  let detectedNiche: string | null = input.manual_niche ?? null;
  let confidence = input.manual_niche ? 100 : 0;
  let matchedKeywords: string[] = [];
  let scanErrorMessage: string | null = null;
  let detectionMethod: "keyword" | "ai" | "manual" = input.manual_niche ? "manual" : "keyword";
  let aiVotes: { provider: string; niche: string | null; error?: string }[] = [];

  try {
    const result = await scanBuyerSite(input.url);
    if (!input.manual_niche) {
      detectedNiche = result.detectedNiche;
      confidence = result.confidence;
    }
    matchedKeywords = result.matchedKeywords;

    // 2b. AI fallback — only runs when keyword detection is missing or
    // weak, and only if the admin has enabled at least one provider.
    // This keeps the common case free; AI cost is only paid on the
    // harder-to-classify sites.
    if (!input.manual_niche) {
      const settings = await scanDb.dbAiNicheSettings().catch(() => ({ providers: [], minConfidence: 40 }));
      const enabledProviders = settings.providers;
      const shouldTryAi =
        enabledProviders.length > 0 &&
        (detectedNiche === null || confidence < settings.minConfidence);

      if (shouldTryAi && result.pageText) {
        const aiResult = await classifyNicheWithAi(result.pageText, enabledProviders);
        // Provider error text never leaves the server (it can name a
        // missing key or carry a request URL); the UI only needs the flag.
        aiVotes = aiResult.votes.map((v) => ({ provider: v.provider, niche: v.niche, ...(v.error ? { error: "unavailable" } : {}) }));
        // Only override if AI actually found something — never let an
        // AI failure erase a weak-but-real keyword match.
        if (aiResult.niche) {
          detectedNiche = aiResult.niche;
          confidence = aiResult.confidence;
          detectionMethod = "ai";
        }
      }
    }
  } catch (err) {
    scanErrorMessage = safeScanError(err);
    if (!input.manual_niche) {
      await scanDb.updateOwnScanPg(user.id, scanRow.id, { status: "failed", errorMessage: scanErrorMessage }).catch(() => {});
      return NextResponse.json(
        { error: `Couldn't scan that URL: ${scanErrorMessage}`, niches: NICHES },
        { status: 422 } // not 502: Cloudflare would replace the JSON body with its own error page
      );
    }
    // Manual niche was given, so a fetch failure just means we lose the
    // confidence/keyword display — the match step below can still run.
  }

  if (!detectedNiche) {
    await scanDb.updateOwnScanPg(user.id, scanRow.id, { status: "failed", errorMessage: "Couldn't confidently detect a niche" }).catch(() => {});
    return NextResponse.json(
      {
        error:
          "Couldn't confidently detect a niche from that page, even with AI assistance. Pick your niche manually below and we'll use that instead.",
        niches: NICHES,
      },
      { status: 422 }
    );
  }

  // 3. Find candidate seller sites: the listing categories the niche
  // maps to (lib/niches.ts), admin-approved. No
  // accepts_paid filter here — every approved site in the niche should
  // show up in the scan result; accepts_paid only matters later when
  // the buyer actually tries to place a paid order against one.
  let candidateSites;
  let realDomainById: Map<string, string>;
  let listingCategories: string[];
  try {
    ({ sites: candidateSites, realDomainById, listingCategories } = await scanDb.dbScanCandidates(user, detectedNiche, RESULT_LIMIT));
  } catch {
    await scanDb.updateOwnScanPg(user.id, scanRow.id, { status: "failed", errorMessage: "Matching failed" }).catch(() => {});
    return NextResponse.json({ error: "Could not match sites right now. Please try again." }, { status: 500 });
  }

  // 3b. Re-rank the top candidates by content overlap with the buyer's
  // own site, not just DR — scan each candidate's homepage (same
  // keyword-matching scanner, reused) and score by how many of the
  // buyer's matched keywords also show up there. This is a best-effort
  // pass: any candidate that fails to fetch (timeout, blocked, etc)
  // just keeps its DR-based position instead of being dropped.
  const rerankPool = candidateSites.slice(0, 15);
  const rest = candidateSites.slice(15);

  // Response domains are masked unless unlocked, so they can't be
  // scanned. The real domains stay in this server-only map for the scan
  // only; they are never put in the response.

  const overlapScores = await Promise.allSettled(
    rerankPool.map(async (site) => {
      const realDomain = realDomainById.get(site.id);
      if (!realDomain) return { id: site.id, overlap: 0 };
      const domainUrl = realDomain.startsWith("http") ? realDomain : `https://${realDomain}`;
      const sellerScan = await scanBuyerSite(domainUrl, CANDIDATE_SCAN_TIMEOUT_MS);
      const overlap = matchedKeywords.filter((kw) => sellerScan.matchedKeywords.includes(kw)).length;
      return { id: site.id, overlap };
    })
  );

  const overlapById = new Map<string, number>();
  overlapScores.forEach((r) => {
    if (r.status === "fulfilled") overlapById.set(r.value.id, r.value.overlap);
  });

  const rerankedPool = [...rerankPool].sort((a, b) => {
    const overlapDiff = (overlapById.get(b.id) ?? 0) - (overlapById.get(a.id) ?? 0);
    if (overlapDiff !== 0) return overlapDiff;
    return (b.dr ?? 0) - (a.dr ?? 0); // tie-break on DR, same as before
  });

  const matchedSites = [...rerankedPool, ...rest].map((s) => ({
    ...s,
    relevance_overlap: overlapById.get(s.id) ?? null,
  }));

  const resultSiteIds = matchedSites.map((s) => s.id);

  await scanDb
    .updateOwnScanPg(user.id, scanRow.id, {
      status: "scanned",
      detectedNiche,
      confidence,
      matchedKeywords,
      resultSiteIds,
    })
    .catch(() => {});

  // 4. Auto-order, if requested.
  let autoOrder: {
    placed: boolean;
    createdOrderIds: string[];
    skipped: { domain: string; reason: string }[];
    newBalance?: number;
    error?: string;
  } | null = null;

  if (input.auto_order && resultSiteIds.length > 0 && !mayAutoOrderForNiche(detectedNiche, detectionMethod)) {
    // Broadened auto-detected match: the buyer ticked auto-order before
    // seeing any candidate, and these sites sit under renamed or extra
    // listing categories, so no wallet money moves unconfirmed. The
    // candidate list below is theirs to review; re-running with the
    // niche picked by hand is the explicit confirmation auto-order needs.
    autoOrder = {
      placed: false,
      createdOrderIds: [],
      skipped: [],
      error:
        `No auto-order was placed: "${detectedNiche}" was detected automatically and matched the listing ` +
        `categories ${listingCategories.join(", ")}, which you have not confirmed. Review the sites below ` +
        `and order the ones you want, or pick the niche yourself and scan again to auto-order.`,
    };
    await scanDb.updateOwnScanPg(user.id, scanRow.id, { autoOrderStatus: "skipped" }).catch(() => {});
    await notifyAutoOrderResult(user.id, autoOrder);
  } else if (input.auto_order && resultSiteIds.length > 0) {
    autoOrder = await runAutoOrder({
      buyerId: user.id,
      allMatches: matchedSites,
      maxBudget: input.max_budget,
      maxSites: input.max_sites,
      targetUrl: input.target_url!,
      anchorText: input.anchor_text!,
    });

    await scanDb
      .updateOwnScanPg(user.id, scanRow.id, {
        autoOrderStatus: autoOrder.error
          ? "skipped"
          : autoOrder.createdOrderIds.length === 0
            ? "insufficient_balance"
            : autoOrder.skipped.length > 0
              ? "partial"
              : "placed",
      })
      .catch(() => {});

    await notifyAutoOrderResult(user.id, autoOrder);
  }

  return NextResponse.json({
    scanId: scanRow.id,
    detectedNiche,
    listingCategories,
    confidence,
    matchedKeywords,
    detectionMethod,
    aiVotes,
    sites: matchedSites,
    autoOrder,
  });
}

async function runAutoOrder({
  buyerId,
  allMatches,
  maxBudget,
  maxSites,
  targetUrl,
  anchorText,
}: {
  buyerId: string;
  allMatches: { id: string; price_amount: number | null; accepts_paid: boolean }[];
  maxBudget?: number;
  maxSites?: number;
  targetUrl: string;
  anchorText: string;
}) {
  // Apply the buyer's caps before the money transaction, so it only
  // ever sees the candidate set the buyer actually authorized — it
  // still re-locks the buyer and site rows, re-reads prices/status and
  // re-checks the wallet balance atomically.
  // Auto-order only makes sense against sites that actually accept paid
  // orders — unlike the scan result list (which now shows every approved
  // site regardless), auto-order must pre-filter here so a max_sites cap
  // doesn't get "wasted" on an exchange-only site the transaction would skip anyway.
  let candidates = allMatches.filter((s) => s.price_amount != null && s.accepts_paid);

  // Blank max_sites is the hard cap, not every paid match in the scan.
  candidates = candidates.slice(0, autoOrderSiteCap(maxSites));

  if (maxBudget) {
    const withinBudget: typeof candidates = [];
    let running = 0;
    for (const site of candidates) {
      const price = site.price_amount!;
      if (running + price > maxBudget) continue;
      running += price;
      withinBudget.push(site);
    }
    candidates = withinBudget;
  }

  if (candidates.length === 0) {
    return { placed: false, createdOrderIds: [], skipped: [], error: "No sites fit the budget/site cap." };
  }

  try {
    const { placeBulkOrderWithWalletPg } = await import("@/lib/db/money/orders");
    const result = await placeBulkOrderWithWalletPg({
      buyerId,
      siteIds: candidates.map((s) => s.id),
      targetUrl,
      anchorText,
      notes: "Auto-placed from site scan match",
      maxBudget: maxBudget ?? null,
    });
    return {
      placed: result.ok && result.createdOrderIds.length > 0,
      createdOrderIds: result.createdOrderIds,
      // Already masked by the money module; masked again so a future
      // change there cannot leak a locked domain through this route.
      skipped: result.skipped.map((k) => ({ ...k, domain: maskDomain(k.domain) })),
      newBalance: result.newBalance,
      error: result.ok ? undefined : (result.error ?? undefined),
    };
  } catch {
    return { placed: false, createdOrderIds: [], skipped: [], error: "Auto-order could not be placed. Please try again." };
  }
}

/**
 * The buyer's notification bell picks this up on its next poll. Reuses
 * the "order" notification type since the
 * notifications.type column has a check constraint we don't want to
 * alter just for this — an auto-placed order is still fundamentally an
 * order-related event.
 */
async function notifyAutoOrderResult(
  userId: string,
  autoOrder: {
    placed: boolean;
    createdOrderIds: string[];
    skipped: { domain: string; reason: string }[];
    error?: string;
  }
) {
  let title: string;
  let bodyText: string;

  if (autoOrder.error) {
    title = "Auto-order couldn't run";
    bodyText = autoOrder.error;
  } else if (autoOrder.createdOrderIds.length === 0) {
    title = "Auto-order skipped — insufficient balance";
    bodyText = "Your wallet balance couldn't cover any matched sites. Top up and try again.";
  } else if (autoOrder.skipped.length > 0) {
    title = `Auto-order partially placed (${autoOrder.createdOrderIds.length} order${
      autoOrder.createdOrderIds.length > 1 ? "s" : ""
    })`;
    bodyText = `${autoOrder.skipped.length} site(s) were skipped — check Orders for details.`;
  } else {
    title = `Auto-order placed: ${autoOrder.createdOrderIds.length} order${
      autoOrder.createdOrderIds.length > 1 ? "s" : ""
    }`;
    bodyText = "Your backlink orders were placed automatically from your site scan.";
  }

  try {
    const { insertScanNotificationPg } = await import("@/lib/buyer-scan-db");
    await insertScanNotificationPg(userId, title, bodyText);
  } catch {
    // Notification failure should never fail the scan/order response itself.
  }
}
