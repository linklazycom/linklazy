import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { validateTestimonial } from "@/lib/growth/testimonials";

const read = (f: string) => readFileSync(f, "utf8");

test("validateTestimonial: needs a name and a real-length quote; never publishes without permission", () => {
  const base = { author_name: "Rina Akter", quote: "It saved me hours of searching for sites.", consent_confirmed: true, is_published: true };
  const ok = validateTestimonial(base);
  assert.ok(ok.ok && ok.value.is_published && ok.value.author_role === null && ok.value.sort_order === 0);
  const noConsent = validateTestimonial({ ...base, consent_confirmed: false });
  assert.ok(!noConsent.ok && noConsent.field === "consent_confirmed");
  const draft = validateTestimonial({ ...base, consent_confirmed: false, is_published: false });
  assert.ok(draft.ok && !draft.value.is_published);
  assert.ok(!validateTestimonial({ ...base, author_name: "   " }).ok);
  assert.ok(!validateTestimonial({ ...base, quote: "too short" }).ok);
  const long = validateTestimonial({ ...base, quote: "x".repeat(601) });
  assert.ok(!long.ok && long.field === "quote");
  const messy = validateTestimonial({ ...base, author_name: "  A\u0000   B  ", author_role: "  CEO ", sort_order: "7", consent_confirmed: "yes" as unknown as boolean });
  assert.ok(!messy.ok, "consent must be the real boolean true, not the text 'yes'");
  const trimmed = validateTestimonial({ ...base, author_name: "  A\u0000   B  ", author_role: "  CEO ", sort_order: 7 });
  assert.ok(trimmed.ok && trimmed.value.author_name === "A B" && trimmed.value.author_role === "CEO" && trimmed.value.sort_order === 7);
});

test("testimonials: every PG write and the public read refuse publishing without permission", () => {
  // Batch H: this used to read an archived pre-PostgreSQL SQL file, which
  // proves nothing about the running app (the Drizzle schema declares no
  // such check constraint). Assert the guards that really run instead:
  // the validator (above), the create route, the merged-row patch, and
  // the public query requiring both flags.
  const route = read("app/api/admin/testimonials/route.ts");
  assert.ok(route.indexOf("validateTestimonial(") < route.indexOf("createTestimonialPg("), "create validates before it writes");
  const db = read("lib/db/admin-content.ts");
  const patch = db.slice(db.indexOf("export async function patchTestimonialPg"));
  assert.ok(patch.includes("validateTestimonial({ ...existing, ...body })"), "a partial edit is validated as a whole, so publishing re-checks consent");
  assert.ok(patch.indexOf("if (!v.ok) return v;") < patch.indexOf(".update(testimonials)"), "a refused edit writes nothing");
  const q = read("lib/db/queries/g-core.ts");
  assert.ok(q.includes("eq(testimonials.isPublished, true)") && q.includes("eq(testimonials.consentConfirmed, true)"), "visitors only ever read published-with-permission rows");
});

test("the About page shows testimonials only through the component that hides itself when empty", () => {
  assert.ok(read("app/(marketing)/about/page.tsx").includes("<Testimonials />"));
  const c = read("components/marketing/testimonials.tsx");
  assert.ok(c.includes("if (rows.length === 0) return null;"));
  assert.ok(c.includes("dbPublishedTestimonials"));
  const q = read("lib/db/queries/g-core.ts");
  assert.ok(q.includes("eq(testimonials.isPublished, true)"));
  assert.ok(q.includes("eq(testimonials.consentConfirmed, true)"));
});

test("public tool routes: switch and limits come first, the cache before the paid ceiling", () => {
  for (const f of ["app/api/tools/dr/route.ts", "app/api/tools/price-check/route.ts", "app/api/recommendations/route.ts"]) {
    const s = read(f);
    assert.ok(s.includes("gateToolRequest("), `${f} uses the gate`);
    assert.ok(/PUBLIC_(TOOLS|RECOMMEND)_FLAG/.test(s), `${f} names its switch`);
  }
  const dr = read("app/api/tools/dr/route.ts");
  assert.ok(dr.indexOf("readToolCache(") < dr.indexOf("checkGlobalCeiling("), "a saved answer must not use the Ahrefs ceiling");
  assert.ok(dr.indexOf("checkGlobalCeiling(") < dr.indexOf("fetchDomainRating("), "the ceiling is checked before calling Ahrefs");
  assert.ok(!/error: result\.error/.test(dr), "provider error text is never shown to visitors");
  const rec = read("app/api/recommendations/route.ts");
  assert.ok(rec.indexOf("gateToolRequest(") < rec.indexOf("scanBuyerSite("), "no outbound fetch before the visitor passed the gate");
});

test("public data stays public: price check and recommendations never leak owners or domains", () => {
  // Price check moved to PG (Batch E4c): the route delegates to one
  // purpose-built query that selects the price column alone.
  const price = read("app/api/tools/price-check/route.ts");
  assert.ok(price.includes("dbToolPriceAmounts"), "price check uses the PG price query");
  assert.ok(!/owner_id|ownerId|\.domain|sites_public/.test(price), "price check route touches no owner/domain");
  const tools = read("lib/db/articles-tools.ts");
  const priceFn = tools.slice(tools.indexOf("export async function dbToolPriceAmounts"));
  assert.ok(priceFn.includes('eq(sites.status, "approved")'), "approved listings only");
  assert.ok(!/ownerId|owner_id|sites\.domain|sites\.url/.test(priceFn), "the PG query never selects owner, domain or url");
  // Recommendations moved to PG (Batch B): the route delegates to one
  // purpose-built query, and that query selects no owner or domain at all.
  const rec = read("app/api/recommendations/route.ts");
  assert.ok(rec.includes("dbRecommendationSites"), "recommendations uses the PG public query");
  assert.ok(!/owner_id|ownerId|\.domain/.test(rec), "recommendations route touches no owner/domain");
  const pub = read("lib/db/queries/public.ts");
  const fn = pub.slice(pub.indexOf("export async function dbRecommendationSites"), pub.indexOf("export async function dbCaseStudies"));
  assert.ok(fn.includes('eq(sites.status, "approved")'), "approved listings only");
  assert.ok(!/ownerId|owner_id|sites\.domain|sites\.url/.test(fn), "the PG query never selects owner, domain or url");
});

test("every public tool page has a canonical address and checks its switch; new pages are in the sitemap", () => {
  const pages = ["tools", "tools/dr-checker", "tools/price-check", "tools/utm-builder", "tools/qr-code", "recommendations", "getting-started"];
  const sitemap = read("lib/seo/index.ts");
  for (const p of pages) {
    const f = `app/(marketing)/${p}/page.tsx`;
    assert.ok(existsSync(f), f);
    const s = read(f);
    assert.ok(s.includes(`canonical: "/${p}"`), `${f} canonical`);
    assert.ok(sitemap.includes(`path: "/${p}"`), `${p} in sitemap`);
    if (p !== "getting-started") assert.ok(s.includes("ToolShell") || s.includes("isFeatureEnabled"), `${f} checks its switch`);
  }
});

test("getting-started text does not invent numbers or guarantees", () => {
  const s = read("app/(marketing)/getting-started/page.tsx");
  assert.ok(!/\b\d{2,}\s?(%|\+|k\b)/.test(s), "no made-up statistics");
  assert.ok(!/\b(guarantee|guaranteed|best|#1)\b/i.test(s));
});

test("the tool pages promise nothing they cannot keep", () => {
  for (const f of ["components/tools/dr-checker.tsx", "components/tools/price-check.tsx", "components/tools/recommendations-form.tsx", "components/tools/qr-generator.tsx", "components/tools/utm-builder.tsx"]) {
    const s = read(f);
    assert.ok(!/\b(guarantee|guaranteed)\b/i.test(s.replace(/not a guarantee/gi, "").replace(/not a promise/gi, "")), `${f}`);
  }
  assert.ok(read("components/tools/price-check.tsx").includes("not from the wider market"), "the price check states its data source");
});

test("Batch H: robots keeps auth and private paths out, public pages in", async () => {
  const { default: robots } = await import("../app/robots.ts");
  const rules = robots().rules as { allow?: string; disallow?: string[] }[];
  const disallow = rules.flatMap((r) => r.disallow ?? []);
  for (const p of ["/login", "/register", "/forgot-password", "/reset-password", "/auth/", "/dashboard", "/admin", "/api/"]) {
    assert.ok(disallow.includes(p), `${p} is disallowed`);
  }
  for (const p of ["/", "/browse", "/niches", "/blog", "/tools", "/help", "/about"]) {
    assert.ok(!disallow.includes(p) && !disallow.includes(`${p}/`), `${p} stays crawlable`);
  }
});

test("Batch H: llms.txt says sign-up is closed and invents no address, pricing page or PPV traffic", () => {
  const s = read("public/llms.txt");
  assert.match(s, /signups? (are|is) [^.]*closed/i, "closed beta is stated, not implied open");
  assert.ok(!s.includes("/register"), "no registration link while sign-up is closed");
  assert.ok(!/1 apt|10463/i.test(s), "no placeholder street or postal code");
  assert.ok(s.includes("1209 Mountain RD PL NE STE R, Albuquerque, NM 87110, USA"));
  assert.ok(!s.includes("linklazy.com/pricing"), "/pricing is intentionally absent");
  assert.match(s, /seller-set[^.]*unlock/i, "PPV is the seller-set unlock charge");
  assert.match(s, /not a charge for traffic/i);
  assert.ok(!/vercel|supabase/i.test(s));
});

test("Batch H: historical docs carry a current-state banner; current docs name the open gaps", () => {
  for (const f of ["LINKLAZY_PLAN.md", "README_UPGRADE_NOTES.md"]) {
    const head = read(f).slice(0, 2500);
    assert.ok(head.includes("AdminBolt") && head.includes("PostgreSQL"), `${f}: banner names the current stack`);
    assert.ok(/ঐতিহাসিক/.test(head), `${f}: the old text is labelled historical, not rewritten`);
  }
  const plan = read("LINKLAZY_PLAN.md").slice(0, 2500);
  assert.ok(plan.includes("503") && plan.includes("outreach-push") && plan.includes("Bronx, NY, USA"));
  const legal = read("docs/LEGAL_REVIEW_CHECKLIST.md");
  assert.ok(legal.includes("Bronx, NY, USA") && /consent/i.test(legal) && /self-service/.test(legal), "address, consent and deletion gaps are written down");
  const outreach = read("docs/SELLER_OUTREACH_TEMPLATES.md");
  assert.ok(!/are in demand|trusted way|takes about 5 minutes/i.test(outreach), "no invented demand, trust or timing claims");
  assert.ok(outreach.includes("closed beta") && outreach.includes("{{unsubscribe_line}}"));
});
