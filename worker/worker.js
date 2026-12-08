// ふたりの近くリスト：Googleマップの共有リンクから「名前」と「座標」を取り出す Cloudflare Worker
// 使い方: GET https://<worker>.workers.dev/?url=<Googleマップのリンク>
// 返り値: {name, lat, lng, url}  （取れなかった項目は null）
// Googleマップ以外のURLは受け付けません。

const ALLOW_ORIGINS = ["https://kj-physical.github.io", "http://localhost:8766"];
const OK_HOST = /^(maps\.app\.goo\.gl|goo\.gl|maps\.google\.[a-z.]+|www\.google\.[a-z.]+|google\.[a-z.]+)$/;
const UA_PREVIEW = "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)";

function cors(origin) {
  const o = ALLOW_ORIGINS.includes(origin) ? origin : ALLOW_ORIGINS[0];
  return { "Access-Control-Allow-Origin": o, "Access-Control-Allow-Methods": "GET, OPTIONS", "Vary": "Origin" };
}
function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors(origin) },
  });
}
function isGoogleMaps(u) {
  if (u.protocol !== "https:" || !OK_HOST.test(u.hostname)) return false;
  if (u.hostname === "goo.gl") return u.pathname.startsWith("/maps");
  if (u.hostname.startsWith("www.google.") || u.hostname.startsWith("google.")) return u.pathname.startsWith("/maps");
  return true;
}
function coordsFrom(text) {
  if (!text) return null;
  let s = text;
  try { s = decodeURIComponent(text); } catch (e) {}
  const pats = [
    /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/,
    /[?&](?:q|query|ll|destination)=(-?\d+\.\d+),\s*\+?(-?\d+\.\d+)/,
    /\/search\/(-?\d+\.\d+),\s*\+?(-?\d+\.\d+)/,
    /center=(-?\d+\.\d+)(?:%2C|,)(-?\d+\.\d+)/,
    /markers=(-?\d+\.\d+)(?:%2C|,)(-?\d+\.\d+)/,
  ];
  for (const p of pats) {
    const m = s.match(p);
    if (m) {
      const lat = +m[1], lng = +m[2];
      if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)) return { lat, lng };
    }
  }
  return null;
}
function nameFrom(u) {
  if (!u.pathname.startsWith("/maps") && u.hostname !== "maps.google.com" && !u.hostname.startsWith("maps.google.")) return null;
  const m = u.pathname.match(/\/maps\/place\/([^/]+)/);
  if (m) return decodeURIComponent(m[1].replace(/\+/g, " "));
  const q = u.searchParams.get("q");
  if (q && !/^-?\d+\.\d+,/.test(q)) return q.split(",")[0].trim();
  return null;
}
const unescapeHtml = s => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (request.method !== "GET") return json({ error: "method" }, 405, origin);

    const target = new URL(request.url).searchParams.get("url");
    let u;
    try { u = new URL(target); } catch (e) { return json({ error: "URLが正しくありません" }, 400, origin); }
    if (!isGoogleMaps(u)) return json({ error: "Googleマップのリンクだけ使えます" }, 400, origin);

    // 1) 短縮リンクの転送先をたどり、途中のURLから名前と座標を拾う（最大6回）
    //    Googleはサーバーからのページ本体へのアクセスをブロックすることがあるので、URLだけで済ませるのが基本
    let cur = u, name = nameFrom(u), c = coordsFrom(u.toString()), blocked = false;
    for (let i = 0; i < 6 && !(c && name); i++) {
      const r = await fetch(cur.toString(), { redirect: "manual", headers: { "User-Agent": UA_PREVIEW } });
      const loc = r.headers.get("Location");
      if (!(r.status >= 300 && r.status < 400 && loc)) break;
      const next = new URL(loc, cur);
      if (next.pathname.startsWith("/sorry")) { blocked = true; break; }
      if (!isGoogleMaps(next) && !/(^|\.)google\.[a-z.]+$/.test(next.hostname)) break;
      cur = next;
      name = name || nameFrom(cur);
      c = c || coordsFrom(cur.toString());
    }

    // 2) まだ足りなければ、リンクプレビュー用のページから読む（ブロックされていなければ）
    if ((!c || !name) && !blocked) {
      try {
        const r = await fetch(cur.toString(), { headers: { "User-Agent": UA_PREVIEW, "Accept-Language": "ja" } });
        if (new URL(r.url).pathname.startsWith("/sorry")) throw 0;
        const html = (await r.text()).slice(0, 400000);
        if (!c) {
          const img = html.match(/<meta[^>]+(?:property="og:image"|itemprop="image")[^>]+content="([^"]+)"/);
          c = coordsFrom(img && unescapeHtml(img[1])) || coordsFrom(html.match(/!3d-?\d+\.\d+!4d-?\d+\.\d+/)?.[0]);
        }
        if (!name) {
          const t = html.match(/<meta[^>]+(?:property="og:title"|itemprop="name")[^>]+content="([^"]+)"/);
          if (t) name = unescapeHtml(t[1]).replace(/\s*[-·]\s*Google\s*(マップ|Maps)\s*$/i, "").trim() || null;
        }
      } catch (e) {}
    }

    const out = new URL(cur.toString());
    return json({ name, lat: c ? c.lat : null, lng: c ? c.lng : null, url: out.pathname.startsWith("/sorry") ? u.toString() : out.toString() }, 200, origin);
  },
};
