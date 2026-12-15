"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { authErrorMessage } from "@/lib/auth/error-message";

/**
 * Migration Batch 5: request a better-auth password-reset email.
 * Only rendered when AUTH_PG is on (see app/(auth)/forgot-password).
 * The email link lands on /api/auth/reset-password/<token>, which
 * validates the token and redirects to redirectTo with ?token=… —
 * handled by components/auth/reset-password-form.tsx.
 */
export function ForgotPasswordForm() {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);

    const { authClient } = await import("@/lib/auth/client");
    const { error } = await authClient.requestPasswordReset({
      email,
      redirectTo: "/reset-password",
    });

    setLoading(false);
    if (error) {
      setError(authErrorMessage(error, "forgot-password"));
      return;
    }
    setSent(true);
  }

  if (sent) {
    return (
      <div>
        <h1 className="mb-6 font-display text-xl font-medium">Check your email</h1>
        <p className="text-sm text-muted">
          If an account exists for {email}, we have sent a link to reset
          your password. The link expires soon, so please use it promptly.
        </p>
        <p className="mt-6 text-center text-sm text-muted">
          <Link href="/login" className="text-ink underline">
            Back to log in
          </Link>
        </p>
      </div>
    );
  }

  return (
    <div>
      <h1 className="mb-6 font-display text-xl font-medium">Forgot password</h1>
      <p className="mb-6 text-sm text-muted">
        Enter the email you signed up with and we will send you a link to
        set a new password.
      </p>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="email" className="mb-1 block text-sm text-muted">
            Email
          </label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
          />
        </div>
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <Button type="submit" className="w-full" disabled={loading}>
          {loading ? "Sending…" : "Send reset link"}
        </Button>
      </form>
      <p className="mt-6 text-center text-sm text-muted">
        Remembered it?{" "}
        <Link href="/login" className="text-ink underline">
          Log in
        </Link>
      </p>
    </div>
  );
}
