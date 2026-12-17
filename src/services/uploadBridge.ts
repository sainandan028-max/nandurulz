import appConfig from '../config/appConfig';

export interface UploadJob {
  id: string;
  status: 'metadata' | 'downloading' | 'uploading' | 'paused' | 'completed' | 'error' | 'cancelled';
  pausedStage: 'downloading' | 'uploading' | null;
  stageMessage: string;
  fileName: string;
  totalBytes: number;
  downloadedBytes: number;
  downloadProgress: number;
  downloadSpeed: number;
  numPeers: number;
  uploadedBytes: number;
  uploadProgress: number;
  uploadSpeed: number;
  serverDiskBytes: number;
  driveFileId: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface BridgeHealth {
  ok: boolean;
  service: string;
  requiresSecret: boolean;
  activeJobs: number;
  totalServerDiskBytes: number;
}

export interface JobsListResponse {
  jobs: UploadJob[];
  totalServerDiskBytes: number;
}

const BRIDGE_URL_KEY = 'nandurules_uploadBridgeUrl';
const BRIDGE_SECRET_KEY = 'nandurules_uploadBridgeSecret';
const ACTIVE_UPLOAD_FLAG_KEY = 'nandurules_hasActiveUpload';

export function getSavedBridgeUrl(): string {
  return (localStorage.getItem(BRIDGE_URL_KEY) || appConfig.uploadBridgeUrl || '').trim();
}

export function saveBridgeUrl(url: string): string {
  const normalized = url.trim().replace(/\/+$/, '');
  localStorage.setItem(BRIDGE_URL_KEY, normalized);
  return normalized;
}

export function getSavedBridgeSecret(): string {
  return localStorage.getItem(BRIDGE_SECRET_KEY) || '';
}

export function saveBridgeSecret(secret: string): void {
  localStorage.setItem(BRIDGE_SECRET_KEY, secret);
}

export function setActiveUploadFlag(active: boolean): void {
  if (active) {
    localStorage.setItem(ACTIVE_UPLOAD_FLAG_KEY, '1');
  } else {
    localStorage.removeItem(ACTIVE_UPLOAD_FLAG_KEY);
  }
  window.dispatchEvent(new CustomEvent('upload-jobs-changed'));
}

export function hasActiveUploadFlag(): boolean {
  return localStorage.getItem(ACTIVE_UPLOAD_FLAG_KEY) === '1';
}

export function isJobInProgress(job: UploadJob): boolean {
  return ['metadata', 'downloading', 'uploading', 'paused'].includes(job.status);
}

function buildHeaders(secret?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (secret && secret.trim()) {
    headers['x-upload-secret'] = secret.trim();
  }
  return headers;
}

/**
 * Wakes up a sleeping Render free-tier server by polling /health with retries.
 */
export async function wakeBridgeServer(
  baseUrl: string,
  onAttempt?: (attempt: number, maxAttempts: number) => void
): Promise<BridgeHealth> {
  const url = baseUrl.trim().replace(/\/+$/, '');
  if (!url) {
    throw new Error('Please enter your Render backend URL first.');
  }

  const maxAttempts = 6; // up to ~60s total for Render cold starts
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    onAttempt?.(attempt, maxAttempts);
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(`${url}/health`, {
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Server responded with ${response.status}`);
      }
      return (await response.json()) as BridgeHealth;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error('Could not reach Render server.');
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 3000));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error('Render backend did not respond in time.');
}

export async function createTorrentUploadJob(params: {
  baseUrl: string;
  secret?: string;
  magnetUri?: string;
  torrentBase64?: string;
  customTitle?: string;
  folderId: string;
  accessToken: string;
}): Promise<UploadJob> {
  const url = params.baseUrl.trim().replace(/\/+$/, '');
  const response = await fetch(`${url}/api/jobs`, {
    method: 'POST',
    headers: buildHeaders(params.secret),
    body: JSON.stringify({
      magnetUri: params.magnetUri,
      torrentBase64: params.torrentBase64,
      customTitle: params.customTitle,
      folderId: params.folderId,
      accessToken: params.accessToken,
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Upload server error (${response.status})`);
  }
  setActiveUploadFlag(true);
  return data.job as UploadJob;
}

export async function fetchTorrentJobStatus(
  baseUrl: string,
  jobId: string,
  secret?: string
): Promise<{ job: UploadJob; totalServerDiskBytes: number }> {
  const url = baseUrl.trim().replace(/\/+$/, '');
  const response = await fetch(`${url}/api/jobs/${encodeURIComponent(jobId)}`, {
    headers: buildHeaders(secret),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Failed to fetch job (${response.status})`);
  }
  return {
    job: data.job as UploadJob,
    totalServerDiskBytes: Number(data.totalServerDiskBytes || 0),
  };
}

export async function listTorrentJobs(
  baseUrl: string,
  secret?: string
): Promise<JobsListResponse> {
  const url = baseUrl.trim().replace(/\/+$/, '');
  const response = await fetch(`${url}/api/jobs`, {
    headers: buildHeaders(secret),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Failed to list jobs (${response.status})`);
  }
  return {
    jobs: (data.jobs || []) as UploadJob[],
    totalServerDiskBytes: Number(data.totalServerDiskBytes || 0),
  };
}

export async function pauseTorrentJob(
  baseUrl: string,
  jobId: string,
  secret?: string
): Promise<UploadJob> {
  const url = baseUrl.trim().replace(/\/+$/, '');
  const response = await fetch(`${url}/api/jobs/${encodeURIComponent(jobId)}/pause`, {
    method: 'POST',
    headers: buildHeaders(secret),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Failed to pause job (${response.status})`);
  }
  return data.job as UploadJob;
}

export async function resumeTorrentJob(
  baseUrl: string,
  jobId: string,
  accessToken?: string | null,
  secret?: string
): Promise<UploadJob> {
  const url = baseUrl.trim().replace(/\/+$/, '');
  const response = await fetch(`${url}/api/jobs/${encodeURIComponent(jobId)}/resume`, {
    method: 'POST',
    headers: buildHeaders(secret),
    body: JSON.stringify(accessToken ? { accessToken } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Failed to resume job (${response.status})`);
  }
  setActiveUploadFlag(true);
  return data.job as UploadJob;
}

export async function cancelTorrentJob(
  baseUrl: string,
  jobId: string,
  secret?: string
): Promise<UploadJob> {
  const url = baseUrl.trim().replace(/\/+$/, '');
  const response = await fetch(`${url}/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    headers: buildHeaders(secret),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Failed to cancel job (${response.status})`);
  }
  return data.job as UploadJob;
}

export async function updateJobAccessToken(
  baseUrl: string,
  jobId: string,
  accessToken: string,
  secret?: string
): Promise<void> {
  const url = baseUrl.trim().replace(/\/+$/, '');
  await fetch(`${url}/api/jobs/${encodeURIComponent(jobId)}/token`, {
    method: 'POST',
    headers: buildHeaders(secret),
    body: JSON.stringify({ accessToken }),
  }).catch(() => {});
}

/**
 * Direct browser-to-Google-Drive upload (no Render backend needed for local files).
 * Supports live speed calculation and cancellation via AbortSignal.
 */
export async function uploadLocalFileToDrive(params: {
  file: File;
  fileName?: string;
  folderId: string;
  accessToken: string;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number, speedBytesPerSec: number) => void;
}): Promise<{ id: string; name: string }> {
  const { file, folderId, accessToken, signal, onProgress } = params;
  const targetName = params.fileName?.trim() || file.name;
  const mimeType = file.type || 'video/mp4';

  const initRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name',
    {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(file.size),
        'X-Upload-Content-Type': mimeType,
      },
      body: JSON.stringify({
        name: targetName,
        parents: [folderId],
      }),
    }
  );

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => initRes.statusText);
    throw new Error(`Drive upload failed (${initRes.status}): ${errText}`);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) {
    throw new Error('Google Drive did not return an upload URL.');
  }

  return await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl);
    xhr.setRequestHeader('Content-Type', mimeType);

    let lastTime = Date.now();
    let lastLoaded = 0;
    let smoothedSpeed = 0;

    const handleAbort = () => {
      xhr.abort();
      reject(new Error('Upload cancelled.'));
    };
    if (signal) {
      if (signal.aborted) {
        handleAbort();
        return;
      }
      signal.addEventListener('abort', handleAbort, { once: true });
    }

    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const now = Date.now();
      const dt = (now - lastTime) / 1000;
      if (dt >= 0.35) {
        const instantSpeed = (e.loaded - lastLoaded) / dt;
        smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.4 + instantSpeed * 0.6 : instantSpeed;
        lastTime = now;
        lastLoaded = e.loaded;
      }
      onProgress?.(e.loaded, e.total, Math.max(0, Math.round(smoothedSpeed)));
    };

    xhr.onload = () => {
      signal?.removeEventListener('abort', handleAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          resolve({ id: '', name: targetName });
        }
      } else {
        reject(new Error(`Drive upload failed (${xhr.status}): ${xhr.responseText || xhr.statusText}`));
      }
    };

    xhr.onerror = () => {
      signal?.removeEventListener('abort', handleAbort);
      reject(new Error('Network error while uploading to Google Drive.'));
    };
    xhr.send(file);
  });
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, idx);
  return `${val.toFixed(idx >= 2 ? 2 : 0)} ${units[idx]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0) return '0 KB/s';
  return `${formatBytes(bytesPerSec)}/s`;
}
