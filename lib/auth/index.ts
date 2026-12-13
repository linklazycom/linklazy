import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { profiles, siteSettings } from "@/lib/db/schema";
import { sendEmail } from "@/lib/email";
import { authAccount, authSession, authUser, authVerification } from "./schema";

/**
 * better-auth core (migration Batch 2) — NOT live yet.
 *
 * The Supabase login/register pages keep working until cutover; this
 * instance only backs the new /api/auth/[...all] route. It is built
 * lazily so importing the module never opens a DB connection and never
 * requires BETTER_AUTH_SECRET in the current production env.
 *
 * Signup gate: user creation is rejected server-side unless
 * site_settings.signup_open = "on" — closing signup in admin therefore
 * blocks direct API sign-ups too, not just the register page. The owner
 * enables signup himself at launch.
 */

type Auth = ReturnType<typeof buildAuth>;
let auth: Auth | null = null;

async function isSignupOpen(): Promise<boolean> {
  try {
    const rows = await getDb()
      .select({ value: siteSettings.value })
      .from(siteSettings)
      .where(eq(siteSettings.key, "signup_open"))
      .limit(1);
    // Missing row = closed (fail safe during migration).
    return rows[0]?.value === "on";
  } catch {
    return false;
  }
}

function buildAuth() {
  return betterAuth({
    appName: "LinkLazy",
    baseURL: process.env.BETTER_AUTH_URL ?? process.env.NEXT_PUBLIC_SITE_URL,
    secret: process.env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(getDb(), {
      provider: "pg",
      schema: {
        user: authUser,
        session: authSession,
        account: authAccount,
        verification: authVerification,
      },
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      sendResetPassword: async ({ user, url }) => {
        await sendEmail({
          to: user.email,
          subject: "Reset your LinkLazy password",
          html: `<p>We received a request to reset your LinkLazy password.</p><p><a href="${url}">Reset your password</a></p><p>If you did not request this, you can ignore this email.</p>`,
        });
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            if (!(await isSignupOpen())) {
              throw new APIError("FORBIDDEN", {
                message: "Signups are currently closed.",
              });
            }
            return { data: user };
          },
          after: async (user) => {
            // Mirror the Supabase trigger that created a profiles row.
            await getDb()
              .insert(profiles)
              .values({ id: user.id, fullName: user.name })
              .onConflictDoNothing();
          },
        },
      },
    },
    advanced: {
      database: { generateId: "uuid" },
    },
  });
}

export function getAuth(): Auth {
  if (!auth) auth = buildAuth();
  return auth;
}
