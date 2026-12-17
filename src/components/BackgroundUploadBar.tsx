import React, { useEffect, useState, useCallback, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { clearCatalogCache } from '../services/movieCatalog';
import appConfig from '../config/appConfig';
import {
  getSavedBridgeMode,
  getSavedRenderUrl,
  getSavedBridgeSecret,
  getTrackedJobRefs,
  removeTrackedJobRef,
  hasActiveUploadFlag,
  setActiveUploadFlag,
  fetchTorrentJobStatus,
  createTorrentUploadJob,
  wakeBridgeServer,
  pauseTorrentJob,
  resumeTorrentJob,
  cancelTorrentJob,
  updateJobAccessToken,
  getTransferHistory,
  recordTransferHistory,
  tryAcquireFailoverLock,
  releaseFailoverLock,
  isJobInProgress,
  formatBytes,
  formatSpeed,
  formatEta,
  type UploadJob,
} from '../services/uploadBridge';

const BackgroundUploadBar: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { accessToken, hasUploadAccess } = useAuth();

  const [enabled, setEnabled] = useState<boolean>(hasActiveUploadFlag);
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const jobsRef = useRef<UploadJob[]>([]);
  jobsRef.current = jobs;
  const [completedBanner, setCompletedBanner] = useState<UploadJob | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const failureCountsRef = useRef<Record<string, number>>({});
  const recordedIdsRef = useRef<Set<string>>(new Set(getTransferHistory().map((h) => h.id)));
  const syncInFlightRef = useRef<boolean>(false);

  const recordFinishedJob = useCallback((j: UploadJob) => {
    if (['completed', 'cancelled', 'error'].includes(j.status) && !recordedIdsRef.current.has(j.id)) {
      recordedIdsRef.current.add(j.id);
      recordTransferHistory({
        id: j.id,
        fileName: j.fileName,
        status: j.status as 'completed' | 'cancelled' | 'error',
        totalBytes: j.totalBytes,
        driveFileId: j.driveFileId,
        error: j.error,
        source: j.serverKind || 'cloud',
        finishedAt: j.updatedAt || Date.now(),
      });
    }
  }, []);

  const syncJobs = useCallback(async () => {
    if (syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    try {
      const refs = getTrackedJobRefs();
      if (refs.length === 0) {
        setJobs([]);
        setActiveUploadFlag(false);
        return;
      }

      const secret = getSavedBridgeSecret();
      const mode = getSavedBridgeMode();
      const renderUrl = getSavedRenderUrl();
      const activeJobs: UploadJob[] = [];

      for (const ref of refs) {
        try {
          const { job } = await fetchTorrentJobStatus(ref.serverUrl, ref.id, secret, ref.serverKind);
          failureCountsRef.current[ref.id] = 0;

          if (isJobInProgress(job)) {
            activeJobs.push(job);
          } else {
            recordFinishedJob(job);
            removeTrackedJobRef(ref.id);
            if (job.status === 'completed') {
              clearCatalogCache();
              window.dispatchEvent(new CustomEvent('library-refresh-needed'));
              setCompletedBanner(job);
            }
          }
        } catch (err: any) {
          if (err?.status === 404) {
            removeTrackedJobRef(ref.id);
            continue;
          }

          const count = (failureCountsRef.current[ref.id] || 0) + 1;
          failureCountsRef.current[ref.id] = count;

          // Auto-failover Laptop -> Render mid-job once if Laptop went offline while browser is online
          if (
            navigator.onLine &&
            mode === 'auto' &&
            ref.serverKind === 'laptop' &&
            count >= 3 &&
            renderUrl &&
            accessToken &&
            hasUploadAccess &&
            (ref.magnetUri || ref.torrentBase64) &&
            tryAcquireFailoverLock(ref.id)
          ) {
            try {
              await wakeBridgeServer(renderUrl);
              const newJob = await createTorrentUploadJob({
                baseUrl: renderUrl,
                serverKind: 'render',
                secret,
                magnetUri: ref.magnetUri,
                torrentBase64: ref.torrentBase64,
                customTitle: ref.customTitle,
                folderId: ref.folderId || appConfig.driveFolderId,
                accessToken,
              });
              removeTrackedJobRef(ref.id);
              activeJobs.push(newJob);
              continue;
            } catch {
              releaseFailoverLock(ref.id);
            }
          } else if (navigator.onLine && count >= 5) {
            removeTrackedJobRef(ref.id);
            continue;
          }

          const existing = jobsRef.current.find((j) => j.id === ref.id);
          if (existing) activeJobs.push(existing);
        }
      }

      setJobs(activeJobs);
      setActiveUploadFlag(getTrackedJobRefs().length > 0);
    } finally {
      syncInFlightRef.current = false;
    }
  }, [recordFinishedJob, accessToken, hasUploadAccess]);

  useEffect(() => {
    if (!completedBanner) return;
    const t = window.setTimeout(() => setCompletedBanner(null), 5000);
    return () => clearTimeout(t);
  }, [completedBanner]);

  useEffect(() => {
    const handleFlagChange = () => {
      const active = hasActiveUploadFlag();
      setEnabled(active);
      if (active) {
        void syncJobs();
      } else {
        setJobs([]);
      }
    };
    window.addEventListener('upload-jobs-changed', handleFlagChange);
    return () => window.removeEventListener('upload-jobs-changed', handleFlagChange);
  }, [syncJobs]);

  useEffect(() => {
    if (!enabled) return;
    void syncJobs();
    const timer = window.setInterval(() => {
      if (navigator.onLine) {
        void syncJobs();
      }
    }, 5000);
    const onOnline = () => void syncJobs();
    window.addEventListener('online', onOnline);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', onOnline);
    };
  }, [enabled, syncJobs]);

  useEffect(() => {
    if (!accessToken) return;
    const currentJobs = jobsRef.current;
    if (currentJobs.length === 0) return;
    const secret = getSavedBridgeSecret();
    for (const job of currentJobs) {
      if (job.serverUrl && (job.pausedReason === 'auth' || isJobInProgress(job))) {
        void updateJobAccessToken(job.serverUrl, job.id, accessToken, secret, job.serverKind);
      }
    }
  }, [accessToken]);

  if (location.pathname === '/upload') return null;
  if (jobs.length === 0 && !completedBanner) return null;

  const secret = getSavedBridgeSecret();

  const handlePauseOrResume = async (job: UploadJob) => {
    if (!job.serverUrl) return;
    setBusyJobId(job.id);
    try {
      const updated =
        job.status === 'paused'
          ? await resumeTorrentJob(job.serverUrl, job.id, accessToken, secret, job.serverKind)
          : await pauseTorrentJob(job.serverUrl, job.id, secret, job.serverKind);
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    } catch {
      await syncJobs();
    } finally {
      setBusyJobId(null);
    }
  };

  const handleCancel = async (job: UploadJob) => {
    setBusyJobId(job.id);
    try {
      if (job.serverUrl) {
        const cancelled = await cancelTorrentJob(job.serverUrl, job.id, secret, job.serverKind);
        recordFinishedJob(cancelled);
      }
    } catch {
      // Remove stale ref even if server restarted (404)
    } finally {
      removeTrackedJobRef(job.id);
      setJobs((prev) => prev.filter((j) => j.id !== job.id));
      setBusyJobId(null);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        bottom: '16px',
        right: '16px',
        zIndex: 900,
        width: 'min(400px, calc(100vw - 32px))',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      }}
    >
      {completedBanner && (
        <div
          style={{
            background: 'rgba(12, 24, 18, 0.95)',
            border: '1px solid var(--success)',
            borderRadius: '10px',
            padding: '12px 14px',
            boxShadow: '0 8px 28px rgba(0,0,0,0.65)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <div style={{ fontSize: '13px', color: 'var(--success)' }}>
            ✓ <strong>{completedBanner.fileName}</strong> saved to Drive
          </div>
          <button
            type="button"
            className="btn-secondary btn-small"
            onClick={() => setCompletedBanner(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {jobs.map((job) => {
        const isPaused = job.status === 'paused';
        const isUploading = job.status === 'uploading' || (isPaused && job.pausedStage === 'uploading');
        const pct = isUploading ? job.uploadProgress : job.downloadProgress;
        const speedText = isPaused
          ? 'Paused'
          : isUploading
          ? formatSpeed(job.uploadSpeed)
          : formatSpeed(job.downloadSpeed);
        const etaText = isPaused
          ? ''
          : isUploading
          ? formatEta(Math.max(0, job.totalBytes - job.uploadedBytes), job.uploadSpeed)
          : formatEta(Math.max(0, job.totalBytes - job.downloadedBytes), job.downloadSpeed);
        const serverTag = job.serverKind === 'laptop' ? '💻' : '☁️';

        return (
          <div
            key={job.id}
            style={{
              background: 'rgba(10, 15, 25, 0.95)',
              border: '1px solid var(--border-card)',
              borderRadius: '10px',
              padding: '12px 14px',
              boxShadow: '0 8px 28px rgba(0,0,0,0.7)',
              backdropFilter: 'blur(8px)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center' }}>
              <button
                type="button"
                onClick={() => navigate('/upload')}
                style={{
                  textAlign: 'left',
                  fontWeight: 600,
                  fontSize: '13px',
                  color: 'var(--text-primary)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  flex: 1,
                }}
                title="Open Upload Manager"
              >
                {serverTag} {job.fileName}
              </button>
              <span style={{ fontSize: '12px', color: 'var(--accent-primary)', whiteSpace: 'nowrap' }}>
                {pct}%
              </span>
            </div>

            <div
              style={{
                marginTop: '8px',
                height: '5px',
                background: 'rgba(255,255,255,0.12)',
                borderRadius: '999px',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${Math.min(100, Math.max(0, pct))}%`,
                  height: '100%',
                  background: isPaused ? 'var(--warning)' : 'var(--accent-gradient)',
                  transition: 'width 300ms ease',
                }}
              />
            </div>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '8px',
                marginTop: '8px',
                fontSize: '11px',
                color: 'var(--text-muted)',
              }}
            >
              <span>
                {speedText}
                {etaText ? ` • ${etaText}` : ''} • Temp: {formatBytes(job.serverDiskBytes)}
              </span>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  className="btn-secondary btn-small"
                  style={{ padding: '3px 8px', fontSize: '11px' }}
                  disabled={busyJobId === job.id}
                  onClick={() => void handlePauseOrResume(job)}
                >
                  {isPaused ? '▶ Resume' : '⏸ Pause'}
                </button>
                <button
                  type="button"
                  className="btn-secondary btn-small"
                  style={{ padding: '3px 8px', fontSize: '11px', color: 'var(--error)' }}
                  disabled={busyJobId === job.id}
                  onClick={() => void handleCancel(job)}
                >
                  ✕ Cancel
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default BackgroundUploadBar;
