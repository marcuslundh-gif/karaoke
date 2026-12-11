// Karaoke-server (Cloudflare Worker).
// Varför en server: YouTube-nyckeln får inte finnas i appen, och search.list har bara 100 anrop/dygn,
// så sökningar cachas här i KV och delas mellan alla enheter.
//
// Vägar:
//   GET  /sok?q=<låt>         karaokeversioner, bästa först
//   GET  /rum/<kod>?rev=N     sällskapets kö och personer (svarar {same:true} om inget ändrats sedan rev N)
//   POST /rum/<kod>/ko        ändra kön: {op:"add"|"front", item, who} | {op:"remove"|"up"|"next", qid}
//   POST /rum/<kod>/personer  {op:"add"|"remove", name}
//   GET  /rum/<kod>/fav/<namn>   en persons favoriter
//   POST /rum/<kod>/fav/<namn>   {item} växlar favorit av/på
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

/* ---------- Sällskap (Durable Object) ----------
   Ett objekt per sällskapskod. Allt för sällskapet ligger på ett ställe och varje anrop körs i tur och ordning,
   så fem mobiler som lägger till samtidigt tappar inga låtar (KV kan ta 60 s att synka och tål 1 skrivning/s per nyckel). */
const MAX_QUEUE = 100, MAX_PEOPLE = 20, MAX_FAV = 300;
const cleanName = s => String(s || "").replace(/[<>]/g, "").trim().slice(0, 14);
const cleanItem = v => v && /^[A-Za-z0-9_-]{11}$/.test(v.id) ? {
  id: v.id, title: String(v.title || "").slice(0, 200), channel: String(v.channel || "").slice(0, 100),
  thumb: /^https:\/\/i\.ytimg\.com\//.test(v.thumb) ? String(v.thumb).slice(0, 200) : "", good: !!v.good,
} : null;

export class Room {
  constructor(ctx) { this.st = ctx.storage; }

  async state() {
    const [queue, people, rev] = await Promise.all([this.st.get("queue"), this.st.get("people"), this.st.get("rev")]);
    return { queue: queue || [], people: people || [], rev: rev || 0 };
  }
  async save(s) { s.rev++; await this.st.put({ queue: s.queue, people: s.people, rev: s.rev }); return s; }

  async fetch(req) {
    const url = new URL(req.url), parts = url.pathname.split("/").filter(Boolean); // ["rum", kod, ...]
    const out = o => new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json" } });
    const bad = msg => new Response(JSON.stringify({ ok: false, error: msg }), { status: 400, headers: { "Content-Type": "application/json" } });
    let body = {};
    if (req.method === "POST") { try { body = JSON.parse((await req.text()).slice(0, 20000)); } catch { return bad("bad json"); } }
    const s = await this.state();

    if (parts.length === 2) {                       // GET /rum/<kod>
      if (url.searchParams.has("rev") && +url.searchParams.get("rev") === s.rev) return out({ ok: true, same: true, rev: s.rev });
      return out({ ok: true, ...s });
    }

    if (parts[2] === "ko" && req.method === "POST") {
      const i = s.queue.findIndex(q => q.qid === body.qid);
      if (body.op === "add" || body.op === "front") {
        const item = cleanItem(body.item); if (!item) return bad("bad item");
        if (s.queue.length >= MAX_QUEUE) return bad("full");
        const entry = { ...item, qid: crypto.randomUUID().slice(0, 8), who: cleanName(body.who) };
        body.op === "add" ? s.queue.push(entry) : s.queue.unshift(entry);
      } else if (body.op === "remove" || body.op === "next") {
        // "next" tar bara bort låten om den fortfarande ligger först, så två tryck på Nästa hoppar inte över två låtar.
        if (i >= 0 && (body.op === "remove" || i === 0)) s.queue.splice(i, 1);
      } else if (body.op === "up") {
        if (i > 0) [s.queue[i - 1], s.queue[i]] = [s.queue[i], s.queue[i - 1]];
      } else return bad("bad op");
      return out({ ok: true, ...(await this.save(s)) });
    }

    if (parts[2] === "personer" && req.method === "POST") {
      const name = cleanName(body.name); if (!name) return bad("bad name");
      const has = s.people.some(p => p.toLowerCase() === name.toLowerCase());
      if (body.op === "add" && !has) { if (s.people.length >= MAX_PEOPLE) return bad("full"); s.people.push(name); }
      if (body.op === "remove") s.people = s.people.filter(p => p.toLowerCase() !== name.toLowerCase());
      return out({ ok: true, ...(await this.save(s)) });
    }

    if (parts[2] === "fav" && parts[3]) {
      const key = "fav:" + cleanName(decodeURIComponent(parts[3])).toLowerCase();
      let list = (await this.st.get(key)) || [];
      if (req.method === "POST") {
        const item = cleanItem(body.item); if (!item) return bad("bad item");
        const had = list.some(v => v.id === item.id);
        list = had ? list.filter(v => v.id !== item.id) : [item, ...list].slice(0, MAX_FAV);
        await this.st.put(key, list);
      }
      return out({ ok: true, items: list });
    }
    return bad("unknown");
  }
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

    const room = url.pathname.match(/^\/rum\/([^/]+)/);
    if (room) {
      const code = decodeURIComponent(room[1]).toLowerCase();
      if (!/^[a-z0-9-]{6,40}$/.test(code)) return json({ ok: false, error: "bad code" }, 400);
      const r = await env.ROOM.get(env.ROOM.idFromName(code)).fetch(req);
      return new Response(r.body, { status: r.status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    }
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
