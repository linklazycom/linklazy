import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (f: string) => readFileSync(f, "utf8");

test("sitemap: dynamic route, 30-minute data cache, errors still throw", () => {
  const s = read("app/sitemap.ts");
  assert.match(s, /force-dynamic/);
  assert.match(s, /unstable_cache/);
  assert.match(s, /revalidate: 1800/);
  assert.doesNotMatch(s, /catch/, "a DB error must throw, never serve an empty sitemap");
});

test("dashboard browse shares public filters, DR rule and ranking", () => {
  const d = read("lib/db/queries/dashboard.ts");
  assert.match(d, /browseSortOrder\(filters\.sort\)/);
  assert.match(d, /effectiveDr\(\)/);
  const page = read("app/(dashboard)/dashboard/browse/page.tsx");
  for (const f of ["dr_min", "dr_max", "parseBrowseSort", "parseClampedParam"]) assert.ok(page.includes(f), f);
  assert.match(read("lib/db/cron.ts"), /drVerified \?\? site\.dr/, "saved DR filters are honoured by alerts");
});

test("manifest is honest basics; email failures are logged centrally", () => {
  const m = read("app/manifest.ts");
  assert.match(m, /short_name: "LinkLazy"/);
  assert.doesNotMatch(m, /serviceWorker|offline.*available/i);
  assert.match(read("lib/email.ts"), /console\.error\(`sendEmail failed/);
});
