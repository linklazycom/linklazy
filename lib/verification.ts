import { randomBytes } from "crypto";
import { promises as dns } from "dns";
import { safeFetch, SafeFetchError } from "@/lib/safe-fetch";
import { assertPublicHttpUrl } from "@/lib/safe-url";

export function generateVerificationToken(): string {
  return `linklazy-verify-${randomBytes(12).toString("hex")}`;
}

interface VerifyResult {
  ok: boolean;
  message: string;
}

/**
 * Ownership checks fetch a user-supplied site, so they go through
 * lib/safe-fetch.ts like every other user-controlled URL: private and
 * internal addresses are refused (including after DNS resolution and on
 * every redirect hop), and time, redirects and bytes are capped. Failure
 * copy is fixed — raw network/DNS error text never reaches the user, since
 * it can carry internal addresses and resolver detail.
 */
const BLOCKED = "That site URL cannot be checked. Please use a public http(s) address.";
const SITE_UNREACHABLE = "We could not reach your site. Please check it is online and try again.";
const FILE_UNREACHABLE =
  "We could not fetch the verification file. Please check your site is online and try again.";
const DNS_FAILED = "The DNS lookup did not complete. Please wait a little and try again.";

function fetchFailure(err: unknown, unreachable: string): VerifyResult {
  if (err instanceof SafeFetchError && (err.code === "blocked" || err.code === "invalid_url")) {
    return { ok: false, message: BLOCKED };
  }
  return { ok: false, message: unreachable };
}

type Fetcher = typeof safeFetch;

/**
 * Checks a <meta name="linklazy-site-verification" content="TOKEN"> tag
 * on the site's homepage.
 */
export async function checkMetaTag(
  url: string,
  token: string,
  fetchImpl: Fetcher = safeFetch
): Promise<VerifyResult> {
  try {
    const res = await fetchImpl(url, {
      timeoutMs: 10_000,
      maxBytes: 1024 * 1024,
      truncate: true, // the tag lives in <head>; a huge page need not be read whole
      maxRedirects: 5,
    });
    if (!res.ok) {
      return { ok: false, message: "Your site did not respond successfully. Please check it is online and try again." };
    }
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const found = new RegExp(
      `<meta[^>]+name=["']linklazy-site-verification["'][^>]+content=["']${escaped}["']`,
      "i"
    ).test(res.text);
    return found
      ? { ok: true, message: "Meta tag found and matched." }
      : { ok: false, message: "Meta tag not found on the homepage." };
  } catch (err) {
    return fetchFailure(err, SITE_UNREACHABLE);
  }
}

/**
 * Checks for a file at /<token>.txt containing the token itself.
 */
export async function checkHtmlFile(
  url: string,
  token: string,
  fetchImpl: Fetcher = safeFetch
): Promise<VerifyResult> {
  let fileUrl: string;
  try {
    fileUrl = `${new URL(url).origin}/${encodeURIComponent(token)}.txt`;
  } catch {
    return { ok: false, message: BLOCKED };
  }
  try {
    // The file is the token plus at most a newline, so the cap is small;
    // anything larger is not the verification file (a soft-404 page, say)
    // and is reported as a mismatch rather than read into memory.
    const res = await fetchImpl(fileUrl, {
      timeoutMs: 10_000,
      maxBytes: 1024,
      maxRedirects: 3,
    });
    if (!res.ok) return { ok: false, message: "Verification file not found on your site." };
    return res.text.trim() === token
      ? { ok: true, message: "Verification file found and matched." }
      : { ok: false, message: "File found but content did not match." };
  } catch (err) {
    if (err instanceof SafeFetchError && err.code === "too_large") {
      return { ok: false, message: "File found but content did not match." };
    }
    return fetchFailure(err, FILE_UNREACHABLE);
  }
}

/**
 * Checks for a DNS TXT record: linklazy-site-verification=TOKEN
 */
export async function checkDnsTxt(
  url: string,
  token: string,
  resolveTxt: (hostname: string) => Promise<string[][]> = (h) => dns.resolveTxt(h)
): Promise<VerifyResult> {
  let domain: string;
  try {
    // Same public-URL rules as the fetches above, so internal hostnames
    // and private literals are not even looked up.
    domain = assertPublicHttpUrl(url).hostname.replace(/^www\./, "");
  } catch {
    return { ok: false, message: BLOCKED };
  }
  try {
    const records = await Promise.race([
      resolveTxt(domain),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 5_000)),
    ]);
    const flat = records.map((r) => r.join(""));
    const found = flat.some((r) => r.trim() === `linklazy-site-verification=${token}`);
    return found
      ? { ok: true, message: "DNS TXT record found and matched." }
      : { ok: false, message: "No matching TXT record found yet (DNS can take time to propagate)." };
  } catch {
    return { ok: false, message: DNS_FAILED };
  }
}

export async function runVerification(
  method: "meta_tag" | "html_file" | "dns_txt",
  url: string,
  token: string
): Promise<VerifyResult> {
  switch (method) {
    case "meta_tag":
      return checkMetaTag(url, token);
    case "html_file":
      return checkHtmlFile(url, token);
    case "dns_txt":
      return checkDnsTxt(url, token);
    default:
      return { ok: false, message: "Unsupported verification method." };
  }
}
