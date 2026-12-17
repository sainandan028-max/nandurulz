import express from 'express';
import cors from 'cors';
import WebTorrent from 'webtorrent';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  uploadFileToDrive,
  abortDriveUploadSession,
  deleteDriveFile,
  guessVideoMimeType,
  UploadPausedError,
  UploadCancelledError,
  UploadAuthError,
  UploadNetworkError,
} from './driveUpload.js';

const PORT = Number(process.env.PORT || 8787);
const DEFAULT_FOLDER_ID = process.env.DRIVE_FOLDER_ID || '';
const UPLOAD_SECRET = (process.env.UPLOAD_SECRET || '').trim();
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').trim();
const RENDER_EXTERNAL_URL = (process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
const TEMP_ROOT = path.join(os.tmpdir(), 'nandurules-uploads');
const VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|webm|m4v)$/i;
const MAX_STORED_JOBS = 20;

// Extra public trackers (UDP + HTTPS + WSS) to discover more seeders quickly on cloud containers
const EXTRA_PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'https://tracker.tamersunion.org:443/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.bittor.pw:1337/announce',
  'https://tracker.gbitt.info:443/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.tiny-vps.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'wss://tracker.openwebtorrent.com',
];

// Clean stale temp directories on startup (e.g., after a Render restart)
fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
fs.mkdirSync(TEMP_ROOT, { recursive: true });

const app = express();

app.use(
  cors({
    origin:
      ALLOWED_ORIGINS === '*'
        ? '*'
        : ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean),
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'x-upload-secret'],
  })
);
app.use(express.json({ limit: '5mb' }));

function requireSecret(req, res, next) {
  if (!UPLOAD_SECRET) return next();
  const provided = String(req.headers['x-upload-secret'] || '').trim();
  if (provided !== UPLOAD_SECRET) {
    return res.status(401).json({ error: 'Invalid or missing upload PIN/secret.' });
  }
  return next();
}

async function getDirectorySizeBytes(dirPath) {
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await getDirectorySizeBytes(fullPath);
      } else if (entry.isFile()) {
        const stat = await fs.promises.stat(fullPath).catch(() => null);
        if (stat) {
          // Use physical allocated blocks so sparse BitTorrent files don't over-report apparent size
          const physical = typeof stat.blocks === 'number' && stat.blocks > 0 ? stat.blocks * 512 : stat.size;
          total += Math.min(stat.size, physical);
        }
      }
    }
    return total;
  } catch {
    return 0;
  }
}

async function hasInternetConnectivity() {
  try {
    await dns.lookup('www.googleapis.com');
    return true;
  } catch {
    return false;
  }
}

/** @type {Map<string, any>} */
const jobs = new Map();

// Ephemeral registry for the user's laptop tunnel URL (auto-expires after 5 min without heartbeat)
const TUNNEL_TTL_MS = 5 * 60 * 1000;
let registeredTunnel = {
  url: '',
  updatedAt: 0,
};

function getActiveLaptopTunnel() {
  if (!registeredTunnel.url) return null;
  if (Date.now() - registeredTunnel.updatedAt > TUNNEL_TTL_MS) {
    registeredTunnel = { url: '', updatedAt: 0 };
    return null;
  }
  return registeredTunnel.url;
}

// Self-keepalive ONLY while a job is actively downloading or uploading on Render,
// so closing Chrome won't let Render sleep mid-transfer. Stops immediately when idle/paused.
let keepaliveInterval = null;
function syncKeepaliveTimer() {
  if (!RENDER_EXTERNAL_URL) return;
  const hasRunning = Array.from(jobs.values()).some((j) =>
    ['metadata', 'downloading', 'uploading'].includes(j.status)
  );
  if (hasRunning && !keepaliveInterval) {
    keepaliveInterval = setInterval(() => {
      fetch(`${RENDER_EXTERNAL_URL}/health`).catch(() => {});
    }, 8 * 60 * 1000);
  } else if (!hasRunning && keepaliveInterval) {
    clearInterval(keepaliveInterval);
    keepaliveInterval = null;
  }
}

function sanitizeJob(job) {
  return {
    id: job.id,
    status: job.status,
    pausedStage: job.pausedStage,
    pausedReason: job.pausedReason,
    stageMessage: job.stageMessage,
    fileName: job.fileName,
    totalBytes: job.totalBytes,
    downloadedBytes: job.downloadedBytes,
    downloadProgress: job.downloadProgress,
    downloadSpeed: job.downloadSpeed,
    numPeers: job.numPeers,
    uploadedBytes: job.uploadedBytes,
    uploadProgress: job.uploadProgress,
    uploadSpeed: job.uploadSpeed,
    serverDiskBytes: job.serverDiskBytes,
    driveFileId: job.driveFileId,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function trimOldJobs() {
  const cutoffMs = Date.now() - 10 * 60 * 1000;
  for (const j of jobs.values()) {
    if (['completed', 'error', 'cancelled'].includes(j.status) && j.updatedAt < cutoffMs) {
      jobs.delete(j.id);
    }
  }
  if (jobs.size <= MAX_STORED_JOBS) return;
  const entries = Array.from(jobs.values()).sort((a, b) => a.createdAt - b.createdAt);
  for (const j of entries) {
    if (jobs.size <= MAX_STORED_JOBS) break;
    if (['completed', 'error', 'cancelled'].includes(j.status)) {
      jobs.delete(j.id);
    }
  }
}

function pickBestVideoFile(files) {
  const videoFiles = files.filter((f) => VIDEO_EXT_RE.test(f.name));
  if (videoFiles.length === 0) return null;

  const nonSamples = videoFiles.filter((f) => !/\bsample\b/i.test(f.name));
  const pool = nonSamples.length > 0 ? nonSamples : videoFiles;
  return pool.sort((a, b) => b.length - a.length)[0];
}

function clearNetworkRetryTimer(job) {
  if (job.networkRetryTimer) {
    clearTimeout(job.networkRetryTimer);
    job.networkRetryTimer = null;
  }
}

function cleanupJobFiles(job) {
  job.serverDiskBytes = 0;
  if (job.tempDir) {
    fs.rm(job.tempDir, { recursive: true, force: true }, () => {});
  }
}

function destroyClientSafely(job) {
  if (job.progressTimer) {
    clearInterval(job.progressTimer);
    job.progressTimer = null;
  }
  if (job.client) {
    const client = job.client;
    job.client = null;
    try {
      client.destroy();
    } catch {
      // Ignore destroy errors
    }
  }
}

async function refreshJobDiskUsage(job) {
  if (!job.tempDir || ['completed', 'cancelled', 'error'].includes(job.status)) {
    job.serverDiskBytes = 0;
    return;
  }
  job.serverDiskBytes = await getDirectorySizeBytes(job.tempDir);
}

function resumeTorrentInternals(job) {
  if (!job.torrent) return;
  job.client?.throttleDownload(-1);
  job.torrent.resume();
  if (job.targetFile) {
    job.targetFile.select();
  }
  // Nudge trackers/DHT immediately so peer downloads restart in ~1-2s
  try {
    job.torrent.discovery?.tracker?.update?.();
    job.torrent.discovery?.dhtAnnounce?.();
  } catch {
    // Ignore optional discovery nudge errors
  }
}

function pauseTorrentInternals(job) {
  if (!job.torrent) return;
  job.torrent.pause();
  job.client?.throttleDownload(0);
}

function scheduleNetworkAutoResume(job, attempt = 1) {
  clearNetworkRetryTimer(job);
  if (job.cancelled || job.status !== 'paused' || job.pausedReason !== 'network') return;

  const delayMs = Math.min(30_000, 10_000 + attempt * 3_000);
  job.networkRetryTimer = setTimeout(async () => {
    if (job.cancelled || job.status !== 'paused' || job.pausedReason !== 'network') return;

    const online = await hasInternetConnectivity();
    if (!online) {
      if (attempt < 60) {
        scheduleNetworkAutoResume(job, attempt + 1);
      }
      return;
    }

    job.paused = false;
    job.pausedReason = null;
    const stage = job.pausedStage;
    job.pausedStage = null;

    if (stage === 'uploading') {
      void executeDriveUpload(job);
    } else if (job.torrent) {
      resumeTorrentInternals(job);
      job.status = job.targetFile ? 'downloading' : 'metadata';
      job.stageMessage = `Network restored — resuming "${job.fileName}"...`;
      job.updatedAt = Date.now();
      syncKeepaliveTimer();
    }
  }, delayMs);
}

async function executeDriveUpload(job) {
  if (job.cancelled || job.paused) return;

  clearNetworkRetryTimer(job);
  job.status = 'uploading';
  job.pausedStage = null;
  job.pausedReason = null;
  job.stageMessage = `Uploading "${job.fileName}" to Google Drive...`;
  job.uploadAbortController = new AbortController();
  job.updatedAt = Date.now();
  syncKeepaliveTimer();
  await refreshJobDiskUsage(job);

  try {
    const driveResult = await uploadFileToDrive({
      filePath: job.localFilePath,
      fileName: job.fileName,
      mimeType: guessVideoMimeType(job.fileName),
      folderId: job.folderId,
      existingUploadUrl: job.uploadUrl,
      onSessionCreated: (url) => {
        job.uploadUrl = url;
      },
      getAccessToken: () => job.accessToken,
      isPaused: () => job.paused,
      isCancelled: () => job.cancelled,
      getSignal: () => job.uploadAbortController?.signal,
      onProgress: (uploadedBytes, totalBytes, uploadSpeed) => {
        job.uploadedBytes = uploadedBytes;
        // Cap at 99.9% until Google Drive returns final 200 OK confirmation
        const rawPct = totalBytes > 0 ? Math.round((uploadedBytes / totalBytes) * 1000) / 10 : 0;
        job.uploadProgress = Math.min(99.9, rawPct);
        job.uploadSpeed = uploadSpeed;
        if (uploadedBytes >= totalBytes) {
          job.stageMessage = `Finalizing "${job.fileName}" in Google Drive...`;
        }
        job.updatedAt = Date.now();
      },
    });

    if (job.cancelled) {
      // If cancel raced with final chunk completion, remove the file from Google Drive
      if (driveResult?.id) {
        await deleteDriveFile(driveResult.id, job.accessToken);
      }
      cleanupJobFiles(job);
      syncKeepaliveTimer();
      return;
    }

    if (!job.paused) {
      job.status = 'completed';
      job.uploadProgress = 100;
      job.uploadSpeed = 0;
      job.driveFileId = driveResult.id;
      job.stageMessage = `"${job.fileName}" is now in your Google Drive library!`;
      job.updatedAt = Date.now();
      cleanupJobFiles(job);
      syncKeepaliveTimer();
    }
  } catch (err) {
    if (err instanceof UploadCancelledError || job.cancelled) {
      await abortDriveUploadSession(job.uploadUrl, job.accessToken);
      job.uploadUrl = null;
      cleanupJobFiles(job);
      syncKeepaliveTimer();
      return;
    }

    if (err instanceof UploadPausedError || job.paused) {
      job.status = 'paused';
      job.pausedStage = 'uploading';
      job.pausedReason = job.pausedReason || 'user';
      job.uploadSpeed = 0;
      job.stageMessage = `Upload paused at ${job.uploadProgress}%. Ready to resume.`;
      job.updatedAt = Date.now();
      syncKeepaliveTimer();
      return;
    }

    if (err instanceof UploadAuthError) {
      // Keep temp file & uploadUrl intact so reopening NanduRulz resumes without re-downloading
      job.paused = true;
      job.status = 'paused';
      job.pausedStage = 'uploading';
      job.pausedReason = 'auth';
      job.uploadSpeed = 0;
      job.stageMessage = 'Google login token expired — open NanduRulz to auto-resume (saved on server).';
      job.updatedAt = Date.now();
      syncKeepaliveTimer();
      return;
    }

    if (err instanceof UploadNetworkError) {
      // Auto-pause on network error and auto-resume once network returns (no data lost!)
      job.paused = true;
      job.status = 'paused';
      job.pausedStage = 'uploading';
      job.pausedReason = 'network';
      job.uploadSpeed = 0;
      job.stageMessage = `Network lost at ${job.uploadProgress}% — paused and waiting to auto-resume...`;
      job.updatedAt = Date.now();
      syncKeepaliveTimer();
      scheduleNetworkAutoResume(job, 1);
      return;
    }

    job.status = 'error';
    job.uploadSpeed = 0;
    job.error = err instanceof Error ? err.message : String(err);
    job.stageMessage = 'Google Drive upload failed.';
    job.updatedAt = Date.now();
    await abortDriveUploadSession(job.uploadUrl, job.accessToken);
    job.uploadUrl = null;
    cleanupJobFiles(job);
    syncKeepaliveTimer();
  } finally {
    job.uploadAbortController = null;
  }
}

async function runTorrentJob(job, torrentSource) {
  const client = new WebTorrent({
    maxConns: 80,
    natUpnp: false,
    natPmp: false,
    lsd: false,
    seedOutgoingConnections: false,
  });
  job.client = client;
  syncKeepaliveTimer();

  client.on('error', (err) => {
    if (job.cancelled || job.status === 'completed') return;
    if (job.downloadedBytes > 0) {
      job.paused = true;
      job.status = 'paused';
      job.pausedStage = 'downloading';
      job.pausedReason = 'network';
      job.downloadSpeed = 0;
      job.stageMessage = 'Network issue — download paused and will auto-resume.';
      job.updatedAt = Date.now();
      syncKeepaliveTimer();
      scheduleNetworkAutoResume(job, 1);
      return;
    }
    job.status = 'error';
    job.downloadSpeed = 0;
    job.error = err instanceof Error ? err.message : String(err);
    job.stageMessage = 'Torrent client error.';
    job.updatedAt = Date.now();
    destroyClientSafely(job);
    cleanupJobFiles(job);
    syncKeepaliveTimer();
  });

  const torrent = client.add(torrentSource, {
    path: job.tempDir,
    announce: EXTRA_PUBLIC_TRACKERS,
    storeCacheSlots: 64,
  });
  job.torrent = torrent;

  let stallZeroTicks = 0;
  let tickCount = 0;

  const updateProgressFromTorrent = async (targetFile, forceDiskCheck = false) => {
    if (job.cancelled) return;
    tickCount++;
    if (job.paused) {
      job.downloadSpeed = 0;
      if (forceDiskCheck || tickCount % 3 === 0) await refreshJobDiskUsage(job);
      return;
    }
    const total = targetFile ? targetFile.length : torrent.length || 0;
    const downloaded = targetFile ? targetFile.downloaded : torrent.downloaded || 0;
    const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 1000) / 10) : 0;

    job.totalBytes = total;
    job.downloadedBytes = downloaded;
    job.downloadProgress = pct;
    job.downloadSpeed = torrent.downloadSpeed || 0;
    job.numPeers = torrent.numPeers || 0;
    // Scan disk only every 3s so fs.stat doesn't contend with WebTorrent on 0.1 vCPU
    if (forceDiskCheck || tickCount % 3 === 0) {
      await refreshJobDiskUsage(job);
    }
    job.updatedAt = Date.now();

    // Detect network loss mid-torrent (speed=0 & peers=0 for 12s -> check DNS)
    if (job.status === 'downloading' && job.downloadSpeed === 0 && job.numPeers === 0 && pct < 100) {
      stallZeroTicks++;
      if (stallZeroTicks >= 12) {
        stallZeroTicks = 0;
        const online = await hasInternetConnectivity();
        if (!online) {
          job.paused = true;
          job.status = 'paused';
          job.pausedStage = 'downloading';
          job.pausedReason = 'network';
          job.downloadSpeed = 0;
          pauseTorrentInternals(job);
          job.stageMessage = `Network lost at ${job.downloadProgress}% — paused and waiting to auto-resume...`;
          job.updatedAt = Date.now();
          syncKeepaliveTimer();
          scheduleNetworkAutoResume(job, 1);
        }
      }
    } else {
      stallZeroTicks = 0;
    }
  };

  torrent.on('error', (err) => {
    if (job.cancelled || job.status === 'completed') return;
    if (job.downloadedBytes > 0) {
      job.paused = true;
      job.status = 'paused';
      job.pausedStage = 'downloading';
      job.pausedReason = 'network';
      job.downloadSpeed = 0;
      job.stageMessage = 'Torrent connection interrupted — paused and waiting to auto-resume...';
      job.updatedAt = Date.now();
      syncKeepaliveTimer();
      scheduleNetworkAutoResume(job, 1);
      return;
    }
    job.status = 'error';
    job.downloadSpeed = 0;
    job.error = err instanceof Error ? err.message : String(err);
    job.stageMessage = 'Torrent download failed.';
    job.updatedAt = Date.now();
    destroyClientSafely(job);
    cleanupJobFiles(job);
    syncKeepaliveTimer();
  });

  torrent.on('metadata', () => {
    if (job.cancelled) return;

    const targetFile = pickBestVideoFile(torrent.files);
    if (!targetFile) {
      job.status = 'error';
      job.error = 'No video files (.mp4, .mkv, .avi, .mov, .webm) found inside this torrent.';
      job.stageMessage = 'No video files found.';
      job.updatedAt = Date.now();
      destroyClientSafely(job);
      cleanupJobFiles(job);
      syncKeepaliveTimer();
      return;
    }

    if (torrent.pieces && torrent.pieces.length > 0) {
      torrent.deselect(0, torrent.pieces.length - 1);
    }
    for (const f of torrent.files) {
      f.deselect();
    }

    const ext = path.extname(targetFile.name);
    const desiredName = job.customTitle
      ? `${job.customTitle.replace(/[\\/:*?"<>|]/g, '').trim()}${ext}`
      : path.basename(targetFile.name);

    job.targetFile = targetFile;
    job.fileName = desiredName;
    job.localFilePath = path.join(job.tempDir, targetFile.path);
    job.totalBytes = targetFile.length;

    if (job.paused) {
      pauseTorrentInternals(job);
      job.status = 'paused';
      job.pausedStage = 'downloading';
      job.downloadSpeed = 0;
      job.stageMessage = `Paused "${desiredName}".`;
    } else {
      targetFile.select();
      job.status = 'downloading';
      job.stageMessage = `Downloading "${desiredName}" from peers...`;
    }
    job.updatedAt = Date.now();
    syncKeepaliveTimer();

    let uploadStarted = false;

    const startDriveUploadIfReady = async () => {
      if (uploadStarted || job.cancelled || job.paused) return;
      if (!targetFile.done && targetFile.progress < 1) return;

      uploadStarted = true;
      await updateProgressFromTorrent(targetFile, true);
      job.downloadProgress = 100;
      job.downloadSpeed = 0;

      if (job.progressTimer) {
        clearInterval(job.progressTimer);
        job.progressTimer = null;
      }
      if (job.client) {
        const c = job.client;
        job.client = null;
        await new Promise((resolve) => {
          try {
            c.destroy(() => resolve());
          } catch {
            resolve();
          }
        });
      }

      await executeDriveUpload(job);
    };

    job.progressTimer = setInterval(() => {
      void updateProgressFromTorrent(targetFile).then(() => {
        if (targetFile.done || targetFile.progress >= 1) {
          void startDriveUploadIfReady();
        }
      });
    }, 1000);

    torrent.on('done', () => {
      void startDriveUploadIfReady();
    });
  });
}

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'nandurules-upload-bridge',
    health: '/health',
  });
});

app.get('/health', async (_req, res) => {
  const activeCount = Array.from(jobs.values()).filter((j) =>
    ['metadata', 'downloading', 'uploading', 'paused'].includes(j.status)
  ).length;
  const totalServerDiskBytes = await getDirectorySizeBytes(TEMP_ROOT);
  res.json({
    ok: true,
    service: 'nandurules-upload-bridge',
    requiresSecret: Boolean(UPLOAD_SECRET),
    activeJobs: activeCount,
    totalServerDiskBytes,
    laptopTunnelUrl: getActiveLaptopTunnel(),
  });
});

app.get('/api/tunnel', (_req, res) => {
  res.json({
    laptopTunnelUrl: getActiveLaptopTunnel(),
    updatedAt: registeredTunnel.updatedAt || null,
  });
});

app.post('/api/tunnel/register', requireSecret, (req, res) => {
  const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim().replace(/\/+$/, '') : '';
  if (!rawUrl || !/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?(\/.*)?$/.test(rawUrl)) {
    return res.status(400).json({ error: 'Valid http(s) tunnel URL is required.' });
  }
  registeredTunnel = { url: rawUrl, updatedAt: Date.now() };
  return res.json({ ok: true, laptopTunnelUrl: registeredTunnel.url });
});

app.delete('/api/tunnel/register', requireSecret, (_req, res) => {
  registeredTunnel = { url: '', updatedAt: 0 };
  return res.json({ ok: true });
});

app.get('/api/jobs', requireSecret, async (_req, res) => {
  trimOldJobs();
  const list = Array.from(jobs.values()).sort((a, b) => b.createdAt - a.createdAt);
  await Promise.all(list.map((j) => refreshJobDiskUsage(j)));
  const totalServerDiskBytes = await getDirectorySizeBytes(TEMP_ROOT);
  res.json({
    jobs: list.map(sanitizeJob),
    totalServerDiskBytes,
  });
});

app.get('/api/jobs/:id', requireSecret, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }
  await refreshJobDiskUsage(job);
  const totalServerDiskBytes = await getDirectorySizeBytes(TEMP_ROOT);
  return res.json({ job: sanitizeJob(job), totalServerDiskBytes });
});

app.post('/api/jobs/:id/token', requireSecret, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }
  const { accessToken } = req.body || {};
  if (!accessToken || typeof accessToken !== 'string') {
    return res.status(400).json({ error: 'accessToken is required.' });
  }
  job.accessToken = accessToken.trim();
  job.updatedAt = Date.now();

  // If upload had paused waiting for fresh Google token, resume immediately!
  if (job.status === 'paused' && job.pausedReason === 'auth' && job.pausedStage === 'uploading') {
    job.paused = false;
    job.pausedReason = null;
    job.pausedStage = null;
    void executeDriveUpload(job);
  }

  return res.json({ ok: true, job: sanitizeJob(job) });
});

app.post('/api/jobs/:id/pause', requireSecret, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }

  if (['completed', 'error', 'cancelled'].includes(job.status)) {
    return res.status(400).json({ error: `Cannot pause a ${job.status} job.` });
  }

  clearNetworkRetryTimer(job);

  if (job.status === 'paused') {
    job.pausedReason = 'user';
    await refreshJobDiskUsage(job);
    return res.json({ job: sanitizeJob(job) });
  }

  job.paused = true;
  job.pausedReason = 'user';

  if (job.status === 'uploading') {
    job.pausedStage = 'uploading';
    job.uploadSpeed = 0;
    job.stageMessage = `Upload paused at ${job.uploadProgress}%.`;
    job.uploadAbortController?.abort();
    job.status = 'paused';
  } else {
    job.pausedStage = 'downloading';
    job.downloadSpeed = 0;
    // Keep piece selections & wires intact via throttleDownload(0) so resume is nearly instant
    pauseTorrentInternals(job);
    job.status = 'paused';
    job.stageMessage = `Download paused at ${job.downloadProgress}%.`;
  }

  job.updatedAt = Date.now();
  syncKeepaliveTimer();
  await refreshJobDiskUsage(job);
  return res.json({ job: sanitizeJob(job) });
});

app.post('/api/jobs/:id/resume', requireSecret, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }

  if (job.status !== 'paused') {
    await refreshJobDiskUsage(job);
    return res.json({ job: sanitizeJob(job) });
  }

  if (req.body?.accessToken && typeof req.body.accessToken === 'string') {
    job.accessToken = req.body.accessToken.trim();
  }

  clearNetworkRetryTimer(job);
  job.paused = false;
  job.pausedReason = null;

  if (job.pausedStage === 'uploading') {
    job.pausedStage = null;
    void executeDriveUpload(job);
  } else {
    job.pausedStage = null;
    if (job.torrent) {
      resumeTorrentInternals(job);
      job.status = job.targetFile ? 'downloading' : 'metadata';
      job.stageMessage = job.targetFile
        ? `Resuming "${job.fileName}"...`
        : 'Resuming metadata fetch...';
    } else if (job.localFilePath && fs.existsSync(job.localFilePath)) {
      void executeDriveUpload(job);
    }
  }

  job.updatedAt = Date.now();
  syncKeepaliveTimer();
  await refreshJobDiskUsage(job);
  return res.json({ job: sanitizeJob(job) });
});

app.post('/api/jobs', requireSecret, (req, res) => {
  const { magnetUri, torrentBase64, customTitle, folderId, accessToken } = req.body || {};

  if (!accessToken || typeof accessToken !== 'string') {
    return res.status(400).json({ error: 'Google Drive accessToken is required. Sign in with Google first.' });
  }

  const targetFolderId = (typeof folderId === 'string' && folderId.trim()) || DEFAULT_FOLDER_ID;
  if (!targetFolderId) {
    return res.status(400).json({ error: 'Google Drive folderId is required.' });
  }

  let torrentSource = null;
  if (typeof magnetUri === 'string' && magnetUri.trim().startsWith('magnet:?')) {
    torrentSource = magnetUri.trim();
  } else if (typeof torrentBase64 === 'string' && torrentBase64.trim().length > 0) {
    torrentSource = Buffer.from(torrentBase64.trim(), 'base64');
  } else {
    return res.status(400).json({ error: 'Provide a valid magnet:? link or .torrent file.' });
  }

  const id = crypto.randomUUID();
  const tempDir = path.join(TEMP_ROOT, id);
  fs.mkdirSync(tempDir, { recursive: true });

  const job = {
    id,
    status: 'metadata',
    paused: false,
    pausedStage: null,
    pausedReason: null,
    stageMessage: 'Connecting to torrent peers & fetching metadata...',
    fileName: customTitle ? String(customTitle).trim() : 'Fetching torrent info...',
    customTitle: typeof customTitle === 'string' ? customTitle.trim() : '',
    folderId: targetFolderId,
    accessToken: accessToken.trim(),
    tempDir,
    localFilePath: null,
    uploadUrl: null,
    uploadAbortController: null,
    networkRetryTimer: null,
    totalBytes: 0,
    downloadedBytes: 0,
    downloadProgress: 0,
    downloadSpeed: 0,
    numPeers: 0,
    uploadedBytes: 0,
    uploadProgress: 0,
    uploadSpeed: 0,
    serverDiskBytes: 0,
    driveFileId: null,
    error: null,
    cancelled: false,
    client: null,
    torrent: null,
    targetFile: null,
    progressTimer: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  jobs.set(id, job);
  trimOldJobs();

  void runTorrentJob(job, torrentSource);

  return res.status(202).json({ job: sanitizeJob(job) });
});

app.delete('/api/jobs/:id', requireSecret, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }

  clearNetworkRetryTimer(job);
  job.cancelled = true;
  job.paused = false;
  job.pausedStage = null;
  job.pausedReason = null;
  job.downloadSpeed = 0;
  job.uploadSpeed = 0;
  job.status = 'cancelled';
  job.stageMessage = 'Cancelled — cleaning server temp & Google Drive partial session...';
  job.updatedAt = Date.now();

  job.uploadAbortController?.abort();
  destroyClientSafely(job);

  // Abort pending Google Drive resumable upload session and delete file if it just finished
  const uploadUrlToAbort = job.uploadUrl;
  const driveIdToDelete = job.driveFileId;
  job.uploadUrl = null;
  job.driveFileId = null;

  await abortDriveUploadSession(uploadUrlToAbort, job.accessToken);
  if (driveIdToDelete) {
    await deleteDriveFile(driveIdToDelete, job.accessToken);
  }

  cleanupJobFiles(job);
  syncKeepaliveTimer();

  job.stageMessage = 'Cancelled — all temporary & partial Drive data removed.';
  job.updatedAt = Date.now();

  return res.json({ job: sanitizeJob(job) });
});

app.listen(PORT, () => {
  console.log(`NanduRulz upload bridge listening on port ${PORT}`);
});
