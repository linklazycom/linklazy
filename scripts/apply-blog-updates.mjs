import { readFileSync } from "node:fs";
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error("Missing Supabase env");
const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
const data = JSON.parse(readFileSync("scripts/blog-updates-2026-12-12.json", "utf8"));
const now = new Date().toISOString();
let inserted = 0, updated = 0;
for (const a of data.new) {
  const res = await fetch(`${url}/rest/v1/articles?on_conflict=slug`, {
    method: "POST",
    headers: { ...headers, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ ...a, status: "published", published_at: now, updated_at: now }),
  });
  if (!res.ok) throw new Error(`Insert ${a.slug}: ${res.status} ${await res.text()}`);
  inserted++;
}
for (const a of data.updates) {
  const res = await fetch(`${url}/rest/v1/articles?slug=eq.${a.slug}`, {
    method: "PATCH",
    headers: { ...headers, Prefer: "return=minimal" },
    body: JSON.stringify({ title: a.title, meta_description: a.meta_description, target_keyword: a.target_keyword, category: a.category, tags: a.tags, content: a.content, updated_at: now }),
  });
  if (!res.ok) throw new Error(`Update ${a.slug}: ${res.status} ${await res.text()}`);
  updated++;
}
// Trim over-long meta descriptions to <=160 chars at a word boundary
const list = await fetch(`${url}/rest/v1/articles?select=slug,meta_description&status=eq.published&limit=500`, { headers });
if (!list.ok) throw new Error(`List articles: ${list.status}`);
const articles = await list.json();
let trimmed = 0;
for (const a of articles) {
  if (a.meta_description && a.meta_description.length > 160) {
    let meta = a.meta_description.slice(0, 157);
    meta = meta.slice(0, meta.lastIndexOf(" ")).replace(/[.,;:]$/, "") + ".";
    const res = await fetch(`${url}/rest/v1/articles?slug=eq.${a.slug}`, {
      method: "PATCH", headers: { ...headers, Prefer: "return=minimal" },
      body: JSON.stringify({ meta_description: meta, updated_at: now }),
    });
    if (!res.ok) throw new Error(`Meta ${a.slug}: ${res.status}`);
    trimmed++;
  }
}
console.log(`DONE inserted=${inserted} updated=${updated} meta_trimmed=${trimmed}`);
