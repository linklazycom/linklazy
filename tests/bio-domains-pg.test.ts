import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { CUSTOM_DOMAINS_PROVISIONING_AVAILABLE, CUSTOM_DOMAINS_UNAVAILABLE_MESSAGE } from "@/lib/domains/availability";
import { enqueueDueDomainRechecks, handleDomainRecheckTask } from "@/lib/domains/recheck";
import type { TaskRow } from "@/lib/tasks";

const read = (f: string) => readFileSync(f, "utf8");

// Batch E1: bio + custom domains on AdminBolt PG, provisioning off.

test("custom-domain provisioning is off and says so plainly", async () => {
  assert.equal(CUSTOM_DOMAINS_PROVISIONING_AVAILABLE, false);
  assert.ok(/not available right now/.test(CUSTOM_DOMAINS_UNAVAILABLE_MESSAGE));
  assert.ok(/kept as it is/.test(CUSTOM_DOMAINS_UNAVAILABLE_MESSAGE), "existing rows are preserved");
  assert.deepEqual(await enqueueDueDomainRechecks(100), { due: 0, enqueued: 0, skipped: "provisioning_unavailable" });
  assert.deepEqual(await handleDomainRecheckTask({} as TaskRow), { skipped: "provisioning_unavailable" });
});

test("add / verify / mark_active answer 503 and write nothing; the hosting client is gone", () => {
  const service = read("lib/domains/service.ts");
  assert.ok(service.includes('fail(503, CUSTOM_DOMAINS_UNAVAILABLE_MESSAGE)'));
  assert.ok(/export async function addDomain\([^)]*\)[^{]*\{\s*return unavailable\(\);/.test(service));
  assert.ok(/export async function verifyDomainNow\([^)]*\)[^{]*\{\s*return unavailable\(\);/.test(service));
  assert.ok(service.includes('if (action === "mark_active") return unavailable();'));
  assert.equal(existsSync("lib/domains/vercel.ts"), false);
  for (const f of ["lib/domains/service.ts", "lib/domains/dns.ts", "lib/domains/resolve.ts", "lib/domains/recheck.ts", "app/api/domains/[id]/verify/route.ts"]) {
    assert.ok(!/vercel|supabase/i.test(read(f)), f);
  }
  assert.ok(!service.includes("verifyToken"), "the verification token is never selected");
  assert.ok(existsSync("docs/custom-domains-adminbolt.md"), "the design note exists");
});

test("host resolution is read-only PG for already-active rows only", () => {
  const resolve = read("lib/domains/resolve.ts");
  assert.ok(resolve.includes('eq(customDomains.status, "active")'));
  assert.ok(!/\.(insert|update|delete)\(/.test(resolve), "resolution never writes");
  assert.ok(read("app/d/[host]/[[...slug]]/route.ts").includes('request.headers.get("host")'), "the real Host header must still match");
});

test("bio counters are the old RPCs' single atomic UPDATEs", () => {
  const service = read("lib/bio/service.ts");
  assert.ok(service.includes("viewCount: sql`${bioPages.viewCount} + 1`"));
  assert.ok(service.includes("clickCount: sql`${bioLinks.clickCount} + 1`"));
  assert.ok(!/supabase|\.rpc\(/i.test(service));
});

test("bio and domain entry points carry their ownership / admin rules explicitly", () => {
  const bio = read("lib/bio/service.ts");
  const domains = read("lib/domains/service.ts");
  assert.ok(bio.includes("eq(bioPages.userId, userId)") && domains.includes("eq(customDomains.userId, userId)"));
  for (const s of [bio, domains]) {
    assert.ok(s.includes("async function isPgAdmin"), "admin role re-checked in PG profiles");
    assert.ok(s.includes('row?.role === "admin" && !row.isBanned && !row.isSuspended'));
    assert.ok(!s.includes("error.message"), "raw DB errors never reach a caller");
  }
  assert.ok(bio.includes("!page.is_published || page.disabled_reason"), "public bio: published, not disabled only");
});
