# Custom domains on AdminBolt — current state and design (Batch E1, 2026-12-14)

## Current state: provisioning is OFF

Production is the AdminBolt Node app (origin <origin IP - see AdminBolt panel, never commit it>) behind Cloudflare.
Serving a customer's hostname needs two things the app code cannot give
itself: a virtual host / origin route that sends that hostname to the Node
app, and a TLS certificate for that hostname. The old hosting-API client
that created both is deleted (`lib/domains/vercel.ts`, its routing DNS
records and its env dependence), so nothing in the codebase pretends a
domain can be connected:

- `POST /api/domains` (add), `POST /api/domains/[id]/verify` and the admin
  `mark_active` action answer **503** with a plain unavailable message and
  write nothing (`lib/domains/availability.ts` is the single switch).
- The dashboard page shows that message, lists domains already on the
  account exactly as stored, and offers no add form, DNS instructions or
  "Check again". The admin page says provisioning is unavailable and has
  no "Mark active" button.
- The daily ownership re-check is a no-op (`provisioning_unavailable`):
  running it now would downgrade preserved rows and email owners to press
  a button that answers 503. Its pure decision/email code stays, tested.
- **No data loss:** existing `custom_domains` rows (including
  `verify_token`, re-check counters and the now-unused `vercel_added`
  column, which no code reads) are untouched. Owners can still edit an
  active domain's bare-domain redirect and remove a domain; admins can
  list, disable, re-enable and delete, with audit logs.
- Host resolution stays read-only and safe: `proxy.ts` rewrites a non-own
  host to `/d/[host]`, which requires the real Host header to match and
  only serves redirects for an already-`active` PG row. Until a hostname
  is actually routed to this app, active rows are simply inert.

So the feature does **not** work for new domains, and an already-active
domain only works if someone routes its hostname to the app by hand.

## What a real implementation needs

Pick one route; both keep the existing DB, TXT ownership check
(`lib/domains/dns.ts`), hostname rules, limits, blocklist and `/d/[host]`
serving path.

### Option A — Cloudflare for SaaS (custom hostnames), recommended at scale

- Enable Cloudflare for SaaS on the linklazy.com zone (a paid add-on;
  confirm current pricing, included hostname count and plan requirements
  in the Cloudflare dashboard before committing — not verified here).
- Set a fallback origin (the AdminBolt app) and a CNAME target such as
  `domains.linklazy.com`. Customers CNAME their subdomain to it; apex
  domains need the customer's DNS to support CNAME flattening/ALIAS, or
  stay subdomain-only at first.
- Server code: create a custom hostname via the Cloudflare API after our
  own TXT ownership check passes, poll/store its DCV (domain control
  validation) and certificate status, and only set `status='active'` when
  Cloudflare reports the hostname and certificate active. Delete the
  custom hostname on remove/disable. Needs a scoped Cloudflare API token
  in the panel env (never in code), idempotent retries, and a stored
  provider hostname id (new column; do not reuse `vercel_added`).
- Origin must accept arbitrary Host headers from Cloudflare and pass them
  to the Node app unchanged — verify AdminBolt does not reject or rewrite
  unknown hosts, and lock the origin to Cloudflare so the Host header
  cannot be spoofed by direct-to-IP requests.

### Option B — AdminBolt addon domain + AutoSSL, manual or panel-API

- For each domain: add it as an addon/alias domain in AdminBolt pointing
  at the same Node app, issue/renew its certificate (AutoSSL/Let's
  Encrypt), and have the customer point an A record at <origin IP - see AdminBolt panel, never commit it> or a
  CNAME at a hostname we control. Note this exposes the origin IP and
  bypasses Cloudflare for those hostnames.
- Verify first, in the panel, what is actually available: addon-domain
  count limits on the account, whether an addon domain can share the
  existing Node app (vs a separate app per domain), AutoSSL behaviour,
  and whether any panel API exists. None of that is verified here; if it
  is manual-only, this option is an admin-run, low-volume flow and the UI
  must say "we finish the connection" with a real queue, not instant.
- Server code is then small: TXT check, a "verified, waiting for us"
  state, and an admin `mark_active` that is only enabled once the vhost
  and certificate are confirmed live (probe `https://<host>/` from the
  server before activating).

## Steps to turn it back on (either option)

1. Decide A or B and verify the account limits/costs above; test with one
   throwaway hostname end to end (DNS, TLS, Host header reaching the app,
   `/d/[host]` redirect, click counting) before writing the flow.
2. Schema: add provider id/status columns if Option A; keep
   `custom_domains` rows and tokens; drop `vercel_added` only in a
   separate, backed-up migration.
3. Code: restore add/verify/activate behind
   `CUSTOM_DOMAINS_PROVISIONING_AVAILABLE`, reusing the TXT check, limits
   and blocklist; add the routing-record instructions for the chosen
   route (never the old platform's records); re-enable the daily
   ownership re-check with a pointing check that matches the new route;
   rate-limit verify again.
4. Safety: ownership TXT before any provider call, first-verified-wins
   (the partial unique index), blocklist/own-host rules, disable must
   stop serving within the resolve-cache window, and removal must clean
   up the provider/vhost side or say it could not.
5. Copy: update the feature registry and user/admin help (out of Batch E1
   scope, flagged for G/H) so nothing promises the old flow.
6. Smoke test: add, wrong TXT, correct TXT, certificate pending, active
   redirect + password link + bare-domain redirect, disable, remove,
   another account claiming the same hostname, and an existing
   pre-disable row.
