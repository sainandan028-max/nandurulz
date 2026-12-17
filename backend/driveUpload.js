import fs from 'node:fs';
import path from 'node:path';

const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB (must be a multiple of 256 KB for Google Drive)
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

/**
 * Uploads a local file to a Google Drive folder using Google Drive v3 Resumable Upload.
 * Streams in 8 MB chunks to stay well within Render's 512 MB RAM limit.
 */
export async function uploadFileToDrive({
  filePath,
  fileName,
  mimeType,
  folderId,
  getAccessToken,
  onProgress,
  isCancelled,
}) {
  const stat = await fs.promises.stat(filePath);
  const totalBytes = stat.size;
  if (totalBytes <= 0) {
    throw new Error('Downloaded file is empty.');
  }

  const contentType = mimeType || guessVideoMimeType(fileName);
  const initialToken = getAccessToken();

  // Step 1: Initiate resumable upload session
  const initResponse = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,size',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${initialToken}`,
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

  const uploadUrl = initResponse.headers.get('location');
  if (!uploadUrl) {
    throw new Error('Google Drive did not return a resumable upload session URL.');
  }

  // Step 2: Upload chunks sequentially from disk
  const fh = await fs.promises.open(filePath, 'r');
  try {
    let offset = 0;
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);

    while (offset < totalBytes) {
      if (isCancelled?.()) {
        throw new Error('Upload cancelled.');
      }

      const bytesToRead = Math.min(CHUNK_SIZE, totalBytes - offset);
      const { bytesRead } = await fh.read(buffer, 0, bytesToRead, offset);
      if (bytesRead <= 0) break;

      const chunk = buffer.subarray(0, bytesRead);
      const rangeEnd = offset + bytesRead - 1;
      let chunkResponse = null;

      for (let attempt = 1; attempt <= MAX_CHUNK_RETRIES; attempt++) {
        if (isCancelled?.()) {
          throw new Error('Upload cancelled.');
        }

        const token = getAccessToken();
        chunkResponse = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Length': String(bytesRead),
            'Content-Range': `bytes ${offset}-${rangeEnd}/${totalBytes}`,
            'Content-Type': contentType,
          },
          body: chunk,
        });

        // 308 = chunk accepted, continue; 200/201 = final chunk completed
        if (chunkResponse.status === 308 || chunkResponse.ok) {
          break;
        }

        // Retry transient rate limit or server errors
        if ((chunkResponse.status === 429 || chunkResponse.status >= 500) && attempt < MAX_CHUNK_RETRIES) {
          await sleep(1000 * attempt);
          continue;
        }

        const errBody = await chunkResponse.text().catch(() => chunkResponse.statusText);
        throw new Error(`Drive chunk upload failed (${chunkResponse.status}): ${errBody}`);
      }

      offset += bytesRead;
      onProgress?.(offset, totalBytes);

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
