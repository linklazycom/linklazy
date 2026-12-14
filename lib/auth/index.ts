import { randomBytes } from "node:crypto";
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


/**
 * New-profile referral code (Batch A defect, closed in C). The old DB
 * trigger used 8 hex chars with no collision check; this uses 12 lowercase
 * hex chars (URL-safe, same family as existing codes), checks PG for a
 * collision, and retries — including the case where a unique index rejects
 * the insert, which onConflictDoNothing would otherwise swallow silently
 * and leave the user with no profile. Signup gate above is unchanged.
 */
async function createProfileWithReferralCode(id: string, fullName: string | null) {
  const db = getDb();
  for (let attempt = 0; attempt < 10; attempt++) {
    const referralCode = randomBytes(6).toString("hex");
    const [taken] = await db.select({ id: profiles.id }).from(profiles)
      .where(eq(profiles.referralCode, referralCode)).limit(1);
    if (taken) continue;
    const inserted = await db.insert(profiles).values({ id, fullName, referralCode })
      .onConflictDoNothing().returning({ id: profiles.id });
    if (inserted.length) return;
    const [existing] = await db.select({ id: profiles.id }).from(profiles)
      .where(eq(profiles.id, id)).limit(1);
    if (existing) return; // profile already there; never overwrite its code
  }
  throw new Error("Could not create profile with a unique referral code.");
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
    emailVerification: {
      // Batch A: the verify-email banner and sign-up both need this —
      // without it better-auth's /send-verification-email has no sender.
      // requireEmailVerification stays unset (false): users are signed
      // in immediately and reminded by the dashboard banner, exactly
      // as under Supabase; gated actions check emailVerified themselves.
      sendOnSignUp: true,
      sendVerificationEmail: async ({ user, url }) => {
        const result = await sendEmail({
          to: user.email,
          subject: "Verify your LinkLazy email",
          html: `<p>Welcome to LinkLazy. Please confirm this is your email address.</p><p><a href="${url}">Verify your email</a></p><p>If you did not create a LinkLazy account, you can ignore this email.</p>`,
        });
        if (!result.ok) {
          // Detail stays in the server log; the client only sees a
          // generic failure (sign-up logs and continues, the banner
          // resend surfaces an error instead of claiming success).
          console.error("verification email failed:", result.error);
          throw new Error("Verification email could not be sent.");
        }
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
            // Mirror the old trigger, plus a checked unique referral code.
            await createProfileWithReferralCode(user.id, user.name ?? null);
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
