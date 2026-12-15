import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CANDIDATE_SCAN_TIMEOUT_MS, SCAN_TIMEOUT_MS } from "../lib/site-scanner.ts";

const read = (f: string) => readFileSync(f, "utf8");

test("the page a visitor asked to scan gets a slow-hosting budget", () => {
  assert.equal(SCAN_TIMEOUT_MS, 20_000);
  assert.equal(CANDIDATE_SCAN_TIMEOUT_MS, 8_000);
  const scanner = read("lib/site-scanner.ts");
  assert.ok(scanner.includes("timeoutMs: number = SCAN_TIMEOUT_MS"));
  // The 15-candidate rerank stays best-effort and short.
  assert.ok(read("app/api/buyer-scan/route.ts").includes("scanBuyerSite(domainUrl, CANDIDATE_SCAN_TIMEOUT_MS)"));
});

test("scan failures never answer 502, which Cloudflare replaces", () => {
  for (const f of ["app/api/recommendations/route.ts", "app/api/buyer-scan/route.ts", "app/api/sites/suggest-niche/route.ts"]) {
    assert.ok(!read(f).includes("status: 502"), f);
    assert.ok(read(f).includes("status: 422"), f);
  }
});
