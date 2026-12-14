import { getGuardUser } from "@/lib/auth/guard";
import { AiDetectionSettingsForm } from "./client";

export default async function AiDetectionSettingsPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch E4c: AdminBolt PG only (lazy import), no legacy fallback. Only
  // the two AI-detection setting keys are read, the admin role is
  // re-checked in PG, and the browser gets just those two values.
  const { dbAdminAiDetectionSettings } = await import("@/lib/db/articles-tools");
  const settings = await dbAdminAiDetectionSettings(user);
  if (!settings) return null;

  return (
    <AiDetectionSettingsForm
      initialProviders={settings.providers}
      initialMinConfidence={settings.minConfidence}
    />
  );
}
