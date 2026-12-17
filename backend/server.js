import express from 'express';
import cors from 'cors';
import WebTorrent from 'webtorrent';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  uploadFileToDrive,
  guessVideoMimeType,
  UploadPausedError,
  UploadCancelledError,
} from './driveUpload.js';

const PORT = Number(process.env.PORT || 8787);
const DEFAULT_FOLDER_ID = process.env.DRIVE_FOLDER_ID || '';
const UPLOAD_SECRET = (process.env.UPLOAD_SECRET || '').trim();
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '*').trim();
const TEMP_ROOT = path.join(os.tmpdir(), 'nandurules-uploads');
const VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|webm|m4v)$/i;
const MAX_STORED_JOBS = 20;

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
        if (stat) total += stat.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/** @type {Map<string, any>} */
const jobs = new Map();

function sanitizeJob(job) {
  return {
    id: job.id,
    status: job.status,
    pausedStage: job.pausedStage,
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

async function executeDriveUpload(job) {
  if (job.cancelled || job.paused) return;

  job.status = 'uploading';
  job.pausedStage = null;
  job.stageMessage = `Uploading "${job.fileName}" to Google Drive...`;
  job.uploadAbortController = new AbortController();
  job.updatedAt = Date.now();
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
        job.uploadProgress =
          totalBytes > 0 ? Math.min(100, Math.round((uploadedBytes / totalBytes) * 1000) / 10) : 0;
        job.uploadSpeed = uploadSpeed;
        job.updatedAt = Date.now();
      },
    });

    if (!job.cancelled && !job.paused) {
      job.status = 'completed';
      job.uploadProgress = 100;
      job.uploadSpeed = 0;
      job.driveFileId = driveResult.id;
      job.stageMessage = `"${job.fileName}" is now in your Google Drive library!`;
      job.updatedAt = Date.now();
      cleanupJobFiles(job);
    }
  } catch (err) {
    if (err instanceof UploadPausedError || job.paused) {
      job.status = 'paused';
      job.pausedStage = 'uploading';
      job.uploadSpeed = 0;
      job.stageMessage = `Upload paused at ${job.uploadProgress}%. Ready to resume anytime.`;
      job.updatedAt = Date.now();
      return;
    }
    if (err instanceof UploadCancelledError || job.cancelled) {
      cleanupJobFiles(job);
      return;
    }
    job.status = 'error';
    job.uploadSpeed = 0;
    job.error = err instanceof Error ? err.message : String(err);
    job.stageMessage = 'Google Drive upload failed.';
    job.updatedAt = Date.now();
    cleanupJobFiles(job);
  } finally {
    job.uploadAbortController = null;
  }
}

async function runTorrentJob(job, torrentSource) {
  const client = new WebTorrent();
  job.client = client;

  client.on('error', (err) => {
    if (job.cancelled || job.status === 'completed') return;
    job.status = 'error';
    job.downloadSpeed = 0;
    job.error = err instanceof Error ? err.message : String(err);
    job.stageMessage = 'Torrent client error.';
    job.updatedAt = Date.now();
    destroyClientSafely(job);
    cleanupJobFiles(job);
  });

  const torrent = client.add(torrentSource, { path: job.tempDir });
  job.torrent = torrent;

  const updateProgressFromTorrent = async (targetFile) => {
    if (job.cancelled) return;
    if (job.paused) {
      job.downloadSpeed = 0;
      await refreshJobDiskUsage(job);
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
    await refreshJobDiskUsage(job);
    job.updatedAt = Date.now();
  };

  torrent.on('error', (err) => {
    if (job.cancelled || job.status === 'completed') return;
    job.status = 'error';
    job.downloadSpeed = 0;
    job.error = err instanceof Error ? err.message : String(err);
    job.stageMessage = 'Torrent download failed.';
    job.updatedAt = Date.now();
    destroyClientSafely(job);
    cleanupJobFiles(job);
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
      return;
    }

    // Deselect everything else so Render disk and bandwidth are used only for the movie file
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
      torrent.pause();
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

    let uploadStarted = false;

    const startDriveUploadIfReady = async () => {
      if (uploadStarted || job.cancelled || job.paused) return;
      if (!targetFile.done && targetFile.progress < 1) return;

      uploadStarted = true;
      await updateProgressFromTorrent(targetFile);
      job.downloadProgress = 100;
      job.downloadSpeed = 0;

      // Stop seeding/torrent engine while keeping the downloaded file on disk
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
  });
});

app.get('/api/jobs', requireSecret, async (_req, res) => {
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
  return res.json({ ok: true });
});

app.post('/api/jobs/:id/pause', requireSecret, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }

  if (['completed', 'error', 'cancelled'].includes(job.status)) {
    return res.status(400).json({ error: `Cannot pause a ${job.status} job.` });
  }

  if (job.status === 'paused') {
    await refreshJobDiskUsage(job);
    return res.json({ job: sanitizeJob(job) });
  }

  job.paused = true;

  if (job.status === 'uploading') {
    job.pausedStage = 'uploading';
    job.uploadSpeed = 0;
    job.stageMessage = `Pausing upload at ${job.uploadProgress}%...`;
    job.uploadAbortController?.abort();
    job.status = 'paused';
  } else {
    job.pausedStage = 'downloading';
    job.downloadSpeed = 0;
    if (job.torrent) {
      job.torrent.pause();
      if (job.torrent.pieces && job.torrent.pieces.length > 0) {
        job.torrent.deselect(0, job.torrent.pieces.length - 1);
      }
      if (job.targetFile) {
        job.targetFile.deselect();
      }
    }
    job.status = 'paused';
    job.stageMessage = `Download paused at ${job.downloadProgress}%.`;
  }

  job.updatedAt = Date.now();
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

  job.paused = false;

  if (job.pausedStage === 'uploading') {
    job.pausedStage = null;
    void executeDriveUpload(job);
  } else {
    job.pausedStage = null;
    if (job.torrent) {
      job.torrent.resume();
      if (job.targetFile) {
        job.targetFile.select();
      }
      job.status = job.targetFile ? 'downloading' : 'metadata';
      job.stageMessage = job.targetFile
        ? `Resuming "${job.fileName}"...`
        : 'Resuming metadata fetch...';
    } else if (job.localFilePath && fs.existsSync(job.localFilePath)) {
      void executeDriveUpload(job);
    }
  }

  job.updatedAt = Date.now();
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
    stageMessage: 'Connecting to torrent peers & fetching metadata...',
    fileName: customTitle ? String(customTitle).trim() : 'Fetching torrent info...',
    customTitle: typeof customTitle === 'string' ? customTitle.trim() : '',
    folderId: targetFolderId,
    accessToken: accessToken.trim(),
    tempDir,
    localFilePath: null,
    uploadUrl: null,
    uploadAbortController: null,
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

app.delete('/api/jobs/:id', requireSecret, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }

  job.cancelled = true;
  job.paused = false;
  job.pausedStage = null;
  job.downloadSpeed = 0;
  job.uploadSpeed = 0;
  if (!['completed', 'error'].includes(job.status)) {
    job.status = 'cancelled';
    job.stageMessage = 'Upload cancelled by user.';
  }
  job.updatedAt = Date.now();
  job.uploadAbortController?.abort();
  destroyClientSafely(job);
  cleanupJobFiles(job);

  return res.json({ job: sanitizeJob(job) });
});

app.listen(PORT, () => {
  console.log(`NanduRulz upload bridge listening on port ${PORT}`);
});
