"use client";

import { useRef, useState } from "react";
import { ProfileAvatar } from "@/components/profile/profile-avatar";
import { Button } from "@/components/ui/button";

/**
 * Batch F: uploads to POST /api/profile/avatar (AdminBolt disk outside
 * the app root, PG profile row updated server-side for the session user
 * only). Was a direct browser upload to Supabase Storage plus a profile
 * PATCH carrying a client-built URL. An existing legacy avatar URL
 * still renders as-is until replaced. Client size/type checks are UX
 * only — the server re-checks size and magic bytes.
 */
export function AvatarUpload({
  currentUrl,
  displayName,
  onUploaded,
}: {
  /** Accepted for the existing caller, never sent: the server uses the session. */
  userId: string;
  currentUrl: string | null;
  displayName: string | null;
  onUploaded: (url: string) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file after an error
    if (!file) return;
    if (file.size > 3 * 1024 * 1024) { setError("Image must be under 3MB."); return; }
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      setError("Please upload a PNG, JPEG, or WebP image.");
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/profile/avatar", { method: "POST", body: form });
      const body = await res.json().catch(() => null);
      if (!res.ok || typeof body?.url !== "string") {
        setError(typeof body?.error === "string" ? body.error : "Could not save your photo. Please try again.");
        return;
      }
      // Random filename per upload, so no cache-busting query is needed.
      onUploaded(body.url);
    } catch {
      setError("Could not save your photo. Please try again.");
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="flex items-center gap-4">
      <ProfileAvatar url={currentUrl} name={displayName} size={64} />
      <div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={handleFileChange}
        />
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={uploading}
          onClick={() => fileInputRef.current?.click()}
        >
          {uploading ? "Uploading…" : currentUrl ? "Change photo" : "Upload photo"}
        </Button>
        <p className="mt-1 text-xs text-muted">PNG, JPEG, or WebP — up to 3MB.</p>
        {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
      </div>
    </div>
  );
}
