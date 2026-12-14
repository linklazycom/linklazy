/**
 * Post-auth redirect target (Batch A).
 *
 * Two param names are in the wild and both must keep working:
 * `?next=` (login/register links, admin layout) and `?redirect=`
 * (proxy gate in lib/auth/proxy-gate.ts, Supabase middleware, some
 * marketing links). Before this helper the login form only read
 * `next=`, so /dashboard → /login?redirect=/dashboard lost the
 * return path.
 *
 * Client-safe: no imports, so client forms and server routes share it.
 */

/** Internal absolute path only — never an open redirect. */
export function safeInternalPath(value: string | null | undefined): string | null {
  if (!value) return null;
  // Must be a single-slash absolute path. Reject protocol-relative
  // ("//host"), backslash tricks ("/\host" — browsers normalise "\"
  // to "/"), and control characters / whitespace smuggling.
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  return value;
}

/**
 * Resolve the post-auth destination from search params. `next` wins
 * when both are present and valid; an invalid `next` does not shadow
 * a valid `redirect`.
 */
export function authRedirectTarget(
  params: { get(name: string): string | null },
  fallback = "/dashboard",
): string {
  return safeInternalPath(params.get("next")) ?? safeInternalPath(params.get("redirect")) ?? fallback;
}
