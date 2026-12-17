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

## Option B: Auto-Start Silently on Laptop (Zero Manual Terminal Needed)

Run `install-autostart.ps1` once in PowerShell:
```powershell
powershell -ExecutionPolicy Bypass -File .\install-autostart.ps1
```
This registers the `NanduRulzUploadBridge` Windows logon task via `start-hidden.vbs` + `start-tunnel.ps1`, running silently in the background with no visible terminal window, auto-reconnecting across sleep/network drops, and auto-registering with Render so NanduRulz uses your laptop automatically whenever it is on.

To remove auto-start later, run `.\uninstall-autostart.ps1`.
