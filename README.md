# SkyFi Order Tracker

A desktop widget for tracking SkyFi imagery orders. Each image collection gets a
green (available) or red (pending) light, with the time it became available in Zulu
and in the computer's local time, plus a pop-up alert when imagery is ready.

It's a static web app: there's no server. Each person's API key stays in their own
browser and is only ever sent to `app.skyfi.com`. The tracker is read-only.

---

## Publish it on GitHub Pages (once, about 5 minutes)

1. Sign in to github.com and click **New repository**.
   Name it something like `skyfi-tracker`, set it to **Public**, and click **Create repository**.
   (GitHub Pages on a private repo needs a paid plan. The code has no secrets in it.)
2. On the new repo's page, click **uploading an existing file**.
   Drag in **everything inside this folder** (`index.html`, `app.js`, `style.css`,
   `sw.js`, `manifest.webmanifest`, `skyfi-mark.png`, `icon-192.png`, `icon-512.png`).
   Click **Commit changes**.
3. Go to **Settings → Pages**. Under **Build and deployment**, set Source to
   **Deploy from a branch**, Branch to **main** and folder **/ (root)**, then **Save**.
4. After a minute, the page shows your link:
   `https://<your-github-username>.github.io/skyfi-tracker/`

That link is what you share.

To update it later, upload the changed files to the repo the same way. Open
widgets pick up the new version the next time they're reopened.

---

## Instructions to send people

1. Open the link in **Microsoft Edge** or **Google Chrome**.
2. Install it as a desktop app:
   - **Edge:** click the **App available** icon in the address bar → **Install**
     (or **… → Apps → Install this site as an app**).
   - **Chrome:** click the install icon in the address bar → **Install**.

   It gets its own window, a taskbar icon and a Start menu entry.
3. Paste your SkyFi API key (SkyFi → **My Profile → API Keys Management**, SkyFi Pro)
   and click **Connect**.
4. Click **Turn on** when asked about desktop alerts, and allow notifications.
5. All your orders load automatically, including team orders placed by others in your SkyFi org.
   Type in the find box to filter by order number or place.

Optional:
- Click the **target** icon on an order to isolate it, then the **Isolate** button to show
  only those orders, fully expanded.
- Click the **mini** button (small box icon) for a tiny always-on-top strip showing
  "X/Y orders ready" (your isolated orders if you have any, otherwise all orders).
  Green = all ready, gold = some, red = none. Click the strip to expand again.
- Click the **pin** button to pop the full tracker out as a window that stays on top
  of everything. Keep the main tracker window open (minimized is fine).
- **Start with Windows (Edge):** go to `edge://apps`, open the app's **…** menu and
  turn on **Auto-start on device login**.
- Click **Log out** (top-right) to remove your key and saved order list from that
  browser and return to the API key screen.

---

## Good to know

- **It checks SkyFi only while its window is open** (minimized is fine). It checks every
  5 minutes by default; change that in Settings.
- **Key storage:** the key is saved in the browser profile on that computer until you
  log out. Anyone who can use that browser profile could use it, so log out on shared
  computers.
- **Read-only:** it only calls SkyFi's `GET /auth/whoami`, `GET /orders` and
  `GET /orders/{id}`. It can't place, change or cancel orders.
- **Lock-down:** the page's Content-Security-Policy only allows it to connect to
  `https://app.skyfi.com`, so the key can't be sent anywhere else, even by mistake.
- **"≈" next to a time:** SkyFi didn't return the delivery time in the order's status
  history, so the tracker shows when it first saw the image delivered.
