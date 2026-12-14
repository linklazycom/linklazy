import test from "node:test";
import assert from "node:assert/strict";
import { authRedirectTarget, safeInternalPath } from "@/lib/auth/redirect";

const params = (q: string) => new URLSearchParams(q);

test("both ?next= and ?redirect= are honoured", () => {
  assert.equal(authRedirectTarget(params("next=/browse")), "/browse");
  // The proxy gate sends /login?redirect=/dashboard — the live bug.
  assert.equal(authRedirectTarget(params("redirect=/dashboard")), "/dashboard");
  assert.equal(authRedirectTarget(params("redirect=/dashboard/wallet")), "/dashboard/wallet");
  assert.equal(authRedirectTarget(params("next=/browse&redirect=/dashboard")), "/browse");
  assert.equal(authRedirectTarget(params("")), "/dashboard");
});

test("an invalid next does not shadow a valid redirect", () => {
  assert.equal(authRedirectTarget(params("next=https://evil.example&redirect=/browse")), "/browse");
});

test("external and smuggled targets are rejected", () => {
  for (const bad of [
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/dashboard\\@evil.example",
    "dashboard",
    "",
    "/dash\u0000board",
  ]) {
    assert.equal(safeInternalPath(bad), null, JSON.stringify(bad));
  }
  assert.equal(authRedirectTarget(params("redirect=//evil.example")), "/dashboard");
  assert.equal(safeInternalPath("/dashboard?welcome=1"), "/dashboard?welcome=1");
});
