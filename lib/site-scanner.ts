import { NICHE_KEYWORDS } from "@/lib/niche-keywords";
import { safeFetch, SafeFetchError } from "@/lib/safe-fetch";

export interface ScanResult {
  detectedNiche: string | null;
  confidence: number; // 0-100
  matchedKeywords: string[];
  pageText: string; // raw extracted signal text, reused by the AI fallback classifier
}

/**
 * Fetches a buyer's homepage and pulls out title, meta description, and
 * heading text — the same lightweight signal set search engines weight
 * most heavily — then scores each niche by keyword hit count.
 *
 * Deliberately simple/free (no AI call): good enough to get a buyer a
 * reasonable starting shortlist, and the buyer can always override the
 * detected niche or manually add/remove sites from the result list.
 */
/** Slow shared-hosting homepages regularly need well over 8s (one live
 * site took 16.5s), so the page a visitor asked us to scan gets 20s.
 * Best-effort background scans pass a shorter budget explicitly. */
export const SCAN_TIMEOUT_MS = 20_000;
export const CANDIDATE_SCAN_TIMEOUT_MS = 8_000;

export async function scanBuyerSite(url: string, timeoutMs: number = SCAN_TIMEOUT_MS): Promise<ScanResult> {
  const html = await fetchHtml(url, timeoutMs);
  const text = extractSignalText(html);

  if (!text) {
    return { detectedNiche: null, confidence: 0, matchedKeywords: [], pageText: "" };
  }

  const lowerText = text.toLowerCase();
  let bestNiche: string | null = null;
  let bestScore = 0;
  let bestMatches: string[] = [];
  let totalHitsAcrossNiches = 0;

  for (const [niche, keywords] of Object.entries(NICHE_KEYWORDS)) {
    const matched: string[] = [];
    for (const kw of keywords) {
      if (keywordMatches(lowerText, kw)) matched.push(kw);
    }
    totalHitsAcrossNiches += matched.length;
    if (matched.length > bestScore) {
      bestScore = matched.length;
      bestNiche = niche;
      bestMatches = matched;
    }
  }

  if (!bestNiche || bestScore === 0) {
    return { detectedNiche: null, confidence: 0, matchedKeywords: [], pageText: text };
  }

  // Confidence = this niche's share of all keyword hits found, so a page
  // that hits many keywords in one niche and almost none elsewhere scores
  // near 100; a page with scattered, ambiguous hits scores lower.
  const confidence = Math.round((bestScore / totalHitsAcrossNiches) * 100);

  return { detectedNiche: bestNiche, confidence, matchedKeywords: bestMatches, pageText: text };
}

const keywordPatterns = new Map<string, RegExp>();

/**
 * Whole-word/phrase keyword match. Plain substring matching counted
 * "cat" inside "education", "app" inside "happy", "car" inside "care"
 * and so on, inflating unrelated niches. A keyword now has to stand on
 * its own (not glued to other letters/digits), with an optional plural "s" so "cat" still finds "cats" and "app" finds "apps". Phrases
 * match across any run of whitespace. Case-insensitive.
 */
export function keywordMatches(text: string, keyword: string): boolean {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return false;
  let pattern = keywordPatterns.get(kw);
  if (!pattern) {
    const escaped = kw
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\s+/g, "\\s+");
    pattern = new RegExp(`(?<![a-z0-9])${escaped}s?(?![a-z0-9])`, "i");
    keywordPatterns.set(kw, pattern);
  }
  return pattern.test(text);
}

// SECURITY: this URL is buyer-supplied and this function runs server-side, so
// it is an SSRF vector. All fetching goes through lib/safe-fetch.ts, which
// blocks private/internal/metadata addresses (checked on the RESOLVED IP, on
// every redirect hop, and at connect time), restricts ports/protocols, and
// caps time and response size.
async function fetchHtml(url: string, timeoutMs: number): Promise<string> {
  let res;
  try {
    res = await safeFetch(url, {
      timeoutMs,
      maxBytes: 2 * 1024 * 1024,
      truncate: true, // title/meta/headings/early paragraphs are all we need
      maxRedirects: 5,
      headers: { "user-agent": "Mozilla/5.0 (compatible; LinkLazyScanner/1.0; +https://linklazy.com)" },
    });
  } catch (err) {
    if (err instanceof SafeFetchError && err.code === "blocked") {
      throw new Error("This URL points to a private or internal address and can't be scanned.");
    }
    throw err;
  }
  if (!res.ok) throw new Error(`Site responded with status ${res.status}`);
  return res.text;
}

/** Pulls <title>, meta description, H1-H3 text, and a slice of body
 *  paragraph text out of raw HTML.
 *
 *  Title/meta/headings alone under-detect niches whose defining words
 *  show up mainly in body copy (e.g. a site about crows might only say
 *  "crow" inside article paragraphs, not in its H1). Pulling in the
 *  first chunk of <p> text closes that gap while staying cheap and
 *  keyword-matchable — no HTML parser dependency needed.
 */
function extractSignalText(html: string): string {
  const parts: string[] = [];

  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (title) parts.push(stripTags(title[1]));

  const metaDesc = html.match(
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i
  );
  if (metaDesc) parts.push(metaDesc[1]);

  const metaKeywords = html.match(
    /<meta[^>]+name=["']keywords["'][^>]+content=["']([^"']*)["']/i
  );
  if (metaKeywords) parts.push(metaKeywords[1]);

  const headings = html.match(/<h[123][^>]*>([\s\S]*?)<\/h[123]>/gi) ?? [];
  for (const h of headings.slice(0, 30)) {
    parts.push(stripTags(h));
  }

  // Body paragraphs: this is where niche-defining words most often live
  // (e.g. "crow" repeated through article copy, not necessarily in the
  // title). Cap it so one giant page doesn't blow past a reasonable
  // fetch/parse budget.
  const paragraphs = html.match(/<p[^>]*>([\s\S]*?)<\/p>/gi) ?? [];
  let bodyChars = 0;
  const BODY_CHAR_BUDGET = 6000;
  for (const p of paragraphs) {
    if (bodyChars >= BODY_CHAR_BUDGET) break;
    const clean = stripTags(p);
    if (!clean) continue;
    parts.push(clean);
    bodyChars += clean.length;
  }

  return parts.join(" ").trim();
}

function stripTags(fragment: string): string {
  return fragment.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}
