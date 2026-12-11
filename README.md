# Sjung! – karaoke på iPaden

Karaokeapp för iPad. Den söker karaokeversioner på YouTube och spelar dem i appen. Den har en kö så att flera kan turas om, och favoriterna sparas på servern.
Ljudet går från iPaden till mixern. Appen använder aldrig mikrofonen.

Upplägget är samma som i pianoappen (`pianolararen`).

| Del | Var |
|---|---|
| App | `index.html`, en enda fil utan ramverk. GitHub Pages: https://marcuslundh-gif.github.io/karaoke/ |
| Hemskärm | `manifest.webmanifest`, `sw.js` (startar snabbt), `icon-*.png` |
| Server | `worker/worker.js` (Cloudflare Worker `karaoke-sok`): https://karaoke-sok.peacefulpiano.workers.dev |
| Lagring | Cloudflare KV, bindning `KV` (id i `worker/wrangler.toml`): sökcache, favoriter, trasiga videor, kvoträknare |
| YouTube-nyckel | Ligger **bara** som Cloudflare-secret `YT_KEY`. Den finns aldrig i koden eller i git. |

## Köra lokalt

```powershell
npx http-server -p 8080 -c-1
```

Öppna sedan http://127.0.0.1:8080/?demo. `?demo` visar testlåtar utan servern.
Obs: på localhost vägrar YouTube spela många musikvideor (fel 150). Spela därför på den riktiga https-adressen.
För att testa mot en lokal Worker (`npx wrangler dev` i `worker/`), skriv i konsolen: `localStorage.k_weburl = '"http://127.0.0.1:8787"'`.

## Driftsätta

- **Appen:** `git push` till `main`. GitHub Pages publicerar automatiskt. Räkna upp `VERSION` i `sw.js` vid ändringar, så att iPaden hämtar nya filer.
- **Servern:** i mappen `worker/`, kör `npx wrangler deploy`.
- **YouTube-nyckeln:** i mappen `worker/`, kör `npx wrangler secret put YT_KEY` och klistra in nyckeln. Den behöver inte driftsättas om.

## YouTube-nyckel (en gång)

1. Gå till https://console.cloud.google.com/ och skapa ett projekt, till exempel "karaoke".
2. Under *APIs & Services → Library*, aktivera **YouTube Data API v3**.
3. Under *APIs & Services → Credentials*, välj **Create credentials → API key**.
4. Under *Restrict key → API restrictions*, välj bara YouTube Data API v3.
5. Spara nyckeln som secret enligt ovan.

## Kvot och regler

- `search.list` har en egen pott på 100 anrop per dygn, och den nollställs vid midnatt Pacific Time. Servern stannar vid 95 och cachar varje sökning i 7 dygn. Villkoren tillåter högst 30 dygn.
- Videor som inte går att bädda in (fel 100/101/150) hoppas över. De rapporteras till `/trasig/<id>` och visas inte i senare sökresultat.
- Spelaren körs i YouTubes utökade integritetsläge (`youtube-nocookie.com`). Reklam kan visas och får inte blockeras.
- Ljudet startar bara efter ett tryck i Safari. Därför börjar varje låt med en stor ▶-knapp.

## Favoriter och familjekod

Favoriterna sparas under en familjekod i KV, och koden ändras under ⚙️. Safari och hemskärmsappen har var sin lokala lagring, och därför ligger favoriterna på servern.
