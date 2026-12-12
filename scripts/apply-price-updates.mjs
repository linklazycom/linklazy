import { readFileSync } from "node:fs";
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error("Missing Supabase env");
const updates = JSON.parse(readFileSync("scripts/price-updates-2026-12-12.json", "utf8"));
let done = 0;
for (const u of updates) {
  const res = await fetch(`${url}/rest/v1/sites?id=eq.${u.id}&status=eq.approved`, {
    method: "PATCH",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ price_amount: u.price_amount, updated_at: new Date().toISOString() }),
  });
  if (!res.ok) throw new Error(`Update failed for ${u.id}: ${res.status} ${await res.text()}`);
  done++;
  if (done % 200 === 0) console.log(`updated ${done}/${updates.length}`);
}
// Floor for any remaining approved paid listing below $25 (3125 BDT @125)
const floor = await fetch(`${url}/rest/v1/sites?status=eq.approved&accepts_paid=eq.true&price_amount=lt.3125`, {
  method: "PATCH",
  headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Prefer: "return=representation" },
  body: JSON.stringify({ price_amount: 3125, updated_at: new Date().toISOString() }),
});
if (!floor.ok) throw new Error(`Floor update failed: ${floor.status} ${await floor.text()}`);
const floored = await floor.json();
console.log(`DONE updated=${done} floored=${floored.length}`);
