// ふたりの近くリスト：Googleマップの共有リンクから「名前」と「座標」を取り出す Cloudflare Worker
// 使い方: GET https://<worker>.workers.dev/?url=<Googleマップのリンク>  → {name, lat, lng, approx, address, url}
//         GET https://<worker>.workers.dev/?q=<地名・駅名・住所>         → {results:[{title, lat, lng}]}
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
// 共有リンクの名前は「〒190-8518 東京都立川市緑町１０−３ 国立極地研究所 …」のように住所付きのことがある
function splitNameAddr(n) {
  if (!n) return { name: n, addr: null };
  const s = n.trim();
  let m = s.match(/^〒?\s*\d{3}-?\d{4}\s+(\S+)\s+(.+)$/);
  if (m) return { name: m[2].trim(), addr: m[1] };
  m = s.match(/^((?:\S{2,3}[都道府県])\S+)\s+(.+)$/);
  if (m) return { name: m[2].trim(), addr: m[1] };
  return { name: s, addr: null };
}
const normalizeAddr = a => a
  .replace(/[０-９Ａ-Ｚａ-ｚ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
  .replace(/[−－―‐ー](?=\d)/g, "-").replace(/(\d)[−－―‐ー]/g, "$1-");
// 国土地理院の住所検索API（キー不要）で住所から座標を出す
async function geocodeGSI(addr) {
  const r = await fetch("https://msearch.gsi.go.jp/address-search/AddressSearch?q=" + encodeURIComponent(normalizeAddr(addr)));
  if (!r.ok) return null;
  const a = await r.json();
  const g = Array.isArray(a) && a[0] && a[0].geometry && a[0].geometry.coordinates;
  return g ? { lat: +g[1], lng: +g[0] } : null;
}
// 地名・駅名・住所の検索（OpenStreetMap Nominatim ＋ 国土地理院）
async function searchPlaces(q) {
  const out = [];
  const add = (title, lat, lng) => {
    if (!isFinite(lat) || !isFinite(lng)) return;
    if (out.some(o => o.title === title || (Math.abs(o.lat - lat) < 0.0005 && Math.abs(o.lng - lng) < 0.0005))) return;
    out.push({ title, lat, lng });
  };
  const [osm, gsi] = await Promise.allSettled([
    fetch("https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&countrycodes=jp&accept-language=ja&q=" + encodeURIComponent(q),
      { headers: { "User-Agent": "futari-nearby/1.0 (https://kj-physical.github.io/nearby/)" } }).then(r => r.ok ? r.json() : []),
    fetch("https://msearch.gsi.go.jp/address-search/AddressSearch?q=" + encodeURIComponent(normalizeAddr(q))).then(r => r.ok ? r.json() : []),
  ]);
  for (const x of (osm.status === "fulfilled" && Array.isArray(osm.value) ? osm.value : [])) {
    const parts = String(x.display_name || "").split(",").map(t => t.trim());
    add(parts.slice(0, 3).join(" ・ "), +x.lat, +x.lon);
  }
  for (const x of (gsi.status === "fulfilled" && Array.isArray(gsi.value) ? gsi.value.slice(0, 5) : [])) {
    const g = x.geometry && x.geometry.coordinates;
    if (g) add(String(x.properties && x.properties.title || q), +g[1], +g[0]);
  }
  return out.slice(0, 6);
}
const unescapeHtml = s => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

export default {
  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (request.method !== "GET") return json({ error: "method" }, 405, origin);

    const params = new URL(request.url).searchParams;
    const q = params.get("q");
    if (q) {
      if (q.length > 100) return json({ error: "長すぎます" }, 400, origin);
      try { return json({ results: await searchPlaces(q) }, 200, origin); }
      catch (e) { return json({ error: "検索に失敗しました" }, 502, origin); }
    }
    const target = params.get("url");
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

    // 3) それでも座標がなければ、名前に付いている住所から推定する
    let approx = false;
    const sp = splitNameAddr(name);
    name = sp.name || name;
    if (!c && sp.addr) {
      try { c = await geocodeGSI(sp.addr); approx = !!c; } catch (e) {}
    }

    const out = new URL(cur.toString());
    return json({ name, lat: c ? c.lat : null, lng: c ? c.lng : null, approx, address: sp.addr ? normalizeAddr(sp.addr) : null, url: out.pathname.startsWith("/sorry") ? u.toString() : out.toString() }, 200, origin);
  },
};
