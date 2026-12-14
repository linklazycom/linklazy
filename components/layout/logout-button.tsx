"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/**
 * Batch A: better-auth sign-out. This used to call only
 * supabase.auth.signOut(), which left the better-auth session cookie
 * (the one the PG guards read) alive — "log out" did not log out.
 * A failed sign-out is shown, not papered over by navigating away.
 */
export function LogoutButton({ className }: { className?: string }) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleLogout() {
    setLoading(true);
    setError(null);
    try {
      const { authClient } = await import("@/lib/auth/client");
      const { error: signOutError } = await authClient.signOut();
      if (signOutError) throw new Error(signOutError.message ?? "sign-out failed");
    } catch {
      setLoading(false);
      setError("Could not log out. Please try again.");
      return;
    }
    router.push("/login");
    router.refresh();
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={handleLogout}
        disabled={loading}
        className={className ?? "text-sm text-muted hover:text-ink"}
      >
        {loading ? "Logging out…" : "Log out"}
      </button>
      {error && <span className="text-xs text-red-600">{error}</span>}
    </span>
  );
}
