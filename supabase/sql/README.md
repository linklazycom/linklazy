# HISTORICAL ARCHIVE — do not run

These SQL files built the schema on the old hosted database before the
move to AdminBolt PostgreSQL. They are kept outside the build, for
provenance only: nothing imports, bundles or executes them, several
reference RLS policies, `auth.*` and roles that no longer exist, and
re-running them against `linklazy_db` could corrupt live money data.
Current schema: `lib/db/schema.ts`; live triggers/functions reference:
`scripts/cutover/triggers.sql`. The original run-order notes follow.

---

# Supabase SQL — চালানোর ক্রম

> প্রতিটি ফাইল Supabase → SQL Editor-এ পেস্ট করে Run করুন। "আলাদা Run" লেখা অংশ একসাথে চালাবেন না।
> **নতুন নিয়ম (Batch 6 থেকে):** শুধু additive মাইগ্রেশন (নতুন টেবিল/কলাম/ফাংশন); প্রতিটি ফাইলের মাথায় PRE-CHECK ও ROLLBACK আছে; কোনো ড্রপ/ট্রাঙ্কেট/রিসেট নেই।

## Batch 8খ — আলাদা refund লেজার-টাইপ (এখন) — নতুন SQL নেই, শুধু কোড
1. [ ] `batch8b.zip` GitHub-এ আপলোড → Vercel ডিপ্লয় শেষ হওয়ার অপেক্ষা
2. [ ] একটি রিফান্ড করে `031_batch8b_refund_type_check_read_only.sql` (R1, R2) Run করে ফল পাঠান

## আগের: Batch 8 — 030 (চালানো হয়েছে, যাচাই হয়েছে: C1–C5)

## আগের: Batch 7C — 029 (চালানো হয়েছে, যাচাই হয়েছে)

## আগের: Batch 7B-২ — 028 (চালানো হয়েছে, যাচাই হয়েছে)

## আগের: Batch 7B-১ — 027 (চালানো হয়েছে, যাচাই হয়েছে)

## Batch 7A — নিরাপত্তা-হার্ডেনিং: 025, 026 (চালানো হয়েছে)

## আগের কাজ: Batch 6 (022, 023) — চালানো হয়েছে

## আগের ব্যাচ (সব চালানো হয়েছে): 010–017

## Batch 5
1. [ ] GitHub-এ Batch 5-এর **কোড ফাইল (৫টি)** আপলোড → Vercel ডিপ্লয় শেষ হওয়ার অপেক্ষা
2. [ ] `018_admin_logs_insert_policy.sql` — অ্যাডমিন অ্যাকশনের অডিট লগ আবার কাজ করে
3. [ ] `019_unlock_ledger_split.sql` — Pay-Per-View লেজার ঠিক করে
   - Part 1 ও 2 একসাথে চলে; নিচের Part 3-র check কোয়েরিটা (কমেন্ট খুলে) **আলাদা Run-এ** চালান — কোনো সারি আসা উচিত না
4. [ ] `020_diagnostics_commission_and_logs.sql` — শুধু পড়ে; **সব সারি আমাকে পাঠান**
5. [ ] `021_fix_order_892b_payout.sql` — ঐচ্ছিক, **020-র ফলাফল পাঠানোর পরে**

## টেস্ট
- টেস্ট অর্ডার: accept → সেলারের ওয়ালেটে টাকা, `payments` সারি `released`
- অ্যাডমিন থেকে একটি টেস্ট ওয়ালেট-অর্ডারে **Cancel**/**Refund** → ক্রেতার ওয়ালেটে টাকা ফেরত আসে (লেজারে "Refund — ..." এন্ট্রি)
- অ্যাডমিন থেকে **Force accept** → সেলারের ওয়ালেটে টাকা যায়
- ডিসপিউট খুলুন (ক্রেতা/সেলার অ্যাকাউন্ট থেকে) → এখন কাজ করে; অ্যাডমিন থেকে resolve → দ্বিতীয়বার resolve করা যায় না
- একটি PPV আনলক করুন → লেজারে `unlock_spend` (৮০%) + `platform_fee` (২০%), যোগফল = মূল্য
- অ্যাডমিন লগ: একটি সাইট approve/reject করে `admin_logs` টেবিলে সারি এসেছে কিনা

## Batch 9 (Link Management)
1. [ ] `032_batch9_link_management.sql` — প্রি-চেক (ফাইলের মাথায়) → Run → **তারপর** কোড ডিপ্লয়
2. [ ] `033_batch9_verify_read_only.sql` — V1–V4 একটি একটি করে Run, ফল আমাকে পাঠান
3. রোলব্যাক: `032`-এর মাথার কমেন্টে

## Batch 10 (Analytics + Bio pages)
1. [ ] `034_batch10_analytics_bio.sql` — Run → **তারপর** কোড ডিপ্লয় (রোলব্যাক ফাইলের মাথায়)
2. [ ] `035_batch10_verify_and_selftest.sql` — V1, V2, V3, S1 একটি একটি করে Run (S1 ইচ্ছাকৃত লাল এরর `SELFTEST PASSED` দিলে ঠিক)
