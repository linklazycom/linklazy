"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { authRedirectTarget } from "@/lib/auth/redirect";
import { authErrorMessage } from "@/lib/auth/error-message";

function RegisterForm() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"buyer" | "seller" | "both">("buyer");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // Account exists but role/referral could not be saved: block a
  // duplicate submit and offer a plain continue link instead.
  const [createdTarget, setCreatedTarget] = useState<string | null>(null);

  const refCode = searchParams.get("ref");
  // Both ?next= and ?redirect= work — see lib/auth/redirect.ts.
  const next = authRedirectTarget(searchParams);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);

    // Batch A: better-auth against AdminBolt PG (was supabase.auth.signUp,
    // which created users the PG guards cannot see). The signup gate is
    // enforced server-side in lib/auth/index.ts (site_settings.signup_open
    // must be "on") as well as on the register page — this form cannot
    // open signup by itself. Auto sign-in is on and email verification is
    // not required to sign in, so the dashboard banner reminds the user
    // until they click the email link, as before. No plan/payment step:
    // signup is free, sellers list for free, and LinkLazy only takes its
    // cut (a tiered commission — see lib/commission.ts) out of completed
    // sales.
    const { authClient } = await import("@/lib/auth/client");
    const { data, error: signUpError } = await authClient.signUp.email({
      email,
      password,
      name: fullName,
      callbackURL: next,
    });

    if (signUpError) {
      setError(authErrorMessage(signUpError, "register"));
      setLoading(false);
      return;
    }
    if (!data?.user) {
      setError("Could not create account. Please try again.");
      setLoading(false);
      return;
    }

    const target = next === "/dashboard" ? "/dashboard?welcome=1" : next;

    // The user.create hook made the profiles row (default buyer role);
    // it never sees the role choice or ?ref= code, so both are applied
    // server-side here, keyed to the new session — see
    // app/api/auth/complete-registration/route.ts.
    try {
      const res = await fetch("/api/auth/complete-registration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role, ...(refCode && refCode.length <= 64 ? { referralCode: refCode } : {}) }),
      });
      if (!res.ok) throw new Error(`complete-registration ${res.status}`);
    } catch {
      setError(
        "Your account was created, but we could not save your buyer/seller choice" +
          (refCode ? " or referral" : "") +
          ". You can continue — your role can be changed later in your profile.",
      );
      setCreatedTarget(target);
      setLoading(false);
      return;
    }

    router.push(target);
    router.refresh();
  }

  return (
    <div>
      <h1 className="mb-2 font-display text-xl font-medium">Create an account</h1>
      <p className="mb-6 text-sm text-muted">
        Free to join. No monthly fee — sellers list guest posts for free, buyers only pay when
        they order a link.
      </p>

      {refCode && (
        <p className="mb-4 rounded-chip border border-brand-violet/30 bg-brand-soft px-3 py-2 text-xs text-ink">
          You were referred by a LinkLazy member — thanks for signing up!
        </p>
      )}
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="fullName" className="mb-1 block text-sm text-muted">
            Full name
          </label>
          <input
            id="fullName"
            name="fullName"
            autoComplete="name"
            required
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            className="w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
          />
        </div>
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
        <div>
          <label htmlFor="password" className="mb-1 block text-sm text-muted">
            Password
          </label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
          />
        </div>
        <fieldset>
          <legend className="mb-1 block text-sm text-muted">I want to</legend>
          <div className="grid grid-cols-3 gap-2">
            {(["buyer", "seller", "both"] as const).map((r) => (
              <button
                type="button"
                key={r}
                aria-pressed={role === r}
                onClick={() => setRole(r)}
                className={`rounded-chip border px-2 py-2 text-sm capitalize ${
                  role === r ? "border-ink bg-ink text-paper" : "border-line text-ink"
                }`}
              >
                {r === "buyer" ? "Buy links" : r === "seller" ? "Sell links" : "Both"}
              </button>
            ))}
          </div>
        </fieldset>
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        {createdTarget ? (
          <Link href={createdTarget} className="block text-center text-sm text-ink underline">
            Continue to LinkLazy
          </Link>
        ) : (
          <Button type="submit" className="w-full" disabled={loading}>
            {loading ? "Creating account…" : "Create account & continue"}
          </Button>
        )}
      </form>
      <p className="mt-6 text-center text-sm text-muted">
        Already have an account?{" "}
        <Link
          href={next !== "/dashboard" ? `/login?next=${encodeURIComponent(next)}` : "/login"}
          className="text-ink underline"
        >
          Log in
        </Link>
      </p>
    </div>
  );
}

// FIX: useSearchParams() must be wrapped in <Suspense> in Next.js App
// Router, or the build fails with "useSearchParams() should be wrapped
// in a suspense boundary" — the form logic was moved into RegisterForm
// above so this wrapper can provide that boundary.
export function RegisterFormWithSuspense() {
  return (
    <Suspense fallback={null}>
      <RegisterForm />
    </Suspense>
  );
}
