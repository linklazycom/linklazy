import Link from "next/link";

/**
 * Shown on /forgot-password and /reset-password while AUTH_PG is off.
 * There is no legacy Supabase reset flow to fall back to, so the pages
 * hide gracefully instead of offering a form that cannot work.
 */
export function PasswordResetUnavailable() {
  return (
    <div>
      <h1 className="mb-6 font-display text-xl font-medium">Password reset</h1>
      <p className="text-sm text-muted">
        Password reset by email is not available right now. If you cannot
        log in, please contact support and we will help you regain access.
      </p>
      <p className="mt-6 text-center text-sm text-muted">
        <Link href="/support" className="text-ink underline">
          Contact support
        </Link>
        {" · "}
        <Link href="/login" className="text-ink underline">
          Back to log in
        </Link>
      </p>
    </div>
  );
}
