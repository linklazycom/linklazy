import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkDnsTxt, checkHtmlFile, checkMetaTag } from "../lib/verification.ts";
import { SafeFetchError, type SafeFetchOptions, type SafeFetchResponse } from "../lib/safe-fetch.ts";
import { authErrorMessage } from "../lib/auth/error-message.ts";

const TOKEN = "linklazy-verify-0123456789abcdef01234567";
const BLOCKED = "That site URL cannot be checked. Please use a public http(s) address.";

function fakeFetch(text: string, ok = true) {
  const calls: { url: string; options?: SafeFetchOptions }[] = [];
  const impl = async (url: string, options?: SafeFetchOptions): Promise<SafeFetchResponse> => {
    calls.push({ url, options });
    return { status: ok ? 200 : 404, ok, url, headers: {}, text, truncated: false };
  };
  return { impl, calls };
}

test("verification refuses private/internal URLs with fixed copy, before any fetch", async () => {
  for (const url of ["http://127.0.0.1/", "http://169.254.169.254/", "http://localhost/", "file:///etc/passwd"]) {
    assert.deepEqual(await checkMetaTag(url, TOKEN), { ok: false, message: BLOCKED }, url);
    assert.deepEqual(await checkDnsTxt(url, TOKEN), { ok: false, message: BLOCKED }, url);
  }
  assert.deepEqual(await checkHtmlFile("http://127.0.0.1/", TOKEN), { ok: false, message: BLOCKED });
  assert.deepEqual(await checkMetaTag("not a url", TOKEN), { ok: false, message: BLOCKED });
  assert.deepEqual(await checkHtmlFile("not a url", TOKEN), { ok: false, message: BLOCKED });
});

test("meta tag check matches, caps bytes/redirects/time, and never leaks raw errors", async () => {
  const { impl, calls } = fakeFetch(`<head><meta name="linklazy-site-verification" content="${TOKEN}"></head>`);
  assert.equal((await checkMetaTag("https://example.com/", TOKEN, impl)).ok, true);
  assert.equal(calls[0].options?.maxBytes, 1024 * 1024);
  assert.equal(calls[0].options?.maxRedirects, 5);
  assert.equal(calls[0].options?.timeoutMs, 10_000);

  const down = async (): Promise<SafeFetchResponse> => {
    throw new SafeFetchError("network", "connect ECONNREFUSED 10.0.0.5:443");
  };
  const r = await checkMetaTag("https://example.com/", TOKEN, down);
  assert.equal(r.message, "We could not reach your site. Please check it is online and try again.");
  assert.ok(!r.message.includes("10.0.0.5"));

  const missing = await checkMetaTag("https://example.com/", TOKEN, fakeFetch("nope", false).impl);
  assert.ok(!missing.message.includes("404"), "fixed copy, no upstream status detail");
});

test("verification file: token comparison works under the small cap", async () => {
  const { impl, calls } = fakeFetch(`${TOKEN}\n`);
  assert.deepEqual(await checkHtmlFile("https://example.com/blog", TOKEN, impl), {
    ok: true,
    message: "Verification file found and matched.",
  });
  assert.equal(calls[0].url, `https://example.com/${TOKEN}.txt`);
  assert.equal(calls[0].options?.maxBytes, 1024);
  assert.equal(calls[0].options?.maxRedirects, 3);

  assert.equal((await checkHtmlFile("https://example.com/", TOKEN, fakeFetch("other").impl)).ok, false);
  const notFound = await checkHtmlFile("https://example.com/", TOKEN, fakeFetch("", false).impl);
  assert.equal(notFound.message, "Verification file not found on your site.");
  assert.ok(!notFound.message.includes(TOKEN));

  const huge = async (): Promise<SafeFetchResponse> => {
    throw new SafeFetchError("too_large", "The response was too large.");
  };
  assert.equal(
    (await checkHtmlFile("https://example.com/", TOKEN, huge)).message,
    "File found but content did not match."
  );
});

test("DNS check matches the TXT record and reports failures in fixed copy", async () => {
  let asked = "";
  const ok = await checkDnsTxt("https://www.example.com/", TOKEN, async (h) => {
    asked = h;
    return [[`linklazy-site-verification=${TOKEN}`]];
  });
  assert.equal(ok.ok, true);
  assert.equal(asked, "example.com");

  const r = await checkDnsTxt("https://example.com/", TOKEN, async () => {
    throw new Error("queryTxt ESERVFAIL example.com at 10.0.0.53");
  });
  assert.equal(r.message, "The DNS lookup did not complete. Please wait a little and try again.");
  assert.ok(!r.message.includes("10.0.0.53"));
});

test("auth error mapping: stable copy from code/status only", () => {
  assert.equal(authErrorMessage({ code: "INVALID_EMAIL_OR_PASSWORD", status: 401 }, "login"), "Incorrect email or password.");
  assert.equal(authErrorMessage({ status: 401 }, "login"), "Incorrect email or password.");
  assert.equal(authErrorMessage({ code: "SOMETHING_NEW", status: 500 }, "login"), "Could not log in. Please try again.");
  assert.equal(authErrorMessage({ status: 429 }, "forgot-password"), "Too many attempts. Please wait a little and try again.");
  assert.equal(authErrorMessage({ code: "USER_NOT_FOUND", status: 400 }, "forgot-password"), "Could not send the reset email. Please try again.");
  assert.match(authErrorMessage({ code: "INVALID_TOKEN", status: 400 }, "reset-password"), /expired/);
  assert.match(authErrorMessage({ code: "PASSWORD_TOO_SHORT" }, "reset-password"), /at least 8/);
  assert.equal(authErrorMessage({ code: "INVALID_PASSWORD", status: 400 }, "change-password"), "Current password is incorrect.");
  assert.match(authErrorMessage({ status: 401 }, "change-password"), /session has expired/);
  assert.equal(authErrorMessage(null, "change-password"), "Could not update your password. Please try again.");
});

test("no raw provider/network error text in the fixed surfaces; button keeps visible focus", () => {
  const read = (f: string) => readFileSync(f, "utf8");
  const verification = read("lib/verification.ts");
  assert.ok(!verification.includes("err.message") && !/(?<!safe)fetch\(/.test(verification.replace(/safeFetch|fetchImpl|fetchFailure/g, "")));
  for (const f of ["app/api/admin/api-providers/route.ts", "app/api/admin/api-providers/[id]/route.ts"]) {
    assert.ok(read(f).includes("Base URL must be a public http(s) address."), f);
    assert.ok(!read(f).includes("err instanceof Error ? err.message"), f);
  }
  for (const f of [
    "components/auth/login-form.tsx",
    "components/auth/forgot-password-form.tsx",
    "components/auth/reset-password-form.tsx",
  ]) {
    assert.ok(!read(f).includes("error.message"), f);
  }
  assert.ok(!read("components/ui/button.tsx").includes('"focus-visible:outline-none'));
});

test("bulk-import dry run checks without writing", () => {
  const route = readFileSync("app/api/admin/sites/bulk-import/route.ts", "utf8");
  assert.ok(route.indexOf("db.checkAdminSitePg") < route.indexOf("db.createAdminSitePg"));
  assert.ok(route.includes('status: "would_create"'));
  const db = readFileSync("lib/db/admin-content.ts", "utf8");
  const check = db.slice(db.indexOf("export async function checkAdminSitePg"), db.indexOf("export async function createAdminSitePg"));
  assert.ok(check.includes("assertSiteBounds") && check.includes("assertPaidFloorTx"));
  assert.ok(!check.includes(".insert(") && !check.includes("logTx"), "dry-run check must not write");
});
