import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { authErrorMessage } from "../lib/auth/error-message.ts";

const read = (f: string) => readFileSync(f, "utf8");

test("register errors: fixed copy from code/status, never raw provider text", () => {
  assert.equal(authErrorMessage({ status: 403 }, "register"), "Signups are currently closed.");
  assert.match(authErrorMessage({ code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", status: 422 }, "register"), /may already exist/);
  assert.match(authErrorMessage({ code: "PASSWORD_TOO_SHORT" }, "register"), /at least 8/);
  assert.match(authErrorMessage({ code: "INVALID_EMAIL" }, "register"), /valid email/);
  assert.equal(authErrorMessage({ code: "FAILED_TO_CREATE_USER", status: 500 }, "register"), "Could not create account. Please try again.");
  assert.equal(authErrorMessage(null, "register"), "Could not create account. Please try again.");
  const form = read("components/auth/register-form.tsx");
  assert.ok(form.includes('authErrorMessage(signUpError, "register")'));
  assert.ok(!form.includes("signUpError.message"));
  // Gate unchanged: server-side, fail-closed.
  assert.ok(read("lib/auth/index.ts").includes("isSignupOpen"));
});

test("bulk import UI: dry run first, real import only for the checked file plus a tick", () => {
  const page = read("app/admin/sites/bulk-import/page.tsx");
  assert.ok(page.includes("dry_run: dryRun"));
  assert.ok(page.includes("runImport(true)") && page.includes("runImport(false)"));
  assert.ok(page.includes("dryRunFor !== csvText || !confirmed"), "guard before a real import");
  assert.ok(page.includes("result.dry_run && dryRunFor === csvText && result.would_create > 0"));
  assert.ok(page.includes("disabled={loading || !confirmed}"));
  assert.ok(page.includes("nothing was imported"));
  assert.ok(!page.includes("JSON.stringify({ csv: csvText })"), "no unguarded import call left");
});
