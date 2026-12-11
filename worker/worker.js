// Karaoke-server (Cloudflare Worker).
// Varför en server: YouTube-nyckeln får inte finnas i appen, och search.list har bara 100 anrop/dygn,
// så sökningar cachas här i KV och delas mellan alla enheter.
//
// Vägar:
//   GET  /sok?q=<låt>         karaokeversioner, bästa först
//   GET  /fav/<kod>           familjens favoriter
//   POST /fav/<kod>           spara favoriter (hela listan, med tidsstämplar så att två enheter kan slås ihop)
//   POST /trasig/<videoId>    appen rapporterar en video som inte gick att spela (fel 101/150 m.fl.)

const DAY = 86400;
const CACHE_TTL = 7 * DAY;        // YouTube-villkoren: API-data får sparas högst 30 dygn
const DAILY_LIMIT = 95;           // search.list-potten är 100/dygn; lämna marginal
const ALLOWED_ORIGINS = ["https://marcuslundh-gif.github.io", "http://localhost:8080", "http://127.0.0.1:8080"];

// Kanaler med bra karaokespår (texten inbränd, ingen sång på spåret). Matchas på kanalnamnet.
// Ordningen spelar roll: tidigare i listan = högre upp i resultaten.
// Test 2026-12-11 från en https-sida: Musisi Karaoke, EdKara och Sing Karaoke gick att spela inbäddade,
// medan Sing King gav fel 150 (inbäddning blockerad). Därför ligger Sing King sist.
const GOOD_CHANNELS = [
  "musisi karaoke", "edkara", "sing karaoke", "karafun", "stingray karaoke", "karaoke version", "zoom karaoke",
  "the karaoke channel", "sing2piano", "cc karaoke", "atomic karaoke", "karaoke sverige", "sing king",
];
const GOOD_WORDS = ["karaoke", "instrumental", "lyrics", "sing along", "singalong", "med text"];
const BAD_WORDS = ["reaction", "tutorial", "lesson", "live", "cover by", "vocal only", "acapella", "a cappella", "shorts", "#shorts", "dance"];

const decode = s => String(s || "")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const norm = s => String(s || "").toLowerCase().normalize("NFC").replace(/\s+/g, " ").trim();

function score(item, qWords) {
  const title = norm(item.title), ch = norm(item.channel);
  let s = 0;
  const ci = GOOD_CHANNELS.findIndex(c => ch.includes(c));
  if (ci >= 0) s += 50 - ci;                                  // kända karaokekanaler först
  if (/karaoke/.test(ch)) s += 15;                            // okända kanaler med "karaoke" i namnet
  if (/ - topic$/.test(ch)) s -= 40;                          // YouTubes autokanaler: stillbild utan text att sjunga efter
  for (const w of GOOD_WORDS) if (title.includes(w)) s += 6;
  for (const w of BAD_WORDS) if (title.includes(w)) s -= 25;
  const hits = qWords.filter(w => title.includes(w)).length;  // låtens namn ska finnas i titeln
  s += qWords.length ? 20 * hits / qWords.length : 0;
  return s;
}

async function youtubeSearch(q, env) {
  const p = new URLSearchParams({
    part: "snippet", type: "video", maxResults: "25", safeSearch: "strict",
    videoEmbeddable: "true", videoSyndicated: "true", q: q + " karaoke", key: env.YT_KEY,
  });
  const r = await fetch("https://www.googleapis.com/youtube/v3/search?" + p);
  if (!r.ok) {
    const body = await r.text();
    const quota = r.status === 403 && /quota/i.test(body);
    throw Object.assign(new Error("youtube " + r.status), { quota });
  }
  const j = await r.json();
  return (j.items || []).filter(it => it.id && it.id.videoId).map(it => {
    const sn = it.snippet || {}, th = sn.thumbnails || {};
    return {
      id: it.id.videoId,
      title: decode(sn.title),
      channel: decode(sn.channelTitle),
      thumb: (th.high || th.medium || th.default || {}).url || "",
    };
  });
}

async function search(q, env, json) {
  const key = "s:" + norm(q);
  const bad = (await env.KV.get("trasiga", "json")) || {};
  const clean = list => list.filter(v => !bad[v.id]);

  const cached = await env.KV.get(key, "json");
  if (cached) return json({ ok: true, cached: true, items: clean(cached) });

  if (!env.YT_KEY) return json({ ok: false, error: "nokey" }, 503);

  // Egen räknare så att vi stannar innan Google säger nej (dygnet nollställs vid midnatt Pacific Time).
  const today = new Date(Date.now() - 8 * 3600e3).toISOString().slice(0, 10);
  const used = +(await env.KV.get("kvot:" + today)) || 0;
  if (used >= DAILY_LIMIT) return json({ ok: false, error: "quota" }, 429);
  await env.KV.put("kvot:" + today, String(used + 1), { expirationTtl: 2 * DAY });

  let items;
  try { items = await youtubeSearch(q, env); }
  catch (e) { return json({ ok: false, error: e.quota ? "quota" : "youtube" }, 502); }

  const qWords = norm(q).split(" ").filter(w => w.length > 1);
  items.forEach(v => { v.score = score(v, qWords); v.good = GOOD_CHANNELS.some(c => norm(v.channel).includes(c)); });
  items = items.filter(v => v.score > -10).sort((a, b) => b.score - a.score).slice(0, 15);
  await env.KV.put(key, JSON.stringify(items), { expirationTtl: CACHE_TTL });
  return json({ ok: true, cached: false, items: clean(items) });
}

// Favoriter: { items: { <videoId>: { title, channel, thumb, t, del? } } }. Senaste tidsstämpeln per video vinner,
// så en borttagning på iPaden och ett tillägg i Safari krockar inte.
function mergeFav(a, b) {
  const out = { ...((a && a.items) || {}) };
  for (const [id, v] of Object.entries((b && b.items) || {})) if (!out[id] || (v.t || 0) > (out[id].t || 0)) out[id] = v;
  return { items: out };
}

async function favorites(req, env, code, json) {
  if (!/^[a-z0-9-]{6,40}$/.test(code)) return json({ ok: false, error: "bad code" }, 400);
  const key = "fav:" + code, stored = await env.KV.get(key, "json");
  if (req.method === "GET") return json({ ok: true, doc: stored || { items: {} } });
  if (req.method !== "POST") return json({ ok: false }, 405);
  const body = await req.text();
  if (body.length > 200000) return json({ ok: false, error: "too big" }, 413);
  let doc; try { doc = JSON.parse(body); } catch { return json({ ok: false, error: "bad json" }, 400); }
  const merged = mergeFav(stored, doc);
  await env.KV.put(key, JSON.stringify(merged));
  return json({ ok: true, doc: merged });
}

async function reportBroken(env, id, json) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return json({ ok: false }, 400);
  const bad = (await env.KV.get("trasiga", "json")) || {};
  bad[id] = Date.now();
  await env.KV.put("trasiga", JSON.stringify(bad));
  return json({ ok: true });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!env.KV) return json({ ok: false, error: "no storage" }, 500);

    const fav = url.pathname.match(/^\/fav\/([^/]+)\/?$/);
    if (fav) return favorites(req, env, decodeURIComponent(fav[1]).toLowerCase(), json);
    const broken = url.pathname.match(/^\/trasig\/([^/]+)\/?$/);
    if (broken && req.method === "POST") return reportBroken(env, broken[1], json);
    if (url.pathname === "/sok") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
      if (!q) return json({ ok: false, error: "empty" }, 400);
      return search(q, env, json);
    }
    return json({ ok: true, hello: "karaoke", key: !!env.YT_KEY });
  },
};
