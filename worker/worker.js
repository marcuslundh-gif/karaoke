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
//   POST /rum/<kod>/installningar {fair}   rättvis turordning av/på
//   POST /rum/<kod>/rost      {op:"start",qid} | {op:"cast",dev,n} | {op:"end"}   publikens stjärnor
//   GET/POST /rum/<kod>/foto/<namn>   personens bild (JPEG 256 px, bara under hemlig kod)
//   POST /rum/<kod>/inspo     {op:"play",item} | {op:"stop"}   inspiration när kön är tom (3 senaste)
//   GET  /rum/<kod>/pool      allas favoriter + senast sjungna, att slumpa inspiration ur
//   POST /rum/<ny kod>/flytta {from}  flytta personer, kö och favoriter till en ny hemlig kod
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
const MAX_QUEUE = 100, MAX_PEOPLE = 20, MAX_FAV = 300, MAX_HISTORY = 30, MAX_INSPO = 3, MAX_PHOTO = 150000, VOTE_SECONDS = 20;
// Koden som står i appens öppna källkod. Där sparas inga bilder, eftersom vem som helst kan läsa koden.
const PUBLIC_CODES = ["lundh-karaoke-4b7e21"];
const cleanName = s => String(s || "").replace(/[<>]/g, "").trim().slice(0, 14);
const cleanItem = v => v && /^[A-Za-z0-9_-]{11}$/.test(v.id) ? {
  id: v.id, title: String(v.title || "").slice(0, 200), channel: String(v.channel || "").slice(0, 100),
  thumb: /^https:\/\/i\.ytimg\.com\//.test(v.thumb) ? String(v.thumb).slice(0, 200) : "", good: !!v.good,
} : null;
const singerKey = who => (who || "alla").toLowerCase();

// Rättvis turordning: den nya låten hamnar efter sista låten i samma "varv".
// Varv = hur många låtar sångaren redan har före i kön. Första låten (den som spelas) flyttas aldrig.
function fairIndex(queue, who) {
  const key = singerKey(who), seen = {};
  const round = queue.map(q => { const k = singerKey(q.who); seen[k] = (seen[k] || 0) + 1; return seen[k] - 1; });
  const mine = seen[key] || 0;
  let at = queue.length;
  for (let i = queue.length - 1; i >= 1; i--) { if (round[i] <= mine) { at = i + 1; break; } at = i; }
  return Math.max(1, Math.min(at, queue.length));
}

export class Room {
  constructor(ctx) { this.st = ctx.storage; }

  async state() {
    const m = await this.st.get(["queue", "people", "rev", "settings", "vote", "photos", "inspo"]);
    return { queue: m.get("queue") || [], people: m.get("people") || [], rev: m.get("rev") || 0,
      settings: { fair: true, ...(m.get("settings") || {}) }, vote: m.get("vote") || null, photos: m.get("photos") || {},
      inspo: m.get("inspo") || { list: [], now: null } };
  }
  async save(s) {
    s.rev++;
    await this.st.put({ queue: s.queue, people: s.people, rev: s.rev, settings: s.settings, vote: s.vote, photos: s.photos, inspo: s.inspo });
    return s;
  }
  // Röstningen skickas med hur många sekunder som återstår, så att enheternas klockor inte spelar roll.
  view(s) {
    const v = s.vote && { ...s.vote, left: Math.max(0, Math.round((s.vote.until - Date.now()) / 1000)), count: Object.keys(s.vote.votes || {}).length };
    if (v) { const n = Object.values(v.votes || {}); v.avg = n.length ? n.reduce((a, b) => a + b, 0) / n.length : 0; delete v.votes; }
    return { ok: true, queue: s.queue, people: s.people, rev: s.rev, settings: s.settings, vote: v, photos: s.photos, inspo: s.inspo };
  }

  async fetch(req) {
    const url = new URL(req.url), parts = url.pathname.split("/").filter(Boolean); // ["rum", kod, ...]
    const code = decodeURIComponent(parts[1] || "").toLowerCase();
    const out = o => new Response(JSON.stringify(o), { headers: { "Content-Type": "application/json" } });
    const bad = msg => new Response(JSON.stringify({ ok: false, error: msg }), { status: 400, headers: { "Content-Type": "application/json" } });
    let body = {};
    if (req.method === "POST") { try { body = JSON.parse((await req.text()).slice(0, 250000)); } catch { return bad("bad json"); } }
    const s = await this.state();
    const what = parts[2];

    if (!what) {                                     // GET /rum/<kod>
      // Under röstning skickas alltid fullt läge, så att nedräkningen syns.
      if (!s.vote && url.searchParams.has("rev") && +url.searchParams.get("rev") === s.rev) return out({ ok: true, same: true, rev: s.rev });
      return out(this.view(s));
    }

    if (what === "ko" && req.method === "POST") {
      const i = s.queue.findIndex(q => q.qid === body.qid);
      if (body.op === "add" || body.op === "front") {
        const item = cleanItem(body.item); if (!item) return bad("bad item");
        if (s.queue.length >= MAX_QUEUE) return bad("full");
        const entry = { ...item, qid: crypto.randomUUID().slice(0, 8), who: cleanName(body.who) };
        if (body.op === "front") s.queue.unshift(entry);
        else s.queue.splice(s.settings.fair ? fairIndex(s.queue, entry.who) : s.queue.length, 0, entry);
      } else if (body.op === "remove" || body.op === "next") {
        // "next" tar bara bort låten om den fortfarande ligger först, så två tryck på Nästa hoppar inte över två låtar.
        if (i >= 0 && (body.op === "remove" || i === 0)) {
          const [gone] = s.queue.splice(i, 1);
          // Sjungna låtar sparas som historik; de blir inspiration när kön är tom.
          if (body.op === "next") {
            const hist = ((await this.st.get("historik")) || []).filter(h => h.id !== gone.id);
            await this.st.put("historik", [cleanItem(gone), ...hist].slice(0, MAX_HISTORY));
          }
        }
      } else if (body.op === "up") {
        if (i > 0) [s.queue[i - 1], s.queue[i]] = [s.queue[i], s.queue[i - 1]];
      } else return bad("bad op");
      return out(this.view(await this.save(s)));
    }

    if (what === "personer" && req.method === "POST") {
      const name = cleanName(body.name); if (!name) return bad("bad name");
      const has = s.people.some(p => p.toLowerCase() === name.toLowerCase());
      if (body.op === "add" && !has) { if (s.people.length >= MAX_PEOPLE) return bad("full"); s.people.push(name); }
      if (body.op === "remove") {
        s.people = s.people.filter(p => p.toLowerCase() !== name.toLowerCase());
        delete s.photos[name.toLowerCase()]; await this.st.delete("foto:" + name.toLowerCase());
      }
      return out(this.view(await this.save(s)));
    }

    // Inspiration: när kön är tom spelar scenen slumpade låtar. De 3 senaste visas på mobilerna med "Sjung låten".
    if (what === "inspo" && req.method === "POST") {
      if (body.op === "play") {
        const item = cleanItem(body.item); if (!item) return bad("bad item");
        s.inspo = { list: [item, ...s.inspo.list.filter(v => v.id !== item.id)].slice(0, MAX_INSPO), now: item.id };
      } else if (body.op === "stop") s.inspo = { ...s.inspo, now: null };
      else return bad("bad op");
      return out(this.view(await this.save(s)));
    }
    // Låtar att slumpa inspiration ur: allas favoriter och de senast sjungna.
    if (what === "pool") {
      const seen = new Set(), items = [];
      const add = list => { for (const v of list || []) if (v && !seen.has(v.id)) { seen.add(v.id); items.push(v); } };
      for (const p of s.people) add(await this.st.get("fav:" + p.toLowerCase()));
      add(await this.st.get("historik"));
      return out({ ok: true, items });
    }

    if (what === "installningar" && req.method === "POST") {
      if (typeof body.fair === "boolean") s.settings.fair = body.fair;
      return out(this.view(await this.save(s)));
    }

    // Publikens stjärnor: scenen öppnar en röstning när en låt är slut, alla enheter kan ge 1–3 stjärnor en gång.
    if (what === "rost" && req.method === "POST") {
      if (body.op === "start") {
        const item = s.queue.find(q => q.qid === body.qid) || cleanItem(body.item);
        if (!item) return bad("bad item");
        s.vote = { qid: body.qid, title: item.title, who: cleanName(item.who || body.who), until: Date.now() + VOTE_SECONDS * 1000, votes: {} };
      } else if (body.op === "cast") {
        const n = Math.round(+body.n), dev = String(body.dev || "").slice(0, 40);
        if (!s.vote || Date.now() > s.vote.until || !dev || !(n >= 1 && n <= 3)) return bad("closed");
        s.vote.votes[dev] = n;
      } else if (body.op === "end") s.vote = null;
      else return bad("bad op");
      return out(this.view(await this.save(s)));
    }

    // Bilder: en liten JPEG per person (appen skalar ner till 256 px). Visas för alla som har sällskapets kod.
    if (what === "foto" && parts[3]) {
      const key = cleanName(decodeURIComponent(parts[3])).toLowerCase();
      if (req.method === "GET") {
        const data = await this.st.get("foto:" + key);
        if (!data) return new Response("not found", { status: 404 });
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return new Response(bytes, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" } });
      }
      if (PUBLIC_CODES.includes(code)) return bad("public code");
      if (!s.people.some(p => p.toLowerCase() === key)) return bad("unknown person");
      if (body.data === null) { await this.st.delete("foto:" + key); delete s.photos[key]; }
      else {
        const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data || ""));
        if (!m || m[1].length > MAX_PHOTO) return bad("bad photo");
        await this.st.put("foto:" + key, m[1]); s.photos[key] = Date.now();
      }
      return out(this.view(await this.save(s)));
    }

    if (what === "fav" && parts[3]) {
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

    // Flytt till en ny, hemlig kod: personer och favoriter (inte bilder) kopieras från den gamla koden.
    // Anropas bara internt av Workern, se "flytta" nedan.
    if (what === "export" && req.method === "POST") {
      const favs = {};
      for (const p of s.people) favs[p.toLowerCase()] = (await this.st.get("fav:" + p.toLowerCase())) || [];
      return out({ ok: true, people: s.people, queue: s.queue, settings: s.settings, favs });
    }
    if (what === "import" && req.method === "POST") {
      if (s.people.length || s.queue.length) return bad("not empty");
      s.people = (body.people || []).map(cleanName).filter(Boolean).slice(0, MAX_PEOPLE);
      s.queue = (body.queue || []).slice(0, MAX_QUEUE).map(q => { const it = cleanItem(q); return it && { ...it, qid: String(q.qid || "").slice(0, 8), who: cleanName(q.who) }; }).filter(Boolean);
      s.settings = { ...s.settings, ...(body.settings || {}) };
      for (const [k, list] of Object.entries(body.favs || {})) await this.st.put("fav:" + cleanName(k).toLowerCase(), (list || []).map(cleanItem).filter(Boolean).slice(0, MAX_FAV));
      return out(this.view(await this.save(s)));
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
      const stub = name => env.ROOM.get(env.ROOM.idFromName(name));
      const what = url.pathname.split("/")[3] || "";
      if (what === "export" || what === "import") return json({ ok: false }, 404);   // bara för flytt, nedan
      // POST /rum/<ny kod>/flytta {from}: kopiera personer, kö och favoriter från den gamla koden till en ny, tom kod.
      if (what === "flytta" && req.method === "POST") {
        let from; try { from = String((await req.json()).from || "").toLowerCase(); } catch {}
        if (!/^[a-z0-9-]{6,40}$/.test(from || "") || from === code) return json({ ok: false, error: "bad from" }, 400);
        const post = (name, path, body) => stub(name).fetch(new Request(`https://do/rum/${name}/${path}`, { method: "POST", body: JSON.stringify(body) }));
        const exp = await (await post(from, "export", {})).json();
        const r = await post(code, "import", exp);
        return new Response(r.body, { status: r.status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
      }
      const r = await stub(code).fetch(req);
      return new Response(r.body, { status: r.status, headers: { ...cors, "Content-Type": r.headers.get("Content-Type") || "application/json; charset=utf-8", "Cache-Control": r.headers.get("Cache-Control") || "no-store" } });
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
