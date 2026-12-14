import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { decideGate, TOOLS, TOOL_FLAG_KEYS, toolByFlagKey, toolById, toolForPath } from "@/lib/features/registry";
import { ADMIN_HELP, helpForPath } from "@/lib/help/admin-help";
import { FEATURE_FLAGS } from "@/lib/feature-flags";

test("registry: ids and switch keys are unique, texts are filled", () => {
  assert.equal(new Set(TOOLS.map((t) => t.id)).size, TOOLS.length);
  assert.equal(new Set(TOOL_FLAG_KEYS).size, TOOLS.length);
  for (const t of TOOLS) {
    assert.ok(t.label && t.what && t.why && t.whenOff, t.id);
    assert.ok(t.steps.length >= 2 && t.adminNotes.length >= 1, t.id);
    assert.ok(t.pagePrefixes.length >= 1 && t.apiPrefixes.length >= 1, t.id);
    const pageRoot = t.surface === "public" ? "/" : "/dashboard/";
    assert.ok(t.pagePrefixes.every((p) => p.startsWith(pageRoot)) && t.apiPrefixes.every((p) => p.startsWith("/api/")), t.id);
    if (t.surface === "public") assert.ok(t.pagePrefixes.every((p) => !p.startsWith("/dashboard") && !p.startsWith("/admin")), `${t.id}: public tools live outside the dashboard`);
    assert.ok(toolForPath(t.userHref)?.tool.id === t.id, `${t.id}: userHref belongs to its own tool`);
  }
});

test("registry: the four older switches keep their original keys", () => {
  for (const f of FEATURE_FLAGS) assert.ok(toolByFlagKey(f.key), `${f.key} is in the tool list`);
  assert.equal(toolById("content")?.flagKey, "feature_ai_content");
  assert.equal(toolById("opportunities")?.flagKey, "feature_opportunity_finder");
  assert.equal(toolById("backlinks")?.flagKey, "feature_backlink_monitor");
  assert.equal(toolById("links")?.flagKey, "feature_link_management");
});

test("toolForPath: pages and APIs map to their tool; look-alike and public paths do not", () => {
  assert.deepEqual(toolForPath("/dashboard/opportunities"), { tool: toolById("opportunities")!, surface: "page" });
  assert.equal(toolForPath("/dashboard/opportunities/x")?.tool.id, "opportunities");
  assert.deepEqual(toolForPath("/api/opportunities/search"), { tool: toolById("opportunities")!, surface: "api" });
  assert.equal(toolForPath("/dashboard/links")?.tool.id, "links");
  assert.equal(toolForPath("/api/links/export")?.tool.id, "links");
  // must not match by plain string start
  assert.equal(toolForPath("/dashboard/projects-archive"), null);
  assert.equal(toolForPath("/api/projectsx"), null);
  // marketplace essentials, public pages, public API and cron are never gated
  for (const p of ["/dashboard", "/dashboard/orders", "/dashboard/wallet", "/dashboard/unavailable", "/browse", "/l/abc", "/bio/abc", "/api/v1/links", "/api/cron/check-backlinks", "/api/wallet/topup", "/admin/features"]) {
    assert.equal(toolForPath(p), null, p);
  }
});

test("registry: no two tools claim the same path", () => {
  const seen = new Map<string, string>();
  for (const t of TOOLS) for (const p of [...t.pagePrefixes, ...t.apiPrefixes]) {
    assert.ok(!seen.has(p), `${p} claimed by ${seen.get(p)} and ${t.id}`);
    seen.set(p, t.id);
  }
});

test("decideGate: off blocks users but never admins; unknown stays open", () => {
  const off = { feature_tool_bio: false };
  assert.deepEqual(decideGate("/dashboard/bio", "buyer", off), { action: "redirect", to: "/dashboard/unavailable?tool=bio" });
  assert.deepEqual(decideGate("/api/bio/pages", "seller", off), { action: "block" });
  assert.deepEqual(decideGate("/dashboard/bio", "admin", off), { action: "allow" });
  assert.deepEqual(decideGate("/api/bio/pages", "admin", off), { action: "allow" });
  assert.deepEqual(decideGate("/dashboard/bio", "buyer", {}), { action: "allow" }, "missing switch = on");
  assert.deepEqual(decideGate("/dashboard/bio", "buyer", { feature_tool_bio: true }), { action: "allow" });
  assert.deepEqual(decideGate("/dashboard/orders", "buyer", { feature_tool_bio: false }), { action: "allow" });
  assert.deepEqual(decideGate("/dashboard/bio", undefined, off), { action: "redirect", to: "/dashboard/unavailable?tool=bio" });
});

test("admin help: the most specific entry wins; [id] keys and the Overview behave", () => {
  assert.equal(helpForPath("/admin/outreach/tickets/abc")?.key, "/admin/outreach/tickets");
  assert.equal(helpForPath("/admin/outreach")?.key, "/admin/outreach");
  assert.equal(helpForPath("/admin/links/blocklist")?.key, "/admin/links/blocklist");
  assert.equal(helpForPath("/admin/links")?.key, "/admin/links");
  assert.equal(helpForPath("/admin/disputes/7d1c0f12-1111-4111-8111-111111111111")?.key, "/admin/disputes/[id]");
  assert.equal(helpForPath("/admin/disputes")?.key, "/admin/disputes");
  assert.equal(helpForPath("/admin/withdrawals/abc")?.key, "/admin/withdrawals/[id]");
  assert.equal(helpForPath("/admin/sites/new")?.key, "/admin/sites/new");
  assert.equal(helpForPath("/admin/sites/some-id")?.key, "/admin/sites", "a site detail page falls back to the Sites text");
  assert.equal(helpForPath("/admin/users/new")?.key, "/admin/users/new");
  assert.equal(helpForPath("/admin")?.key, "/admin", "Overview has its own text");
  assert.equal(helpForPath("/admin/featuresx"), null, "look-alike path");
  assert.equal(helpForPath("/admin/something-new"), null, "an unknown page is NOT given the Overview text");
  assert.equal(helpForPath("/dashboard/opportunities"), null);
});

test("admin help: every entry is filled and points at a real admin page", () => {
  for (const [key, e] of Object.entries(ADMIN_HELP)) {
    assert.ok(e.title && e.what && e.why && e.how.length >= 1, key);
    assert.ok(existsSync(`app${key === "/admin" ? "/admin" : key}/page.tsx`), `${key} has no page`);
  }
});

test("admin help: every admin page in the sidebar has a help text", () => {
  const layout = readFileSync("app/admin/layout.tsx", "utf8");
  const hrefs = [...layout.matchAll(/href: "(\/admin[^"]*)"/g)].map((m) => m[1]);
  assert.ok(hrefs.length > 30, "found the sidebar links");
  const missing = hrefs.filter((h) => !helpForPath(h));
  assert.deepEqual(missing, [], `no help text for: ${missing.join(", ")}`);
});

test("admin SEO pages exist and are linked from the tool list and the sidebar", () => {
  const layout = readFileSync("app/admin/layout.tsx", "utf8");
  for (const id of ["opportunities", "projects", "backlinks", "content"]) {
    const href = toolById(id)?.adminHref;
    assert.ok(href, `${id} has an admin page link`);
    assert.ok(existsSync(`app${href}/page.tsx`), `${href} exists`);
    assert.ok(layout.includes(`href: "${href}"`), `${href} is in the sidebar`);
  }
});

test("getToolFlags: reads the switches from PG settings, caches them, and fails open", async () => {
  const { getToolFlags, clearToolFlagCache } = await import("@/lib/features/gate");
  let calls = 0;
  let mode: "ok" | "throw" = "ok";
  const reader = async (keys: string[]) => {
    calls++;
    assert.ok(keys.includes("feature_tool_projects") && keys.every((k) => k.startsWith("feature_")), "asks only for tool keys");
    if (mode === "throw") throw new Error("database down");
    return [{ key: "feature_tool_bio", value: "off" }, { key: "feature_ai_content", value: "on" }, { key: "something_else", value: "off" }];
  };
  try {
    clearToolFlagCache();
    const flags = await getToolFlags(reader);
    assert.equal(flags.feature_tool_bio, false);
    assert.equal(flags.feature_ai_content, true);
    assert.equal(flags.feature_tool_domains, true, "a tool without a saved row is on");
    assert.equal(flags.something_else, undefined);
    await getToolFlags(reader);
    assert.equal(calls, 1, "second call is served from memory");
    clearToolFlagCache();
    mode = "throw";
    assert.deepEqual(await getToolFlags(reader), {}, "failure with nothing cached: nothing is blocked");
    clearToolFlagCache();
    assert.deepEqual(await getToolFlags(reader), {});
  } finally {
    clearToolFlagCache();
  }
});
test("admin-seo helpers", async () => {
  const { isOlderThan, pctOf, personLabel, shortDate, uniqueIds, daysAgoIso } = await import("@/lib/admin-seo");
  const now = Date.parse("2026-10-22T00:00:00Z");
  assert.equal(isOlderThan("2026-10-19T00:00:00Z", 2, now), true);
  assert.equal(isOlderThan("2026-10-21T00:00:00Z", 2, now), false);
  assert.equal(isOlderThan(null, 2, now), false);
  assert.equal(pctOf(1, 4), "25%");
  assert.equal(pctOf(1, 0), "—");
  assert.equal(shortDate("2026-10-22T08:15:30.123Z"), "2026-10-22 08:15");
  assert.equal(daysAgoIso(1, now), "2026-10-21T00:00:00.000Z");
  assert.deepEqual(uniqueIds(["a", null, "a", undefined, "b"]), ["a", "b"]);
  const people = new Map([["u1", { id: "u1", full_name: "Rina", email: "r@x.org" }], ["u2", { id: "u2", full_name: null, email: "m@x.org" }]]);
  assert.equal(personLabel("u1", people), "Rina (r@x.org)");
  assert.equal(personLabel("u2", people), "m@x.org");
  assert.equal(personLabel("12345678-aaaa", people), "12345678");
  assert.equal(personLabel(null, people), "—");
});

test("Batch H: registry and admin help match AdminBolt/PG, disabled domains and closed sign-up", () => {
  const registry = JSON.stringify(TOOLS);
  const help = JSON.stringify(ADMIN_HELP);
  assert.ok(!/vercel|supabase/i.test(registry + help), "no old-hosting copy in the registry or admin help");
  const domains = toolById("domains")!;
  assert.match(domains.publicSummary, /not available right now/);
  assert.ok(JSON.stringify(domains).includes("503"), "provisioning answers 503, saved domains are kept");
  assert.ok(help.includes("503") && help.includes("PostgreSQL") && help.includes("outreach-push"));
  assert.ok(JSON.stringify(toolById("referrals")).includes("closed beta"), "a referral link cannot create an account while sign-up is closed");
  assert.ok(!/approved ও verified/.test(help), "admin-added listings create no ownership-verification record");
  assert.ok(!/SQL 071/.test(registry + help), "no pre-PG migration step is still demanded");
});
