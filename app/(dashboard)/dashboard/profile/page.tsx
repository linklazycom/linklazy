"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Field } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { MetricChip } from "@/components/ui/metric-chip";
import { AvatarUpload } from "@/components/profile/avatar-upload";

interface Profile {
  full_name: string | null;
  display_name: string | null;
  avatar_url: string | null;
  bio: string | null;
  country: string | null;
  role: string;
  seller_tier: string | null;
  buyer_plan: string;
}

export default function ProfilePage() {
  const [email, setEmail] = useState("");
  const [userId, setUserId] = useState("");
  const [profile, setProfile] = useState<Profile | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passwordMsg, setPasswordMsg] = useState<string | null>(null);

  async function load() {
    // Batch F: AdminBolt PG via GET /api/profile (getGuardUser, the
    // session user's own row only) — was a browser Supabase query.
    const res = await fetch("/api/profile").catch(() => null);
    const body = res ? await res.json().catch(() => null) : null;
    if (!res?.ok || !body?.profile) {
      setError(typeof body?.error === "string" ? body.error : "Could not load your profile.");
      return;
    }
    setError(null);
    setEmail(body.user?.email ?? "");
    setUserId(body.user?.id ?? "");
    setProfile(body.profile as Profile);
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError(null);
    const form = new FormData(e.currentTarget);

    const res = await fetch("/api/profile", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_name: form.get("full_name"),
        display_name: form.get("display_name") || undefined,
        bio: form.get("bio") || undefined,
        country: form.get("country") || undefined,
      }),
    });

    setSaving(false);
    if (!res.ok) {
      const body = await res.json();
      setError(typeof body.error === "string" ? body.error : "Could not save.");
      return;
    }
    setSaved(true);
    load();
  }

  async function handlePasswordChange(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPasswordSaving(true);
    setPasswordMsg(null);
    // Batch A: better-auth changePassword (was supabase.auth.updateUser,
    // which cannot touch a PG credential). better-auth requires the
    // current password and verifies it server-side against the session
    // user, so a stolen session alone cannot lock the owner out.
    // Other sessions are revoked; this one stays signed in.
    try {
      const { authClient } = await import("@/lib/auth/client");
      const { error } = await authClient.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
      });
      if (error) {
        setPasswordMsg(
          error.status === 400 || error.status === 401
            ? "Current password is incorrect, or the new password was rejected."
            : (error.message ?? "Could not update your password."),
        );
        return;
      }
      setPasswordMsg("Password updated.");
      setCurrentPassword("");
      setNewPassword("");
    } catch {
      setPasswordMsg("Could not update your password. Please try again.");
    } finally {
      setPasswordSaving(false);
    }
  }

  async function becomeSeller() {
    // Batch F: the server decides the transition (buyer/seller -> both,
    // own row only, never admin) — no role or id is sent from here.
    const res = await fetch("/api/profile/role", { method: "POST" }).catch(() => null);
    if (!res?.ok) {
      const body = res ? await res.json().catch(() => null) : null;
      setError(typeof body?.error === "string" ? body.error : "Could not update your role.");
      return;
    }
    load();
  }

  if (!profile) return <p className={error ? "text-sm text-red-600" : "text-muted"}>{error ?? "Loading…"}</p>;

  return (
    <div className="max-w-2xl">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <h1 className="font-display text-2xl font-medium">Profile</h1>
        {userId && (
          <Link href={`/profile/${userId}`} className="text-sm text-brand-blue underline">
            View your public profile →
          </Link>
        )}
      </div>

      <div className="mb-6 rounded-chip border border-line bg-white p-5">
        <AvatarUpload
          userId={userId}
          currentUrl={profile.avatar_url}
          displayName={profile.display_name || profile.full_name}
          onUploaded={(url) => setProfile((p) => (p ? { ...p, avatar_url: url } : p))}
        />
      </div>

      <div className="mb-6 flex flex-wrap gap-2">
        <MetricChip label="Role" value={profile.role} />
        {profile.seller_tier && profile.seller_tier !== "unranked" && (
          <MetricChip label="Seller tier" value={profile.seller_tier} tone="verified" />
        )}
        {profile.buyer_plan !== "free" && (
          <MetricChip label="Buyer plan" value={profile.buyer_plan} tone="verified" />
        )}
      </div>

      {profile.role !== "both" && (
        <div className="mb-6 rounded-chip border border-line bg-white p-4 text-sm">
          <p className="mb-2 text-muted">
            {profile.role === "buyer"
              ? "Want to list a site and sell backlinks too?"
              : "Want to browse and buy backlinks too?"}
          </p>
          <Button size="sm" variant="secondary" onClick={becomeSeller}>
            {profile.role === "buyer" ? "Become a seller" : "Become a buyer"}
          </Button>
        </div>
      )}

      <form onSubmit={handleSubmit} className="mb-8 space-y-4 rounded-chip border border-line bg-white p-5">
        <h2 className="text-sm font-medium">Account details</h2>
        <Field id="email" label="Email" value={email} disabled />
        <Field id="full_name" name="full_name" label="Full name (private — used for account/legal purposes)" defaultValue={profile.full_name ?? ""} required />
        <Field
          id="display_name"
          name="display_name"
          label="Display name (shown publicly instead of your full name — optional)"
          placeholder={profile.full_name ?? "e.g. a brand or business name"}
          defaultValue={profile.display_name ?? ""}
        />
        <Field id="country" name="country" label="Country" defaultValue={profile.country ?? ""} />
        <div>
          <label htmlFor="bio" className="mb-1 block text-sm text-muted">
            Bio
          </label>
          <textarea
            id="bio"
            name="bio"
            rows={3}
            defaultValue={profile.bio ?? ""}
            className="w-full rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-brand-violet"
          />
        </div>
        {error && <p className="text-sm text-red-600">{error}</p>}
        {saved && <p className="text-sm text-signal">Saved.</p>}
        <Button type="submit" disabled={saving}>
          {saving ? "Saving…" : "Save changes"}
        </Button>
      </form>

      <form onSubmit={handlePasswordChange} className="space-y-4 rounded-chip border border-line bg-white p-5">
        <h2 className="text-sm font-medium">Change password</h2>
        <Field
          id="current_password"
          type="password"
          label="Current password"
          autoComplete="current-password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          required
        />
        <Field
          id="new_password"
          type="password"
          label="New password"
          autoComplete="new-password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          minLength={8}
          required
        />
        {passwordMsg && (
          <p className={`text-sm ${passwordMsg === "Password updated." ? "text-signal" : "text-red-600"}`}>
            {passwordMsg}
          </p>
        )}
        <Button type="submit" variant="secondary" disabled={passwordSaving}>
          {passwordSaving ? "Updating…" : "Update password"}
        </Button>
      </form>
    </div>
  );
}
