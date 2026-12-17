import React, { useEffect, useState, useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { clearCatalogCache } from '../services/movieCatalog';
import {
  getSavedBridgeUrl,
  getSavedBridgeSecret,
  hasActiveUploadFlag,
  setActiveUploadFlag,
  listTorrentJobs,
  pauseTorrentJob,
  resumeTorrentJob,
  cancelTorrentJob,
  isJobInProgress,
  formatBytes,
  formatSpeed,
  type UploadJob,
} from '../services/uploadBridge';

const BackgroundUploadBar: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { accessToken } = useAuth();

  const [enabled, setEnabled] = useState<boolean>(hasActiveUploadFlag);
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [completedBanner, setCompletedBanner] = useState<UploadJob | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);

  const syncJobs = useCallback(async () => {
    const bridgeUrl = getSavedBridgeUrl();
    if (!bridgeUrl || !hasActiveUploadFlag()) {
      setJobs([]);
      return;
    }

    try {
      const secret = getSavedBridgeSecret();
      const { jobs: fetched } = await listTorrentJobs(bridgeUrl, secret);
      const running = fetched.filter(isJobInProgress);
      setJobs(running);

      if (running.length === 0) {
        const recentDone = fetched.find((j) => j.status === 'completed');
        if (recentDone) {
          clearCatalogCache();
          setCompletedBanner(recentDone);
        }
        setActiveUploadFlag(false);
      }
    } catch {
      // Render might be waking up or unreachable; keep flag until user cancels or succeeds
    }
  }, []);

  useEffect(() => {
    const handleFlagChange = () => {
      const active = hasActiveUploadFlag();
      setEnabled(active);
      if (active) {
        void syncJobs();
      }
    };
    window.addEventListener('upload-jobs-changed', handleFlagChange);
    return () => window.removeEventListener('upload-jobs-changed', handleFlagChange);
  }, [syncJobs]);

  useEffect(() => {
    if (!enabled) return;
    void syncJobs();
    const timer = window.setInterval(() => {
      void syncJobs();
    }, 5000);
    return () => clearInterval(timer);
  }, [enabled, syncJobs]);

  // On /upload, the full page already renders the queue controls
  if (location.pathname === '/upload') return null;
  if (jobs.length === 0 && !completedBanner) return null;

  const bridgeUrl = getSavedBridgeUrl();
  const bridgeSecret = getSavedBridgeSecret();

  const handlePauseOrResume = async (job: UploadJob) => {
    if (!bridgeUrl) return;
    setBusyJobId(job.id);
    try {
      const updated =
        job.status === 'paused'
          ? await resumeTorrentJob(bridgeUrl, job.id, accessToken, bridgeSecret)
          : await pauseTorrentJob(bridgeUrl, job.id, bridgeSecret);
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    } finally {
      setBusyJobId(null);
    }
  };

  const handleCancel = async (jobId: string) => {
    if (!bridgeUrl) return;
    setBusyJobId(jobId);
    try {
      await cancelTorrentJob(bridgeUrl, jobId, bridgeSecret);
      setJobs((prev) => {
        const remaining = prev.filter((j) => j.id !== jobId);
        if (remaining.length === 0) {
          setActiveUploadFlag(false);
        }
        return remaining;
      });
    } finally {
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
        width: 'min(390px, calc(100vw - 32px))',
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
                {isUploading ? '⬆' : '⬇'} {job.fileName}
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
                {speedText} • Server: {formatBytes(job.serverDiskBytes)}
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
                  onClick={() => void handleCancel(job.id)}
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
