# My Trading Console (Dhan)

A private, password-protected trading dashboard for your Dhan account: live prices, holdings, positions,
orders, trades, full-page stock charts and buy/sell.

## Run on your computer
1. Install Node.js 18 or newer.
2. In this folder:  `npm install`  then  `npm start`
3. Open http://localhost:3000 - the first screen asks you to **create a password**.
4. Go to **Settings**, enter your name, Dhan **Client ID** and **Access Token**, and click Save.

## Pages
| File (public/) | Page |
|---|---|
| index.html | Explore (first page): portfolio, indices, watchlist, positions |
| holdings.html / positions.html / orders.html / trades.html | Lists |
| stock.html | Full-page chart + order panel |
| settings.html | Name, Dhan keys, default chart, change password |
| login.html | Sign in / first-time password creation |

## appsettings.json (your settings file)
Lives next to `server.js` and is the single place settings are stored: name, Dhan Client ID and token,
default chart (`line` or `candle`), theme, the password **hash** (never the password), and your watchlist.
Changing anything in **Settings** rewrites this file. You can also edit it by hand while the app is stopped.
Use another location with the environment variable `APPSETTINGS_PATH`.
Do not share or commit this file - it contains your access token.

## Deploy on Render
1. Push this folder to a **private** GitHub repo (appsettings.json is git-ignored on purpose) and create a Render **Web Service**.
2. Build command: `npm install`   Start command: `npm start`
3. **Create the password safely:** add an environment variable `APP_PASSWORD` (your chosen password, 8+ characters)
   before the first visit. Otherwise whoever opens the site first can set the password.
4. Render's disk is wiped on every deploy/restart unless you add a **Persistent Disk**
   (paid feature). With a disk mounted at `/var/data`, set `APPSETTINGS_PATH=/var/data/appsettings.json`
   and settings changed in the app will survive restarts.
   Without a disk, also set `DHAN_CLIENT_ID` and `DHAN_ACCESS_TOKEN` as environment variables; they are used
   whenever the settings file has no value. Tokens changed in Settings then last until the next restart.
5. Free instances sleep when idle, so the first page load after a pause can take about a minute.
   A paid instance is much faster and keeps the live price feed connected.
6. **Orders and Dhan's static IP rule:** Dhan may require a static IP to be registered for placing orders.
   If an order error mentions an IP address, add your Render service's outbound IP address(es)
   (shown in the Render dashboard) in your Dhan API settings.

## Notes
- Live prices come from Dhan's market feed (needs the Dhan Data API plan). If that is unavailable, the app shows
  **delayed Yahoo Finance prices** and says so in the top-right status. It never invents a price: a holding without
  a price shows "-" instead of a guess.
- Charts use Dhan's chart data when your account has it, otherwise Yahoo Finance. The source is shown on the page.
- Dhan access tokens expire (about every 24 hours): paste the new one in Settings.
- Run `npm test` to run the built-in end-to-end tests (uses a fake Dhan server; no real orders).
- Real orders are placed by the Buy/Sell buttons after a confirmation. Trade responsibly.
