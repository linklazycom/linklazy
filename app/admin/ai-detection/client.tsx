"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

const PROVIDERS = [
  { id: "claude", label: "Claude (Anthropic)", envVar: "ANTHROPIC_API_KEY" },
  { id: "openai", label: "OpenAI", envVar: "OPENAI_API_KEY" },
  { id: "gemini", label: "Gemini (Google)", envVar: "GEMINI_API_KEY" },
] as const;

const SETTINGS_KEY = "ai_niche_detection_providers";
const CONFIDENCE_KEY = "ai_niche_detection_min_confidence";

/**
 * Client form for /admin/ai-detection (Batch E4c). The two settings are
 * read on the server from PostgreSQL and passed in — the browser never
 * queries a database or a general settings endpoint. Saves keep going
 * through /api/settings, whose allowlist validates both keys.
 */
export function AiDetectionSettingsForm({
  initialProviders,
  initialMinConfidence,
}: {
  initialProviders: string[];
  initialMinConfidence: string;
}) {
  const [enabled, setEnabled] = useState<Set<string>>(new Set(initialProviders));
  const [minConfidence, setMinConfidence] = useState(initialMinConfidence);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggle(id: string) {
    setEnabled((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setSaved(false);
  }

  async function handleSave() {
    setSaving(true);
    setSaved(false);
    setError(null);
    const responses = await Promise.all([
      fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: SETTINGS_KEY, value: [...enabled] }),
      }),
      fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: CONFIDENCE_KEY, value: minConfidence }),
      }),
    ]);
    setSaving(false);
    // The old form said "Saved." even when a write had been refused.
    if (responses.some((r) => !r.ok)) {
      setError("Could not save — check the confidence value and try again.");
      return;
    }
    setSaved(true);
  }

  return (
    <div className="max-w-xl">
      <h1 className="mb-2 font-display text-2xl font-medium">AI niche detection</h1>
      <p className="mb-6 text-sm text-muted">
        When keyword-based niche detection produces low confidence (or nothing at all), the site
        scanner can fall back to an AI provider to classify the page. Turn on one or more
        providers below — with more than one enabled, the majority answer is used and confidence
        reflects how many agreed. Providers without an API key configured in your environment
        variables are silently skipped.
      </p>

      <div className="mb-6 space-y-2">
        {PROVIDERS.map((p) => (
          <label
            key={p.id}
            className="flex items-center justify-between rounded-chip border border-line bg-white p-3 text-sm has-[:checked]:border-signal"
          >
            <span className="flex items-center gap-2">
              <input type="checkbox" checked={enabled.has(p.id)} onChange={() => toggle(p.id)} />
              {p.label}
            </span>
            <span className="font-mono text-xs text-muted">{p.envVar}</span>
          </label>
        ))}
      </div>

      <div className="mb-6">
        <label htmlFor="min_confidence" className="mb-1 block text-sm text-muted">
          Only use AI fallback when keyword confidence is below (%)
        </label>
        <input
          id="min_confidence"
          type="number"
          min={0}
          max={100}
          value={minConfidence}
          onChange={(e) => {
            setMinConfidence(e.target.value);
            setSaved(false);
          }}
          className="w-32 rounded-chip border border-line px-3 py-2 text-sm outline-none focus:border-signal"
        />
      </div>

      <Button onClick={handleSave} disabled={saving}>
        {saving ? "Saving…" : "Save"}
      </Button>
      {saved && <span className="ml-3 text-sm text-signal-dark">Saved.</span>}
      {error && <span className="ml-3 text-sm text-red-600">{error}</span>}

      <p className="mt-6 text-xs text-muted">
        API keys are read from the server environment variables, never stored in
        the database. Add <code>ANTHROPIC_API_KEY</code>, <code>OPENAI_API_KEY</code>, and/or{" "}
        <code>GEMINI_API_KEY</code> there for whichever providers you enable above.
      </p>
    </div>
  );
}
