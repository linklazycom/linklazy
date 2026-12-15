// Predefined niche list — single source of truth, used by the site
// submission form (dropdown) and can be reused anywhere else a niche
// picker is needed. Keeping this as one exported array means adding a
// niche later is a one-line change, not a hunt across multiple files.
export const NICHES = [
  "Home & Garden",
  "Health & Wellness",
  "Finance & Investing",
  "Technology & Software",
  "Fashion & Beauty",
  "Food & Recipes",
  "Travel & Tourism",
  "Education & E-learning",
  "Business & Marketing",
  "Real Estate",
  "Automotive",
  "Parenting & Family",
  "Fitness & Sports",
  "Pets & Animals",
  "Legal Services",
  "Career & Jobs",
  "Gaming & Entertainment",
  "Home Improvement / DIY",
  "Sustainability & Green Living",
  "General Lifestyle",
] as const;

export type Niche = (typeof NICHES)[number];

/**
 * Detector niche -> the listing categories actually stored on approved
 * sites (sites.niche).
 *
 * The two vocabularies grew up separately: the scanner/picker above has
 * 20 niches, while live listings carry 21 category labels (News & Media,
 * General, Technology & Software, Entertainment, Business & Finance,
 * Travel & Tourism, Health & Wellness, Education, Fashion & Lifestyle,
 * Home & Real Estate, Food & Drink, Sports & Fitness, Social Media,
 * Gaming, Legal, Adult, Parenting & Family, Automotive, Religion &
 * Spirituality, Pets & Animals, Shopping & Deals) and only six strings
 * overlap. Matching the detected niche against sites.niche by exact
 * string therefore returned nothing for most niches — e.g. "Business &
 * Marketing" found 0 sites while Business & Finance and Social Media
 * listings existed.
 *
 * Every detector niche has an explicit entry here (the Record type makes
 * a missing one a type error). An empty list is deliberate: there is no
 * honest listing category for that niche yet, so callers must show an
 * honest zero result and point at the manual picker / browse instead of
 * silently substituting "General" or another unrelated category.
 * News & Media, Adult, Religion & Spirituality and Shopping & Deals
 * listings are intentionally not reachable from a detected niche; they
 * stay available through the browse category filter.
 */
export const NICHE_LISTING_CATEGORIES: Record<Niche, readonly string[]> = {
  "Home & Garden": ["Home & Real Estate"],
  "Health & Wellness": ["Health & Wellness"],
  "Finance & Investing": ["Business & Finance"],
  "Technology & Software": ["Technology & Software"],
  "Fashion & Beauty": ["Fashion & Lifestyle"],
  "Food & Recipes": ["Food & Drink"],
  "Travel & Tourism": ["Travel & Tourism"],
  "Education & E-learning": ["Education"],
  "Business & Marketing": ["Business & Finance", "Social Media"],
  "Real Estate": ["Home & Real Estate"],
  Automotive: ["Automotive"],
  "Parenting & Family": ["Parenting & Family"],
  "Fitness & Sports": ["Sports & Fitness"],
  "Pets & Animals": ["Pets & Animals"],
  "Legal Services": ["Legal"],
  "Career & Jobs": [],
  "Gaming & Entertainment": ["Gaming", "Entertainment"],
  "Home Improvement / DIY": ["Home & Real Estate"],
  "Sustainability & Green Living": [],
  "General Lifestyle": ["General", "Fashion & Lifestyle"],
};

/**
 * The listing categories to query for a detected/picked niche. Unknown
 * strings map to [] (never to themselves), so a stale or invented niche
 * cannot silently query an unreviewed category.
 */
export function listingCategoriesForNiche(niche: string): string[] {
  const mapped = (NICHE_LISTING_CATEGORIES as Record<string, readonly string[] | undefined>)[niche];
  return mapped ? [...mapped] : [];
}

/** True when the niche maps to exactly the identically named category. */
export function isExactNicheMapping(niche: string): boolean {
  const mapped = listingCategoriesForNiche(niche);
  return mapped.length === 1 && mapped[0] === niche;
}

/**
 * Wallet auto-order guard.
 *
 * The scan form's auto-order checkbox is ticked BEFORE the scan runs, so
 * the buyer never sees or confirms the candidate sites first. That was
 * tolerable only while matching was exact-string; now that a detected
 * niche can broaden to renamed or multiple listing categories, an
 * automatically detected broadened match must not spend wallet money
 * unconfirmed. Auto-order may run only when the buyer picked the niche
 * themselves (manual — they chose what to buy in, caps still apply) or
 * the detected niche maps exactly to the same-named category. Empty
 * mappings never auto-order. Everyone else still gets the candidate
 * list to review and order from manually.
 */
export function mayAutoOrderForNiche(
  niche: string,
  detectionMethod: "keyword" | "ai" | "manual"
): boolean {
  if (!listingCategoriesForNiche(niche).length) return false;
  return detectionMethod === "manual" || isExactNicheMapping(niche);
}
