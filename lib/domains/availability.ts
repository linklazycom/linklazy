/**
 * Custom-domain provisioning is OFF (Batch E1).
 *
 * Production is the AdminBolt Node app behind Cloudflare. Serving a
 * customer's hostname needs infrastructure this codebase does not have:
 * a virtual host / origin route for that hostname plus a TLS certificate
 * for it (AdminBolt addon domain + AutoSSL, or Cloudflare for SaaS).
 * The old hosting-API client that did this is deleted, and no code here
 * pretends otherwise: adding, verifying and activating a domain answer
 * 503, the daily ownership re-check is a no-op (it must not downgrade or
 * email anyone over a feature that cannot run), and existing
 * custom_domains rows are preserved untouched. Read-only host resolution
 * (lib/domains/resolve.ts) still answers from PG, so a hostname that is
 * ever routed to this app by hand keeps working for an already-active row.
 *
 * Design and the steps to turn this back on: docs/custom-domains-adminbolt.md
 */
export const CUSTOM_DOMAINS_PROVISIONING_AVAILABLE = false;

export const CUSTOM_DOMAINS_UNAVAILABLE_MESSAGE =
  "Custom domains are not available right now. Any domain you already added is kept as it is, and your short links keep working on linklazy.com.";
