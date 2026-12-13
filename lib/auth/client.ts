"use client";

import { createAuthClient } from "better-auth/react";

/**
 * better-auth browser client (migration Batch 5). Talks to the
 * same-origin /api/auth/[...all] handler, so no baseURL is needed.
 *
 * Client-only: never import lib/auth/index.ts (server, pg) from here or
 * from any component that imports this. Callers lazy-import this module
 * only when AUTH_PG is on, so the Supabase login path stays untouched.
 */
export const authClient = createAuthClient();
