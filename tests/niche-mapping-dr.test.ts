import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isExactNicheMapping,
  listingCategoriesForNiche,
  mayAutoOrderForNiche,
  NICHE_LISTING_CATEGORIES,
  NICHES,
} from "../lib/niches.ts";
import { keywordMatches } from "../lib/site-scanner.ts";
import { clampFilterNumber, parseBrowseSort, parseClampedParam } from "../lib/browse-filters.ts";

const read = (f: string) => readFileSync(f, "utf8");

// The category labels approved listings actually carried when this was fixed.
const LIVE_LABELS = [
  "News & Media", "General", "Technology & Software", "Entertainment",
  "Business & Finance", "Travel & Tourism", "Health & Wellness", "Education",
  "Fashion & Lifestyle", "Home & Real Estate", "Food & Drink",
  "Sports & Fitness", "Social Media", "Gaming", "Legal", "Adult",
  "Parenting & Family", "Automotive", "Religion & Spirituality",
  "Pets & Animals", "Shopping & Deals",
];

test("every detector niche has an explicit mapping to real listing labels", () => {
  assert.deepEqual(Object.keys(NICHE_LISTING_CATEGORIES).sort(), [...NICHES].sort());
  for (const niche of NICHES) {
    for (const category of listingCategoriesForNiche(niche)) {
      assert.ok(LIVE_LABELS.includes(category), `${niche} -> ${category} is not a live label`);
    }
  }
  // The reported zero: Business & Marketing inventory sits under these two.
  assert.deepEqual(listingCategoriesForNiche("Business & Marketing"), ["Business & Finance", "Social Media"]);
  assert.deepEqual(listingCategoriesForNiche("Home & Garden"), ["Home & Real Estate"]);
  assert.deepEqual(listingCategoriesForNiche("Finance & Investing"), ["Business & Finance"]);
  assert.deepEqual(listingCategoriesForNiche("Fashion & Beauty"), ["Fashion & Lifestyle"]);
  assert.deepEqual(listingCategoriesForNiche("Food & Recipes"), ["Food & Drink"]);
  assert.deepEqual(listingCategoriesForNiche("Education & E-learning"), ["Education"]);
  assert.deepEqual(listingCategoriesForNiche("Real Estate"), ["Home & Real Estate"]);
  assert.deepEqual(listingCategoriesForNiche("Fitness & Sports"), ["Sports & Fitness"]);
  assert.deepEqual(listingCategoriesForNiche("Legal Services"), ["Legal"]);
  assert.deepEqual(listingCategoriesForNiche("Gaming & Entertainment"), ["Gaming", "Entertainment"]);
  assert.deepEqual(listingCategoriesForNiche("Home Improvement / DIY"), ["Home & Real Estate"]);
  assert.deepEqual(listingCategoriesForNiche("General Lifestyle"), ["General", "Fashion & Lifestyle"]);
  for (const same of ["Health & Wellness", "Technology & Software", "Travel & Tourism", "Automotive", "Parenting & Family", "Pets & Animals"]) {
    assert.deepEqual(listingCategoriesForNiche(same), [same], same);
    assert.ok(isExactNicheMapping(same), same);
  }
});

test("unmapped niches are honestly empty, never silently General", () => {
  assert.deepEqual(listingCategoriesForNiche("Career & Jobs"), []);
  assert.deepEqual(listingCategoriesForNiche("Sustainability & Green Living"), []);
  assert.deepEqual(listingCategoriesForNiche("Invented Niche"), []);
  assert.deepEqual(listingCategoriesForNiche("General"), []); // a label, not a detector niche
});

test("auto-order guard: broadened auto-detection never spends wallet money", () => {
  // Checkbox is ticked before candidates are seen, so only an exact
  // detected mapping or the buyer's own manual pick may auto-order.
  assert.equal(mayAutoOrderForNiche("Business & Marketing", "keyword"), false);
  assert.equal(mayAutoOrderForNiche("Business & Marketing", "ai"), false);
  assert.equal(mayAutoOrderForNiche("Home & Garden", "keyword"), false); // renamed category
  assert.equal(mayAutoOrderForNiche("Gaming & Entertainment", "ai"), false);
  assert.equal(mayAutoOrderForNiche("Pets & Animals", "keyword"), true); // exact
  assert.equal(mayAutoOrderForNiche("Pets & Animals", "ai"), true);
  assert.equal(mayAutoOrderForNiche("Business & Marketing", "manual"), true); // buyer confirmed
  assert.equal(mayAutoOrderForNiche("Career & Jobs", "manual"), false); // nothing to buy
  assert.equal(mayAutoOrderForNiche("Career & Jobs", "keyword"), false);

  const route = read("app/api/buyer-scan/route.ts");
  assert.ok(route.includes("!mayAutoOrderForNiche(detectedNiche, detectionMethod)"));
  assert.ok(
    route.indexOf("!mayAutoOrderForNiche") < route.indexOf("autoOrder = await runAutoOrder"),
    "the guard runs before any wallet order"
  );
  assert.ok(route.includes("listingCategories"), "detected vs listing categories are disclosed");
});

test("scanner keywords match whole words, not substrings", () => {
  assert.equal(keywordMatches("online education for students", "cat"), false);
  assert.equal(keywordMatches("a happy home", "app"), false);
  assert.equal(keywordMatches("self care and skincare", "car"), false);
  assert.equal(keywordMatches("who cares", "car"), false);
  assert.equal(keywordMatches("category theory", "cat"), false);
  assert.equal(keywordMatches("my cat sleeps", "cat"), true);
  assert.equal(keywordMatches("cats and dogs", "cat"), true); // plural s
  assert.equal(keywordMatches("best apps of 2026", "app"), true);
  assert.equal(keywordMatches("SEO, branding and b2b sales", "seo"), true);
  assert.equal(keywordMatches("SEO, branding and b2b sales", "b2b"), true);
  assert.equal(keywordMatches("ab2b", "b2b"), false);
  assert.equal(keywordMatches("digital   marketing agency", "digital marketing"), true);
  assert.equal(keywordMatches("digitalmarketing", "digital marketing"), false);
  assert.equal(keywordMatches("e-learning platform", "e-learning"), true);
  assert.equal(keywordMatches("anything", ""), false);
  assert.ok(!read("lib/site-scanner.ts").includes("lowerText.includes(kw)"));
});

test("browse filter params are validated and clamped", () => {
  assert.equal(parseClampedParam("40", 0, 100), 40);
  assert.equal(parseClampedParam("9999", 0, 100), 100);
  assert.equal(parseClampedParam("-5", 0, 100), 0);
  assert.equal(parseClampedParam("abc", 0, 100), undefined);
  assert.equal(parseClampedParam("", 0, 100), undefined);
  assert.equal(parseClampedParam(undefined, 0, 100), undefined);
  assert.equal(parseClampedParam("40.9", 0, 100), 40);
  assert.equal(clampFilterNumber(NaN, 0, 100), undefined);
  assert.equal(clampFilterNumber(Infinity, 0, 100), undefined);
  assert.equal(parseBrowseSort("dr"), "dr");
  assert.equal(parseBrowseSort("price_asc"), "price_asc");
  assert.equal(parseBrowseSort("drop table"), undefined);
  assert.equal(parseBrowseSort(undefined), undefined);
});

test("mapped inArray + verified-first DR in recommendations, scan, price check, browse", () => {
  const pub = read("lib/db/queries/public.ts");
  const rec = pub.slice(pub.indexOf("dbRecommendationSites"), pub.indexOf("dbCaseStudies"));
  assert.ok(rec.includes("inArray(sites.niche, listingCategories)"));
  assert.ok(rec.includes("coalesce(${sites.drVerified}, ${sites.dr}) desc nulls last"));
  assert.ok(rec.includes("if (!listingCategories.length)"), "honest zero, no substitute");

  const scan = read("lib/buyer-scan-db.ts");
  assert.ok(scan.includes("inArray(sites.niche, listingCategories)"));
  assert.ok(scan.includes("coalesce(${sites.drVerified}, ${sites.dr}) desc nulls last"));

  const tools = read("lib/db/articles-tools.ts");
  const price = tools.slice(tools.indexOf("dbToolPriceAmounts"));
  assert.ok(price.includes("coalesce(${sites.drVerified}, ${sites.dr})"));
  assert.ok(price.includes("inArray(sites.niche, listingCategories)"));
  assert.ok(price.includes("if (!listingCategories.length) return [];"));

  const browse = read("lib/db/queries/browse.ts");
  assert.ok(browse.includes("gte(effectiveDr(), drMin)") && browse.includes("lte(effectiveDr(), drMax)"));
  assert.ok(browse.includes("coalesce(${sites.drVerified}, ${sites.dr})"));
  // Default ranking unchanged: featured first, then DA.
  assert.ok(/default:\s*\n\s*\/\/ Current browse order[^\n]*\n\s*return \[desc\(sites\.isFeatured\), sql`\$\{sites\.da\} desc nulls last`\]/.test(browse));
});

test("Top badge needs verified DR; browse wires DR/sort and labels unverified metrics", () => {
  const badges = read("components/sites/site-highlight-badges.tsx");
  assert.ok(!badges.includes("TOP_DA_THRESHOLD"), "unverified DA alone mints no badge");
  assert.ok(badges.includes("drVerified >= TOP_DR_THRESHOLD"));

  const page = read("app/(marketing)/browse/page.tsx");
  for (const field of ['name="dr_min"', 'name="dr_max"', 'name="sort"']) assert.ok(page.includes(field), field);
  assert.ok(page.includes("not independently verified"));
  assert.ok(page.includes("parseBrowseSort(filters.sort)"));
});

test("recommendations disclose categories and never promise an account while closed", () => {
  const form = read("components/tools/recommendations-form.tsx");
  assert.ok(form.includes("listingCategories"));
  assert.ok(form.includes("signupOpen ?"));
  assert.ok(form.includes("New signups are temporarily closed"));
  assert.ok(form.includes("nothing was substituted"));
  const page = read("app/(marketing)/recommendations/page.tsx");
  assert.ok(page.includes('getFlags(["signup_open"])'));
  assert.ok(page.includes("signupOpen={signupOpen}"));
});
