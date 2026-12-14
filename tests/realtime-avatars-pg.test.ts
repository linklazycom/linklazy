import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { latestCreatedAt, mergeMessages, parsePollCursor, type ChatMessage } from "@/lib/chat/messages";
import { localAvatarFilename, parseAvatarFilename, sniffAvatar, stripAvatarMetadata } from "@/lib/uploads/avatar-rules";

const m = (id: string, t: string): ChatMessage =>
  ({ id, sender_id: "u1", body: id, was_filtered: false, created_at: t });

test("poll merge dedupes the inclusive cursor and keeps order", () => {
  const a = m("a", "2026-12-14T10:00:00.000Z"), b = m("b", "2026-12-14T10:00:01.000Z");
  const c = m("c", "2026-12-14T10:00:01.000Z"); // same timestamp as b
  assert.deepEqual(mergeMessages([a, b], [b, c]).map((x) => x.id), ["a", "b", "c"]);
  const same = [a, b];
  assert.equal(mergeMessages(same, [b]), same); // no change, no re-render
  assert.equal(mergeMessages(same, []), same);
  assert.equal(latestCreatedAt([a, b]), b.created_at);
  assert.equal(latestCreatedAt([]), null);
});

test("poll cursor: valid ISO only, anything else means full history", () => {
  assert.equal(parsePollCursor("2026-12-14T10:00:00.000Z")?.toISOString(), "2026-12-14T10:00:00.000Z");
  for (const bad of [null, "", "junk", "x".repeat(100)]) assert.equal(parsePollCursor(bad), null);
});

test("avatar type by magic bytes: PNG/JPEG/WebP only, no SVG/HTML/GIF", () => {
  assert.equal(sniffAvatar(new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1]))?.ext, "png");
  assert.equal(sniffAvatar(new Uint8Array([0xff,0xd8,0xff,0xe0]))?.ext, "jpg");
  assert.equal(sniffAvatar(new TextEncoder().encode("RIFFxxxxWEBPVP8 "))?.ext, "webp");
  for (const bad of ["<svg onload=alert(1)>", "<html>", "GIF89a", "RIFFxxxxWAVE", ""])
    assert.equal(sniffAvatar(new TextEncoder().encode(bad)), null, bad);
});

test("avatar filenames: exact uuid shape, traversal and SVG refused", () => {
  const id = "123e4567-e89b-42d3-a456-426614174000";
  assert.equal(parseAvatarFilename(`${id}.png`)?.contentType, "image/png");
  for (const bad of [`${id}.svg`, `../${id}.png`, `${id}.png/..`, "..%2f..%2fetc", "avatar.png",
                     `${id}.PNG`, `${id}.png?v=1`, `/etc/passwd`, `${id}`])
    assert.equal(parseAvatarFilename(bad), null, bad);
  assert.equal(localAvatarFilename(`/api/avatars/${id}.webp`), `${id}.webp`);
  assert.equal(localAvatarFilename("https://x.supabase.co/storage/v1/object/public/avatars/u/avatar.png?v=1"), null);
  assert.equal(localAvatarFilename(null), null);
});

test("Batch F sources: no Supabase client, parties-only chat, published-only OG", () => {
  const read = (p: string) => readFileSync(p, "utf8");
  const files = [
    "components/inquiries/inquiry-chat-window.tsx", "components/orders/chat-window.tsx",
    "components/layout/notification-bell.tsx", "components/profile/avatar-upload.tsx",
    "components/chat/use-polled-messages.ts", "app/api/notifications/route.ts",
    "app/api/profile/avatar/route.ts", "app/api/avatars/[file]/route.ts",
    "app/(marketing)/case-studies/[slug]/opengraph-image.tsx", "app/blog/[slug]/opengraph-image.tsx",
    "lib/db/chat.ts",
  ];
  for (const f of files) assert.doesNotMatch(read(f), /lib\/supabase|\.channel\(|postgres_changes|storage\.from/, f);
  const chat = read("lib/db/chat.ts");
  assert.match(chat, /buyerId !== userId && order\.sellerId !== userId/);
  assert.match(chat, /buyerId !== userId && inquiry\.sellerId !== userId/);
  assert.doesNotMatch(chat, /originalBody:/); // unfiltered body never selected
  assert.match(read("app/blog/[slug]/opengraph-image.tsx"), /status, "published"/);
  assert.match(read("app/(marketing)/case-studies/[slug]/opengraph-image.tsx"), /published, true/);
  assert.match(read("app/api/profile/avatar/route.ts"), /eq\(profiles\.id, user\.id\)/);
});

test("avatar metadata stripped: JPEG EXIF, PNG text, WebP EXIF; malformed refused", () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  // JPEG: SOI, APP1 "Exif..GPS", SOS + scan
  const jpg = new Uint8Array([0xff,0xd8, 0xff,0xe1,0,10,...enc("ExifGPS!"), 0xff,0xda,0,4,1,2, 9,9,0xff,0xd9]);
  const cleanJpg = stripAvatarMetadata(jpg, sniffAvatar(jpg)!)!;
  assert.doesNotMatch(new TextDecoder().decode(cleanJpg), /GPS/);
  assert.equal(cleanJpg[2], 0xff); assert.equal(cleanJpg[3], 0xda);
  assert.equal(stripAvatarMetadata(new Uint8Array([0xff,0xd8,0xff,0xe1,0,99]), sniffAvatar(jpg)!), null);
  // PNG: sig, tEXt chunk, IEND
  const chunk = (t: string, d: Uint8Array) => new Uint8Array([0,0,0,d.length, ...enc(t), ...d, 0,0,0,0]);
  const png = new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a, ...chunk("tEXt", enc("GPS=1")), ...chunk("IEND", new Uint8Array())]);
  const cleanPng = stripAvatarMetadata(png, sniffAvatar(png)!)!;
  assert.doesNotMatch(new TextDecoder().decode(cleanPng), /GPS/);
  assert.match(new TextDecoder().decode(cleanPng), /IEND/);
  // WebP: RIFF, VP8 chunk, EXIF chunk
  const riff = (t: string, d: Uint8Array) => new Uint8Array([...enc(t), d.length,0,0,0, ...d, ...(d.length%2?[0]:[])]);
  const body = new Uint8Array([...riff("VP8 ", enc("pix!")), ...riff("EXIF", enc("GPS=1!"))]);
  const webp = new Uint8Array([...enc("RIFF"), 4+body.length,0,0,0, ...enc("WEBP"), ...body]);
  const cleanWebp = stripAvatarMetadata(webp, sniffAvatar(webp)!)!;
  assert.doesNotMatch(new TextDecoder().decode(cleanWebp), /GPS/);
  assert.equal(cleanWebp[4], cleanWebp.length - 8); // RIFF size rewritten
});
