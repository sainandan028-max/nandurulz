import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

// 16 MB streamed chunks (exact multiple of 256 KB):
// Fast TCP streaming with minimal 308 handshakes AND quick pause/resume recovery.
const CHUNK_SIZE = 16 * 1024 * 1024;
const STREAM_HIGH_WATER_MARK = 1024 * 1024;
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

export class UploadAuthError extends Error {
  constructor(message = 'Google authorization expired.') {
    super(message);
    this.name = 'UploadAuthError';
  }
}

export class UploadNetworkError extends Error {
  constructor(message = 'Network error during Google Drive upload.') {
    super(message);
    this.name = 'UploadNetworkError';
  }
}

export async function queryResumableOffset(uploadUrl, totalBytes, accessToken, signal) {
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

  if (res.status === 401) {
    throw new UploadAuthError('Google Drive token expired.');
  }

  const errText = await res.text().catch(() => res.statusText);
  const err = new Error(`Could not resume Drive upload (${res.status}): ${errText}`);
  err.statusCode = res.status;
  throw err;
}

/**
 * Explicitly aborts an uncommitted Google Drive resumable upload session
 * so no half-baked upload remains pending on Google's servers.
 */
export async function abortDriveUploadSession(uploadUrl, accessToken) {
  if (!uploadUrl) return;
  try {
    await fetch(uploadUrl, {
      method: 'DELETE',
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
    });
  } catch {
    // Best-effort cleanup
  }
}

/**
 * Deletes a file from Google Drive (used if a job is cancelled right as completion landed).
 */
export async function deleteDriveFile(fileId, accessToken) {
  if (!fileId || !accessToken) return;
  try {
    await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );
  } catch {
    // Best-effort cleanup
  }
}

function streamChunkPut({
  uploadUrl,
  filePath,
  start,
  end,
  totalBytes,
  contentType,
  accessToken,
  signal,
  onBytesSent,
}) {
  return new Promise((resolve, reject) => {
    const chunkLen = end - start + 1;
    const urlObj = new URL(uploadUrl);
    let settled = false;

    const readStream = fs.createReadStream(filePath, {
      start,
      end,
      highWaterMark: STREAM_HIGH_WATER_MARK,
    });

    const req = https.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || 443,
        path: `${urlObj.pathname}${urlObj.search}`,
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Length': String(chunkLen),
          'Content-Range': `bytes ${start}-${end}/${totalBytes}`,
          'Content-Type': contentType,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          cleanup();
          if (settled) return;
          settled = true;
          const bodyText = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode || 0,
            bodyText,
          });
        });
      }
    );

    const onAbort = () => {
      cleanup();
      if (settled) return;
      settled = true;
      const err = new Error('Aborted');
      err.name = 'AbortError';
      req.destroy(err);
      readStream.destroy();
      reject(err);
    };

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('error', (err) => {
      cleanup();
      readStream.destroy();
      if (settled) return;
      settled = true;
      reject(err);
    });

    readStream.on('error', (err) => {
      cleanup();
      req.destroy(err);
      if (settled) return;
      settled = true;
      reject(err);
    });

    readStream.on('data', (buf) => {
      onBytesSent?.(buf.length);
    });

    readStream.pipe(req);
  });
}

function isLikelyNetworkError(err) {
  if (!err) return false;
  const code = err.code || '';
  const msg = String(err.message || '').toLowerCase();
  return (
    ['ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code) ||
    msg.includes('network') ||
    msg.includes('fetch failed') ||
    msg.includes('socket') ||
    msg.includes('timed out')
  );
}

/**
 * Uploads (or resumes uploading) a local file to Google Drive via v3 Resumable Upload.
 * Streams 16 MB chunks from disk for high throughput, low RAM, and fast pause/resume.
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
      if (err instanceof UploadAuthError) throw err;
      if (isLikelyNetworkError(err)) {
        throw new UploadNetworkError(err.message);
      }
      // 404/410 session expired -> create a fresh session
      uploadUrl = null;
      offset = 0;
    }
  }

  if (!uploadUrl) {
    let initResponse;
    try {
      initResponse = await fetch(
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
    } catch (err) {
      if (isCancelled?.()) throw new UploadCancelledError();
      if (isPaused?.()) throw new UploadPausedError();
      throw new UploadNetworkError(err instanceof Error ? err.message : 'Network error initializing Drive upload.');
    }

    if (initResponse.status === 401) {
      throw new UploadAuthError('Google Drive token expired.');
    }
    if (!initResponse.ok) {
      const errText = await initResponse.text().catch(() => initResponse.statusText);
      if (initResponse.status === 429 || initResponse.status >= 500) {
        throw new UploadNetworkError(`Drive temporary error (${initResponse.status}): ${errText}`);
      }
      throw new Error(`Drive upload init failed (${initResponse.status}): ${errText}`);
    }

    uploadUrl = initResponse.headers.get('location');
    if (!uploadUrl) {
      throw new Error('Google Drive did not return a resumable upload session URL.');
    }
    onSessionCreated?.(uploadUrl);
  }

  let smoothedSpeed = 0;

  while (offset < totalBytes) {
    if (isCancelled?.()) throw new UploadCancelledError();
    if (isPaused?.()) throw new UploadPausedError();

    const chunkLen = Math.min(CHUNK_SIZE, totalBytes - offset);
    const rangeEnd = offset + chunkLen - 1;
    let result = null;

    for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
      if (isCancelled?.()) throw new UploadCancelledError();
      if (isPaused?.()) throw new UploadPausedError();

      let sentInChunk = 0;
      let windowBytes = 0;
      let windowStartMs = Date.now();

      try {
        result = await streamChunkPut({
          uploadUrl,
          filePath,
          start: offset,
          end: rangeEnd,
          totalBytes,
          contentType,
          accessToken: getAccessToken(),
          signal: getSignal?.(),
          onBytesSent: (n) => {
            sentInChunk += n;
            windowBytes += n;
            const now = Date.now();
            const dt = (now - windowStartMs) / 1000;
            if (dt >= 0.45) {
              const instant = windowBytes / dt;
              smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.45 + instant * 0.55 : instant;
              windowBytes = 0;
              windowStartMs = now;
              const liveOffset = Math.min(offset + sentInChunk, totalBytes);
              onProgress?.(liveOffset, totalBytes, Math.round(smoothedSpeed));
            }
          },
        });
      } catch (err) {
        if (isCancelled?.()) throw new UploadCancelledError();
        if (isPaused?.()) throw new UploadPausedError();
        if (attempt < MAX_CHUNK_RETRIES) {
          try {
            const st = await queryResumableOffset(uploadUrl, totalBytes, getAccessToken(), getSignal?.());
            if (st.completed) {
              onProgress?.(totalBytes, totalBytes, Math.round(smoothedSpeed));
              return st.completed;
            }
            if (st.offset > offset) {
              offset = st.offset;
              break;
            }
          } catch {
            // Retry same offset
          }
          await sleep(1500 * attempt);
          continue;
        }
        throw new UploadNetworkError(err instanceof Error ? err.message : 'Network error during chunk upload.');
      }

      if (result.status === 401) {
        throw new UploadAuthError('Google Drive token expired.');
      }

      if (result.status === 308 || (result.status >= 200 && result.status < 300)) {
        offset += chunkLen;
        onProgress?.(offset, totalBytes, Math.round(smoothedSpeed));
        break;
      }

      if ((result.status === 429 || result.status >= 500) && attempt < MAX_CHUNK_RETRIES) {
        await sleep(1500 * attempt);
        continue;
      }

      if (result.status === 429 || result.status >= 500) {
        throw new UploadNetworkError(`Drive temporary error (${result.status}): ${result.bodyText}`);
      }

      throw new Error(`Drive chunk upload failed (${result.status}): ${result.bodyText}`);
    }

    if (result && result.status >= 200 && result.status < 300) {
      return JSON.parse(result.bodyText);
    }
  }

  throw new Error('Drive upload ended without completion confirmation.');
}
