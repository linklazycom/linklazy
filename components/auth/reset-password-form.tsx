"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";

/**
 * Migration Batch 5: set a new password from the reset-email link.
 * better-auth redirects here with ?token=… on success, or
 * ?error=INVALID_TOKEN when the link is expired/already used.
 * Only rendered when AUTH_PG is on (see app/(auth)/reset-password).
 */
function ResetPasswordForm() {
  const searchParams = useSearchParams();
  const token = searchParams.get("token");
  const linkError = searchParams.get("error");

  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!token) return;
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setLoading(true);
    setError(null);

    const { authClient } = await import("@/lib/auth/client");
    const { error } = await authClient.resetPassword({
      newPassword: password,
      token,
    });

    setLoading(false);
    if (error) {
      setError(
        error.message ??
          "Could not reset your password. The link may have expired — request a new one.",
      );
      return;
    }
    setDone(true);
  }

  if (done) {
    return (
      <div>
        <h1 className="mb-6 font-display text-xl font-medium">Password updated</h1>
        <p className="text-sm text-muted">
          Your password has been changed. You can now log in with your new
          password.
        </p>
        <p className="mt-6 text-center text-sm text-muted">
          <Link href="/login" className="text-ink underline">
            Log in
          </Link>
        </p>
      </div>
    );
  }

  if (!token || linkError) {
    return (
      <div>
        <h1 className="mb-6 font-display text-xl font-medium">Reset password</h1>
        <p className="text-sm text-muted">
          This reset link is invalid or has expired. Please request a new
          one.
        </p>
        <p className="mt-6 text-center text-sm text-muted">
          <Link href="/forgot-password" className="text-ink underline">
            Request a new reset link
          </Link>
        </p>
      </div>
    );
  }

  return (
    <div>
      <h1 className="mb-6 font-display text-xl font-medium">Set a new password</h1>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="password" className="mb-1 block text-sm text-muted">
            New password
          </label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            aria-describedby="password-hint"
            required
            minLength={8}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
          />
          <p id="password-hint" className="mt-1 text-xs text-muted">At least 8 characters.</p>
        </div>
        <div>
          <label htmlFor="confirm" className="mb-1 block text-sm text-muted">
            Confirm new password
          </label>
          <input
            id="confirm"
            name="confirm"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            className="w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
          />
        </div>
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <Button type="submit" className="w-full" disabled={loading}>
          {loading ? "Updating…" : "Update password"}
        </Button>
      </form>
    </div>
  );
}

// useSearchParams() must be wrapped in <Suspense> in Next.js App Router.
export function ResetPasswordFormWithSuspense() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordForm />
    </Suspense>
  );
}
