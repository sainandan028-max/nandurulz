import appConfig from '../config/appConfig';

export interface UploadJob {
  id: string;
  status: 'metadata' | 'downloading' | 'uploading' | 'paused' | 'completed' | 'error' | 'cancelled';
  pausedStage: 'downloading' | 'uploading' | null;
  pausedReason?: 'user' | 'network' | 'auth' | null;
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
const TRANSFER_HISTORY_KEY = 'nandurules_transferHistory';
const MAX_HISTORY_ITEMS = 30;
const DIRECT_CHUNK_SIZE = 16 * 1024 * 1024; // 16 MB chunks for browser resumable upload

export interface TransferHistoryItem {
  id: string;
  fileName: string;
  status: 'completed' | 'cancelled' | 'error';
  totalBytes: number;
  driveFileId: string | null;
  error: string | null;
  source: 'cloud' | 'render' | 'direct';
  finishedAt: number;
}

export function getTransferHistory(): TransferHistoryItem[] {
  try {
    const raw = localStorage.getItem(TRANSFER_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is TransferHistoryItem =>
        Boolean(x) && typeof x === 'object' && typeof x.fileName === 'string' && typeof x.id === 'string'
    );
  } catch {
    return [];
  }
}

export function recordTransferHistory(item: TransferHistoryItem): TransferHistoryItem[] {
  const existing = getTransferHistory();
  const filtered = existing.filter((x) => x.id !== item.id);
  const next = [item, ...filtered].slice(0, MAX_HISTORY_ITEMS);
  try {
    localStorage.setItem(TRANSFER_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
  window.dispatchEvent(new CustomEvent('transfer-history-updated'));
  return next;
}

export function clearTransferHistory(): void {
  localStorage.removeItem(TRANSFER_HISTORY_KEY);
  window.dispatchEvent(new CustomEvent('transfer-history-updated'));
}

export function getSavedBridgeUrl(): string {
  const stored = (localStorage.getItem(BRIDGE_URL_KEY) || '').trim();
  const builtIn = (appConfig.uploadBridgeUrl || '').trim();
  // Auto-switch away from paused HF Space URL back to the working Render server
  if (!stored || stored === 'https://jaisriramnandu-nandurulz-bridge.hf.space') {
    if (stored && builtIn) {
      localStorage.setItem(BRIDGE_URL_KEY, builtIn);
    }
    return builtIn;
  }
  return stored;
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
  return Boolean(job) && ['metadata', 'downloading', 'uploading', 'paused'].includes(job.status);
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
    throw new Error('Please enter your Cloud Upload Server URL first.');
  }

  const maxAttempts = 6;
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
      lastError = err instanceof Error ? err : new Error('Could not reach cloud upload server.');
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 3000));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error('Cloud upload server did not respond in time.');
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
    jobs: Array.isArray(data.jobs) ? (data.jobs.filter(Boolean) as UploadJob[]) : [],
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
): Promise<UploadJob | null> {
  const url = baseUrl.trim().replace(/\/+$/, '');
  try {
    const res = await fetch(`${url}/api/jobs/${encodeURIComponent(jobId)}/token`, {
      method: 'POST',
      headers: buildHeaders(secret),
      body: JSON.stringify({ accessToken }),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => ({}));
    return (data.job as UploadJob) || null;
  } catch {
    return null;
  }
}

export interface DirectUploadState {
  status: 'idle' | 'uploading' | 'paused' | 'completed' | 'cancelled' | 'error';
  pausedReason: 'user' | 'network' | null;
  loadedBytes: number;
  totalBytes: number;
  progress: number;
  speed: number;
  message: string;
  error: string | null;
  driveFileId: string | null;
}

/**
 * Resumable chunked local-file uploader to Google Drive (no Render needed).
 * Supports Pause, instant Resume, auto-pause/resume on network drop, and clean Drive session abort on Cancel.
 */
export class DirectResumableUploader {
  private file: File;
  private fileName: string;
  private folderId: string;
  private getAccessToken: () => Promise<string | null>;
  private onStateChange: (state: DirectUploadState) => void;

  private uploadUrl: string | null = null;
  private offset = 0;
  private activeXhr: XMLHttpRequest | null = null;
  private paused = false;
  private cancelled = false;
  private createdFileId: string | null = null;
  private onlineListener: (() => void) | null = null;
  private offlineListener: (() => void) | null = null;
  private retryTimer: number | null = null;

  constructor(params: {
    file: File;
    fileName?: string;
    folderId: string;
    getAccessToken: () => Promise<string | null>;
    onStateChange: (state: DirectUploadState) => void;
  }) {
    this.file = params.file;
    this.fileName = params.fileName?.trim() || params.file.name;
    this.folderId = params.folderId;
    this.getAccessToken = params.getAccessToken;
    this.onStateChange = params.onStateChange;
  }

  private emit(partial: Partial<DirectUploadState>) {
    const loaded = partial.loadedBytes ?? this.offset;
    const total = this.file.size;
    const progress = total > 0 ? Math.min(100, Math.round((loaded / total) * 1000) / 10) : 0;
    this.onStateChange({
      status: 'uploading',
      pausedReason: null,
      loadedBytes: loaded,
      totalBytes: total,
      progress,
      speed: 0,
      message: '',
      error: null,
      driveFileId: this.createdFileId,
      ...partial,
    });
  }

  private attachNetworkListeners() {
    this.detachNetworkListeners();
    this.offlineListener = () => {
      if (!this.cancelled && !this.paused && this.activeXhr) {
        this.pause('network');
      }
    };
    this.onlineListener = () => {
      if (!this.cancelled && this.paused) {
        void this.resume();
      }
    };
    window.addEventListener('offline', this.offlineListener);
    window.addEventListener('online', this.onlineListener);
  }

  private detachNetworkListeners() {
    if (this.offlineListener) {
      window.removeEventListener('offline', this.offlineListener);
      this.offlineListener = null;
    }
    if (this.onlineListener) {
      window.removeEventListener('online', this.onlineListener);
      this.onlineListener = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  async start(): Promise<void> {
    this.paused = false;
    this.cancelled = false;
    this.attachNetworkListeners();
    await this.runUploadLoop();
  }

  pause(reason: 'user' | 'network' = 'user'): void {
    if (this.cancelled || this.paused) return;
    this.paused = true;
    this.activeXhr?.abort();
    this.activeXhr = null;
    this.emit({
      status: 'paused',
      pausedReason: reason,
      speed: 0,
      message:
        reason === 'network'
          ? 'Network lost — paused. Will auto-resume when back online.'
          : 'Upload paused. Click Resume to continue without losing progress.',
    });

    if (reason === 'network') {
      this.scheduleAutoRetry();
    }
  }

  private scheduleAutoRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => {
      if (this.cancelled || !this.paused) return;
      if (navigator.onLine) {
        void this.resume();
      } else {
        this.scheduleAutoRetry();
      }
    }, 6000);
  }

  async resume(): Promise<void> {
    if (this.cancelled) return;
    this.paused = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    await this.runUploadLoop();
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    this.paused = false;
    this.detachNetworkListeners();
    this.activeXhr?.abort();
    this.activeXhr = null;

    const token = await this.getAccessToken().catch(() => null);
    if (this.uploadUrl) {
      try {
        await fetch(this.uploadUrl, {
          method: 'DELETE',
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });
      } catch {
        // Best-effort abort
      }
      this.uploadUrl = null;
    }

    if (this.createdFileId && token) {
      try {
        await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(this.createdFileId)}?supportsAllDrives=true`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }
        );
      } catch {
        // Best-effort delete
      }
      this.createdFileId = null;
    }

    this.offset = 0;
    this.emit({
      status: 'cancelled',
      loadedBytes: 0,
      progress: 0,
      speed: 0,
      message: 'Cancelled — partial upload removed.',
    });
  }

  private async queryConfirmedOffset(token: string): Promise<{ offset: number; completedId?: string }> {
    if (!this.uploadUrl) return { offset: 0 };
    const res = await fetch(this.uploadUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Length': '0',
        'Content-Range': `bytes */${this.file.size}`,
      },
    });
    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      return { offset: this.file.size, completedId: json.id || '' };
    }
    if (res.status === 308) {
      const range = res.headers.get('range');
      if (range) {
        const match = range.match(/bytes=0-(\d+)/);
        if (match) return { offset: Number(match[1]) + 1 };
      }
      return { offset: 0 };
    }
    throw new Error(`Session check returned ${res.status}`);
  }

  private async runUploadLoop(): Promise<void> {
    const mimeType = this.file.type || 'video/mp4';
    const total = this.file.size;

    const token = await this.getAccessToken();
    if (!token) {
      this.emit({
        status: 'paused',
        pausedReason: 'user',
        message: 'Google Sign-In required to upload.',
      });
      this.paused = true;
      return;
    }

    try {
      if (this.uploadUrl) {
        try {
          const check = await this.queryConfirmedOffset(token);
          if (check.completedId !== undefined) {
            this.createdFileId = check.completedId || null;
            this.offset = total;
            this.detachNetworkListeners();
            this.emit({
              status: 'completed',
              loadedBytes: total,
              progress: 100,
              message: `"${this.fileName}" uploaded to Google Drive!`,
              driveFileId: this.createdFileId,
            });
            return;
          }
          this.offset = check.offset;
        } catch {
          if (!navigator.onLine) {
            this.pause('network');
            return;
          }
          this.uploadUrl = null;
          this.offset = 0;
        }
      }

      if (!this.uploadUrl) {
        const initRes = await fetch(
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json; charset=UTF-8',
              'X-Upload-Content-Length': String(total),
              'X-Upload-Content-Type': mimeType,
            },
            body: JSON.stringify({
              name: this.fileName,
              parents: [this.folderId],
            }),
          }
        );

        if (!initRes.ok) {
          const errText = await initRes.text().catch(() => initRes.statusText);
          throw new Error(`Drive upload failed (${initRes.status}): ${errText}`);
        }

        const location = initRes.headers.get('location');
        if (!location) {
          throw new Error('Google Drive did not return an upload URL.');
        }
        this.uploadUrl = location;
      }

      let smoothedSpeed = 0;

      while (this.offset < total) {
        if (this.cancelled || this.paused) return;

        const chunkEnd = Math.min(total, this.offset + DIRECT_CHUNK_SIZE);
        const slice = this.file.slice(this.offset, chunkEnd);
        const rangeHeader = `bytes ${this.offset}-${chunkEnd - 1}/${total}`;

        const chunkResult = await new Promise<{ status: number; responseText: string }>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          this.activeXhr = xhr;
          xhr.open('PUT', this.uploadUrl!);
          xhr.setRequestHeader('Content-Type', mimeType);
          xhr.setRequestHeader('Content-Range', rangeHeader);

          let lastTime = Date.now();
          let lastLoaded = 0;

          xhr.upload.onprogress = (e) => {
            if (!e.lengthComputable || this.paused || this.cancelled) return;
            const now = Date.now();
            const dt = (now - lastTime) / 1000;
            if (dt >= 0.35) {
              const instant = (e.loaded - lastLoaded) / dt;
              smoothedSpeed = smoothedSpeed > 0 ? smoothedSpeed * 0.45 + instant * 0.55 : instant;
              lastTime = now;
              lastLoaded = e.loaded;
            }
            this.emit({
              status: 'uploading',
              loadedBytes: Math.min(total, this.offset + e.loaded),
              speed: Math.max(0, Math.round(smoothedSpeed)),
              message: `Uploading "${this.fileName}"...`,
            });
          };

          xhr.onload = () => {
            this.activeXhr = null;
            resolve({ status: xhr.status, responseText: xhr.responseText });
          };

          xhr.onerror = () => {
            this.activeXhr = null;
            reject(new Error('Network error'));
          };

          xhr.onabort = () => {
            this.activeXhr = null;
            reject(new Error('Aborted'));
          };

          xhr.send(slice);
        });

        if (chunkResult.status === 308) {
          this.offset = chunkEnd;
          this.emit({
            status: 'uploading',
            loadedBytes: this.offset,
            speed: Math.max(0, Math.round(smoothedSpeed)),
            message: `Uploading "${this.fileName}"...`,
          });
          continue;
        }

        if (chunkResult.status >= 200 && chunkResult.status < 300) {
          const parsed = JSON.parse(chunkResult.responseText || '{}');
          this.createdFileId = parsed.id || null;
          if (this.cancelled) {
            await this.cancel();
            return;
          }
          this.offset = total;
          this.detachNetworkListeners();
          this.emit({
            status: 'completed',
            loadedBytes: total,
            progress: 100,
            speed: 0,
            message: `"${parsed.name || this.fileName}" uploaded to Google Drive!`,
            driveFileId: this.createdFileId,
          });
          return;
        }

        throw new Error(`Drive upload failed (${chunkResult.status}): ${chunkResult.responseText}`);
      }
    } catch (err) {
      if (this.cancelled || this.paused) return;
      const msg = err instanceof Error ? err.message : 'Upload failed.';
      if (!navigator.onLine || msg.toLowerCase().includes('network') || msg.toLowerCase().includes('failed to fetch')) {
        this.pause('network');
        return;
      }
      this.detachNetworkListeners();
      this.emit({
        status: 'error',
        speed: 0,
        error: msg,
        message: 'Upload failed.',
      });
    }
  }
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

export function formatEta(remainingBytes: number, bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0 || !remainingBytes || remainingBytes <= 0) {
    return 'Calculating...';
  }
  const totalSec = Math.ceil(remainingBytes / bytesPerSec);
  if (totalSec < 60) return `${totalSec}s left`;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m left`;
  return `${m}m ${s}s left`;
}
