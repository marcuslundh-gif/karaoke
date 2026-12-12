# Your Karaoke - Sjung!

Karaokeapp för iPad. Den söker karaokeversioner på YouTube och spelar dem i appen. Den har en kö så att flera kan turas om, och favoriterna sparas på servern.
Ljudet går från iPaden till mixern. Appen använder aldrig mikrofonen.

Upplägget är samma som i pianoappen (`pianolararen`).

| Del | Var |
|---|---|
| App | `index.html`, en enda fil utan ramverk. GitHub Pages: https://marcuslundh-gif.github.io/karaoke/ |
| Hemskärm | `manifest.webmanifest`, `sw.js` (startar snabbt), `icon-*.png` |
| Server | `worker/worker.js` (Cloudflare Worker `karaoke-sok`): https://karaoke-sok.peacefulpiano.workers.dev |
| Lagring | Cloudflare KV, bindning `KV` (id i `worker/wrangler.toml`): sökcache, trasiga videor, kvoträknare. Durable Object `Room`, ett per sällskap: kö, personer, favoriter per person |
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

## Sällskap: iPaden är scenen, mobilerna är fjärrkontroller

- Ett sällskap har en kod, standardkoden är `lundh-karaoke-4b7e21` (ändras under ⚙️). Kön, personerna och varje persons favoriter ligger i ett Durable Object för den koden. Därför syns ändringar direkt och inga samtidiga tillägg försvinner. KV kan ta 60 s eller mer att synka och tål bara 1 skrivning per sekund och nyckel.
- iPaden visar en QR-kod under 🎶 Kö. Länken är `https://marcuslundh-gif.github.io/karaoke/?rum=<kod>`. Den som öppnar den blir fjärrkontroll, får frågan "Vem är du?" och kan sedan söka, lägga till låtar med sitt namn och spara egna favoriter. Länken kan skickas vidare med 📤 Dela.
- Vilken roll enheten har (scen eller fjärrkontroll) ändras under ⚙️. Bara scenen spelar låtar.
- iPaden hämtar kön var 3:e sekund och mobilerna var 5:e, men bara när skärmen är på. Gratisnivån ger 100 000 anrop per dygn.
- ⭐ på en rad i kön sparar låten hos den som sjunger den. På sök- och favoritkorten sparas den hos personen som är vald under ⭐ Favoriter (på mobilen: du själv).
- QR-koden ritas av `qrcode.js` (Kazuhiko Arase, MIT-licens), som ligger i repot. Inga externa anrop görs.

## Under låten

- **⛶ Helskärm** gömmer knapparna så att bara videon syns, och knappen ⤡ tar tillbaka dem. I Safari begärs också riktig helskärm (fungerar på iPad, inte på iPhone). Hemskärmsappen fyller redan skärmen.
- **Nedräkning:** efter ▶ startar videon tyst bakom "Gör dig redo, Elsa! 3-2-1", eftersom Safari bara tillåter start i själva trycket. Vid noll spolas den till början och ljudet slås på. Om ljudet ändå är av visar appen "Tryck på högtalaren i videon".
- **Namnskylt** med bild de första 10 sekunderna och **"Nästa: …"** de sista 25 sekunderna.
- **Rättvis turordning** (standard: på, kan ändras under ⚙️): en ny låt hamnar efter sista låten i samma "varv", så att alla får sjunga i tur och ordning.
- **Publikens stjärnor:** när en låt är slut kan iPaden och alla mobiler ge 1–3 ⭐ i 20 sekunder. Sedan visas snittet med konfetti, och nästa låt står på tur.

## Bilder på personerna

- Bilden väljs under ⚙️ → 📷. Den skalas ner på enheten till 256×256 px (JPEG, cirka 20 kB) och sparas i sällskapets Durable Object, aldrig i git.
- Alla som har sällskapets kod eller länk kan se bilderna, men ingen annan.
- Standardkoden står i den öppna källkoden, och därför tar servern inte emot bilder under den koden. Första gången någon lägger till en bild skapar appen en hemlig kod (`k-` och 16 slumpade tecken) och flyttar dit personer, kö och favoriter. Mobilerna behöver då skanna den nya QR-koden.
- När en person tas bort tas bilden också bort.

## Inspiration och "Du är näst!"

- När kön är tom spelar iPaden slumpade låtar ur sällskapets favoriter och de 30 senast sjungna. Det kostar ingen sökkvot. Finns färre än 5 används några vanliga sökningar (barnlåtar, disney, melodifestivalen, pop hits) som servern cachar i 7 dygn. Har spelaren inte startats med ett tryck än visas knappen 🎲 Inspiration.
- De 3 senaste inspirationslåtarna visas överst i Sök på alla enheter, med knappen **🎤 Sjung låten**. Låten läggs då i kön med ens eget namn.
- En riktig kölåt tar över direkt: inspirationen stoppas och "Elsas tur!" visas. Ingen röstning görs efter inspirationslåtar.
- På mobilen blinkar hela skärmen i personens färg med "Du är näst!" när ens låt ligger på plats 2, och med "Din tur!" när den ligger först. Varje skylt visas en gång per låt och stängs med 👍 OK. iOS Safari kan inte vibrera, så signalen är bara visuell.
