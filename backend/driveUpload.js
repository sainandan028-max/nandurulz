import fs from 'node:fs';
import path from 'node:path';

const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB (multiple of 256 KB, responsive progress & pause/cancel)
const MAX_CHUNK_RETRIES = 3;

export function guessVideoMimeType(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case '.mp4':
    case '.m4v':
      return 'video/mp4';
    case '.mkv':
      return 'video/x-matroska';
    case '.webm':
      return 'video/webm';
    case '.mov':
      return 'video/quicktime';
    case '.avi':
      return 'video/x-msvideo';
    case '.mpeg':
    case '.mpg':
      return 'video/mpeg';
    default:
      return 'application/octet-stream';
  }
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class UploadPausedError extends Error {
  constructor() {
    super('Upload paused.');
    this.name = 'UploadPausedError';
  }
}

export class UploadCancelledError extends Error {
  constructor() {
    super('Upload cancelled.');
    this.name = 'UploadCancelledError';
  }
}

async function queryResumableOffset(uploadUrl, totalBytes, accessToken, signal) {
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    signal,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Length': '0',
      'Content-Range': `bytes */${totalBytes}`,
    },
  });

  if (res.ok) {
    const completed = await res.json().catch(() => null);
    return { offset: totalBytes, completed };
  }

  if (res.status === 308) {
    const range = res.headers.get('range');
    if (range) {
      const match = range.match(/bytes=0-(\d+)/);
      if (match) {
        return { offset: Number(match[1]) + 1, completed: null };
      }
    }
    return { offset: 0, completed: null };
  }

  const errText = await res.text().catch(() => res.statusText);
  throw new Error(`Could not resume Drive upload (${res.status}): ${errText}`);
}

/**
 * Uploads (or resumes uploading) a local file to Google Drive via v3 Resumable Upload.
 * Streams in 4 MB chunks to stay well within Render's 512 MB RAM limit and reports exact speed & bytes.
 */
export async function uploadFileToDrive({
  filePath,
  fileName,
  mimeType,
  folderId,
  existingUploadUrl,
  onSessionCreated,
  getAccessToken,
  onProgress,
  isPaused,
  isCancelled,
  getSignal,
}) {
  const stat = await fs.promises.stat(filePath);
  const totalBytes = stat.size;
  if (totalBytes <= 0) {
    throw new Error('Downloaded file is empty.');
  }

  const contentType = mimeType || guessVideoMimeType(fileName);
  let uploadUrl = existingUploadUrl || null;
  let offset = 0;

  if (uploadUrl) {
    try {
      const status = await queryResumableOffset(uploadUrl, totalBytes, getAccessToken(), getSignal?.());
      if (status.completed) {
        onProgress?.(totalBytes, totalBytes, 0);
        return status.completed;
      }
      offset = status.offset;
      onProgress?.(offset, totalBytes, 0);
    } catch (err) {
      if (isCancelled?.()) throw new UploadCancelledError();
      if (isPaused?.()) throw new UploadPausedError();
      uploadUrl = null;
      offset = 0;
    }
  }

  if (!uploadUrl) {
    const initResponse = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,size',
      {
        method: 'POST',
        signal: getSignal?.(),
        headers: {
          Authorization: `Bearer ${getAccessToken()}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Length': String(totalBytes),
          'X-Upload-Content-Type': contentType,
        },
        body: JSON.stringify({
          name: fileName,
          parents: folderId ? [folderId] : undefined,
        }),
      }
    );

    if (!initResponse.ok) {
      const errText = await initResponse.text().catch(() => initResponse.statusText);
      throw new Error(`Drive upload init failed (${initResponse.status}): ${errText}`);
    }

    uploadUrl = initResponse.headers.get('location');
    if (!uploadUrl) {
      throw new Error('Google Drive did not return a resumable upload session URL.');
    }
    onSessionCreated?.(uploadUrl);
  }

  const fh = await fs.promises.open(filePath, 'r');
  let smoothedSpeed = 0;

  try {
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);

    while (offset < totalBytes) {
      if (isCancelled?.()) throw new UploadCancelledError();
      if (isPaused?.()) throw new UploadPausedError();

      const bytesToRead = Math.min(CHUNK_SIZE, totalBytes - offset);
      const { bytesRead } = await fh.read(buffer, 0, bytesToRead, offset);
      if (bytesRead <= 0) break;

      const chunk = buffer.subarray(0, bytesRead);
      const rangeEnd = offset + bytesRead - 1;
      let chunkResponse = null;
      const chunkStartMs = Date.now();

      for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
        if (isCancelled?.()) throw new UploadCancelledError();
        if (isPaused?.()) throw new UploadPausedError();

        try {
          chunkResponse = await fetch(uploadUrl, {
            method: 'PUT',
            signal: getSignal?.(),
            headers: {
              Authorization: `Bearer ${getAccessToken()}`,
              'Content-Length': String(bytesRead),
              'Content-Range': `bytes ${offset}-${rangeEnd}/${totalBytes}`,
              'Content-Type': contentType,
            },
            body: chunk,
          });
        } catch (err) {
          if (isCancelled?.()) throw new UploadCancelledError();
          if (isPaused?.()) throw new UploadPausedError();
          if (attempt < MAX_CHUNK_RETRIES) {
            await sleep(1000 * attempt);
            continue;
          }
          throw err;
        }

        if (chunkResponse.status === 308 || chunkResponse.ok) {
          break;
        }

        if ((chunkResponse.status === 429 || chunkResponse.status >= 500) && attempt < MAX_CHUNK_RETRIES) {
          await sleep(1000 * attempt);
          continue;
        }

        const errBody = await chunkResponse.text().catch(() => chunkResponse.statusText);
        throw new Error(`Drive chunk upload failed (${chunkResponse.status}): ${errBody}`);
      }

      const elapsedSec = Math.max(0.05, (Date.now() - chunkStartMs) / 1000);
      const instantSpeed = bytesRead / elapsedSec;
      smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.4 + instantSpeed * 0.6 : instantSpeed;

      offset += bytesRead;
      onProgress?.(offset, totalBytes, Math.round(smoothedSpeed));

      if (chunkResponse && chunkResponse.ok) {
        const result = await chunkResponse.json();
        return result;
      }
    }

    throw new Error('Drive upload ended without completion confirmation.');
  } finally {
    await fh.close();
  }
}
