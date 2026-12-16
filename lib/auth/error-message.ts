/**
 * Stable user-facing copy for better-auth failures.
 *
 * Forms must never render the provider's raw `error.message`: its wording
 * changes between releases and server-side failures can carry internal
 * detail. Only the error code and HTTP status are read here, and anything
 * unrecognised falls back to a fixed message for that form. Login copy
 * deliberately does not say whether the account exists.
 */
export type AuthForm = "login" | "register" | "forgot-password" | "reset-password" | "change-password";

const FALLBACK: Record<AuthForm, string> = {
  login: "Could not log in. Please try again.",
  register: "Could not create account. Please try again.",
  "forgot-password": "Could not send the reset email. Please try again.",
  "reset-password":
    "Could not reset your password. The link may have expired — request a new one.",
  "change-password": "Could not update your password. Please try again.",
};

export function authErrorMessage(
  error: { code?: unknown; status?: number } | null | undefined,
  form: AuthForm
): string {
  if (error?.status === 429) return "Too many attempts. Please wait a little and try again.";
  const code = typeof error?.code === "string" ? error.code : "";

  if (form === "login") {
    if (code === "INVALID_EMAIL_OR_PASSWORD" || error?.status === 401) {
      return "Incorrect email or password.";
    }
    if (code === "EMAIL_NOT_VERIFIED") {
      return "Please verify your email address before logging in.";
    }
    return FALLBACK.login;
  }

  if (form === "register") {
    // The server signup gate (lib/auth/index.ts) is the only 403 this
    // form can get; the gate itself stays fail-closed, this is copy only.
    if (error?.status === 403) return "Signups are currently closed.";
    if (code === "USER_ALREADY_EXISTS" || code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL") {
      return "An account with this email may already exist. Try logging in instead.";
    }
    if (code === "PASSWORD_TOO_SHORT") return "Your password must be at least 8 characters.";
    if (code === "PASSWORD_TOO_LONG") return "Your password is too long.";
    if (code === "INVALID_EMAIL" || code === "INVALID_EMAIL_FORMAT") {
      return "Please enter a valid email address.";
    }
    return FALLBACK.register;
  }

  if (form === "reset-password" || form === "change-password") {
    if (code === "PASSWORD_TOO_SHORT") return "Your new password must be at least 8 characters.";
    if (code === "PASSWORD_TOO_LONG") return "Your new password is too long.";
  }
  if (form === "reset-password" && (code === "INVALID_TOKEN" || code === "TOKEN_EXPIRED")) {
    return "This reset link is invalid or has expired. Please request a new one.";
  }
  if (form === "change-password") {
    if (code === "INVALID_PASSWORD") return "Current password is incorrect.";
    if (error?.status === 401) return "Your session has expired. Please log in again.";
  }

  return FALLBACK[form];
}
