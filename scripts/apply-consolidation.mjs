const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error("Missing Supabase env");
const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
const losers = ["guest-posting-vs-link-exchange", "dofollow-vs-nofollow-backlinks-explained"];
const linkMap = {
  "/blog/guest-posting-vs-link-exchange": "/blog/link-exchange-vs-guest-posting",
  "/blog/dofollow-vs-nofollow-backlinks-explained": "/blog/dofollow-vs-nofollow-backlinks",
};
for (const slug of losers) {
  const res = await fetch(`${url}/rest/v1/articles?slug=eq.${slug}`, {
    method: "PATCH", headers: { ...headers, Prefer: "return=minimal" },
    body: JSON.stringify({ status: "draft", updated_at: new Date().toISOString() }),
  });
  if (!res.ok) throw new Error(`Unpublish ${slug}: ${res.status} ${await res.text()}`);
}
const list = await fetch(`${url}/rest/v1/articles?select=slug,content&status=eq.published&limit=500`, { headers });
if (!list.ok) throw new Error(`List: ${list.status}`);
let relinked = 0;
for (const a of await list.json()) {
  if (!a.content) continue;
  let content = a.content;
  for (const [from, to] of Object.entries(linkMap)) content = content.split(from).join(to);
  if (content !== a.content) {
    const res = await fetch(`${url}/rest/v1/articles?slug=eq.${a.slug}`, {
      method: "PATCH", headers: { ...headers, Prefer: "return=minimal" },
      body: JSON.stringify({ content, updated_at: new Date().toISOString() }),
    });
    if (!res.ok) throw new Error(`Relink ${a.slug}: ${res.status}`);
    relinked++;
  }
}
console.log(`DONE unpublished=${losers.length} relinked=${relinked}`);
