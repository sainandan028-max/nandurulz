# NanduRulz Torrent-to-Drive Upload Bridge

This folder contains the standalone Node.js backend used **only** when uploading a `magnet:` / `.torrent` link from the NanduRulz website into your Google Drive folder.

All browsing, poster fetching, and movie playback stay 100% static on GitHub Pages — Render can sleep whenever you are not uploading.

## Deploy on Render

1. Go to [Render](https://render.com/) → **New +** → **Web Service**.
2. Connect this GitHub repository.
3. Configure the service with:
   - **Root Directory**: `backend`
   - **Runtime**: `Node`
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
4. *(Optional)* Add Environment Variables:
   - `UPLOAD_SECRET`: A PIN/password so only you can start torrent jobs on your Render URL.
   - `ALLOWED_ORIGINS`: Your GitHub Pages origin (or `*`).
5. Copy the Render service URL (e.g., `https://nandurules-bridge.onrender.com`) and paste it into the **Upload** page in NanduRulz (or set `uploadBridgeUrl` in `src/config/appConfig.ts`).

## Option B: Run Locally at Full Speed via Tunnel (Windows)

1. Double-click `start-tunnel.bat` (or run `.\start-tunnel.ps1` in PowerShell — uses Windows built-in `ssh` + `localhost.run`, zero extra setup).
2. It starts the local server on port `8787`, opens an `https://....lhr.life` HTTPS tunnel, verifies `/health`, and copies the URL to your clipboard automatically.
3. Paste that URL into **Cloud Upload Server URL** in NanduRulz's **Upload** page and click **Test & Connect**.
