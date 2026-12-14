import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isCustomHost, customHostRewritePath, normalizeHostHeader } from "@/lib/domains/host";

const own = ["linklazy.com", "www.linklazy.com"];

test("our own hosts and local hosts are never custom", () => {
  for (const h of ["linklazy.com", "www.linklazy.com", "LinkLazy.com:443", "localhost:3000", "foo.localhost", "127.0.0.1", "[::1]:3000", "", null, undefined]) {
    assert.equal(isCustomHost(h, own), false, String(h));
  }
});

test("any other dotted hostname is a custom host", () => {
  assert.equal(isCustomHost("go.brand.com", own), true);
  assert.equal(isCustomHost("GO.Brand.com:443", own), true);
  assert.equal(isCustomHost("go.brand.com.", own), true);
  // look-alikes of our own domain are still custom (and simply resolve to "not found" unless registered)
  assert.equal(isCustomHost("linklazy.com.evil.io", own), true);
});

test("normalizeHostHeader strips port, trailing dot and case", () => {
  assert.equal(normalizeHostHeader("Go.Brand.com.:8443"), "go.brand.com");
});

test("every path on a custom host is rewritten under /d/<host>", () => {
  assert.equal(customHostRewritePath("go.brand.com", "/"), "/d/go.brand.com");
  assert.equal(customHostRewritePath("go.brand.com", "/abc"), "/d/go.brand.com/abc");
  assert.equal(customHostRewritePath("go.brand.com", "/dashboard"), "/d/go.brand.com/dashboard");
  assert.equal(customHostRewritePath("go.brand.com", "/api/admin/users"), "/d/go.brand.com/api/admin/users");
  assert.equal(customHostRewritePath("go.brand.com", "/l/abc"), "/d/go.brand.com/l/abc");
  assert.equal(customHostRewritePath("go.brand.com", "/bio/me"), "/d/go.brand.com/bio/me");
});

// Batch F: provisioning stays off (no verified AdminBolt addon-domain/SSL
// route, and no DNS target may be shown without exposing the origin), so
// these pin the safe state rather than a pretend manual flow.
test("host resolution requires active AND a recorded ownership check", () => {
  const resolve = readFileSync("lib/domains/resolve.ts", "utf8");
  assert.ok(resolve.includes('eq(customDomains.status, "active")'));
  assert.ok(resolve.includes("isNotNull(customDomains.verifiedAt)"));
  const route = readFileSync("app/d/[host]/[[...slug]]/route.ts", "utf8");
  assert.ok(route.includes('request.headers.get("host")'), "real Host header must match the path");
  assert.ok(/catch \{[^}]*not_found/.test(route), "malformed host encoding is not_found, not a 500");
});

test("admin re-enable never invents verification or activation", () => {
  const service = readFileSync("lib/domains/service.ts", "utf8");
  assert.ok(service.includes('row.status !== "disabled"'));
  assert.ok(service.includes('row.verified_at ? "verified" : "pending"'));
  assert.ok(service.includes('if (action === "mark_active") return unavailable();'));
});

test("dashboard offers contact-support manual setup and shows no DNS target", () => {
  const page = readFileSync("app/(dashboard)/dashboard/domains/page.tsx", "utf8");
  assert.ok(page.includes("/dashboard/support") && /manual setup/.test(page));
  assert.ok(/do not change your DNS/.test(page));
  for (const f of ["app/(dashboard)/dashboard/domains/page.tsx", "app/admin/domains/page.tsx", "lib/domains/service.ts", "lib/domains/dns.ts"]) {
    const code = readFileSync(f, "utf8");
    assert.ok(!code.toLowerCase().includes(["ver", "cel"].join("")), f);
    assert.ok(!/\b\d{1,3}(\.\d{1,3}){3}\b/.test(code), `${f}: no IP address (origin or otherwise) in domain UI/code`);
  }
});
