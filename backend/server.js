import express from 'express';
import cors from 'cors';
import WebTorrent from 'webtorrent';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { uploadFileToDrive, guessVideoMimeType } from './driveUpload.js';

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

/** @type {Map<string, any>} */
const jobs = new Map();

function sanitizeJob(job) {
  return {
    id: job.id,
    status: job.status,
    stageMessage: job.stageMessage,
    fileName: job.fileName,
    totalBytes: job.totalBytes,
    downloadedBytes: job.downloadedBytes,
    downloadProgress: job.downloadProgress,
    downloadSpeed: job.downloadSpeed,
    numPeers: job.numPeers,
    uploadedBytes: job.uploadedBytes,
    uploadProgress: job.uploadProgress,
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

  // Prefer non-sample files and pick the largest video file
  const nonSamples = videoFiles.filter((f) => !/\bsample\b/i.test(f.name));
  const pool = nonSamples.length > 0 ? nonSamples : videoFiles;
  return pool.sort((a, b) => b.length - a.length)[0];
}

function cleanupJobFiles(job) {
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

async function runTorrentJob(job, torrentSource) {
  const client = new WebTorrent();
  job.client = client;

  client.on('error', (err) => {
    if (job.cancelled || job.status === 'completed') return;
    job.status = 'error';
    job.error = err instanceof Error ? err.message : String(err);
    job.stageMessage = 'Torrent client error.';
    job.updatedAt = Date.now();
    destroyClientSafely(job);
    cleanupJobFiles(job);
  });

  const torrent = client.add(torrentSource, { path: job.tempDir });
  job.torrent = torrent;

  const updateProgressFromTorrent = (targetFile) => {
    if (job.cancelled) return;
    const total = targetFile ? targetFile.length : torrent.length || 0;
    const downloaded = targetFile ? targetFile.downloaded : torrent.downloaded || 0;
    const pct = total > 0 ? Math.min(100, Math.round((downloaded / total) * 1000) / 10) : 0;

    job.totalBytes = total;
    job.downloadedBytes = downloaded;
    job.downloadProgress = pct;
    job.downloadSpeed = torrent.downloadSpeed || 0;
    job.numPeers = torrent.numPeers || 0;
    job.updatedAt = Date.now();
  };

  torrent.on('error', (err) => {
    if (job.cancelled || job.status === 'completed') return;
    job.status = 'error';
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
      torrent.deselect(0, torrent.pieces.length - 1, false);
    }
    for (const f of torrent.files) {
      f.deselect();
    }
    targetFile.select();

    const ext = path.extname(targetFile.name);
    const desiredName = job.customTitle
      ? `${job.customTitle.replace(/[\\/:*?"<>|]/g, '').trim()}${ext}`
      : path.basename(targetFile.name);

    job.targetFile = targetFile;
    job.fileName = desiredName;
    job.totalBytes = targetFile.length;
    job.status = 'downloading';
    job.stageMessage = `Downloading "${desiredName}" from peers...`;
    job.updatedAt = Date.now();

    let uploadStarted = false;

    const startDriveUploadIfReady = async () => {
      if (uploadStarted || job.cancelled) return;
      if (!targetFile.done && targetFile.progress < 1) return;

      uploadStarted = true;
      updateProgressFromTorrent(targetFile);
      job.downloadProgress = 100;
      job.status = 'uploading';
      job.stageMessage = `Uploading "${desiredName}" to Google Drive...`;
      job.updatedAt = Date.now();

      const localFilePath = path.join(job.tempDir, targetFile.path);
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

      try {
        const driveResult = await uploadFileToDrive({
          filePath: localFilePath,
          fileName: desiredName,
          mimeType: guessVideoMimeType(desiredName),
          folderId: job.folderId,
          getAccessToken: () => job.accessToken,
          isCancelled: () => job.cancelled,
          onProgress: (uploadedBytes, totalBytes) => {
            job.uploadedBytes = uploadedBytes;
            job.uploadProgress = totalBytes > 0 ? Math.min(100, Math.round((uploadedBytes / totalBytes) * 1000) / 10) : 0;
            job.updatedAt = Date.now();
          },
        });

        if (!job.cancelled) {
          job.status = 'completed';
          job.uploadProgress = 100;
          job.driveFileId = driveResult.id;
          job.stageMessage = `"${desiredName}" is now in your Google Drive library!`;
          job.updatedAt = Date.now();
        }
      } catch (err) {
        if (!job.cancelled) {
          job.status = 'error';
          job.error = err instanceof Error ? err.message : String(err);
          job.stageMessage = 'Google Drive upload failed.';
          job.updatedAt = Date.now();
        }
      } finally {
        cleanupJobFiles(job);
      }
    };

    job.progressTimer = setInterval(() => {
      updateProgressFromTorrent(targetFile);
      if (targetFile.done || targetFile.progress >= 1) {
        startDriveUploadIfReady();
      }
    }, 1000);

    torrent.on('done', () => {
      startDriveUploadIfReady();
    });
  });
}

app.get('/health', (_req, res) => {
  const activeCount = Array.from(jobs.values()).filter((j) =>
    ['metadata', 'downloading', 'uploading'].includes(j.status)
  ).length;
  res.json({
    ok: true,
    service: 'nandurules-upload-bridge',
    requiresSecret: Boolean(UPLOAD_SECRET),
    activeJobs: activeCount,
  });
});

app.get('/api/jobs', requireSecret, (_req, res) => {
  const list = Array.from(jobs.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(sanitizeJob);
  res.json({ jobs: list });
});

app.get('/api/jobs/:id', requireSecret, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }
  return res.json({ job: sanitizeJob(job) });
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
    stageMessage: 'Connecting to torrent peers & fetching metadata...',
    fileName: customTitle ? String(customTitle).trim() : 'Fetching torrent info...',
    customTitle: typeof customTitle === 'string' ? customTitle.trim() : '',
    folderId: targetFolderId,
    accessToken: accessToken.trim(),
    tempDir,
    totalBytes: 0,
    downloadedBytes: 0,
    downloadProgress: 0,
    downloadSpeed: 0,
    numPeers: 0,
    uploadedBytes: 0,
    uploadProgress: 0,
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

  runTorrentJob(job, torrentSource);

  return res.status(202).json({ job: sanitizeJob(job) });
});

app.delete('/api/jobs/:id', requireSecret, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }

  job.cancelled = true;
  if (!['completed', 'error'].includes(job.status)) {
    job.status = 'cancelled';
    job.stageMessage = 'Upload cancelled by user.';
  }
  job.updatedAt = Date.now();
  destroyClientSafely(job);
  cleanupJobFiles(job);

  return res.json({ job: sanitizeJob(job) });
});

app.listen(PORT, () => {
  console.log(`NanduRulz upload bridge listening on port ${PORT}`);
});
