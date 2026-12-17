import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import appConfig from '../config/appConfig';
import { useAuth } from '../contexts/AuthContext';
import { clearCatalogCache } from '../services/movieCatalog';
import {
  getSavedBridgeUrl,
  saveBridgeUrl,
  getSavedBridgeSecret,
  saveBridgeSecret,
  setActiveUploadFlag,
  isJobInProgress,
  wakeBridgeServer,
  createTorrentUploadJob,
  listTorrentJobs,
  pauseTorrentJob,
  resumeTorrentJob,
  cancelTorrentJob,
  updateJobAccessToken,
  getTransferHistory,
  recordTransferHistory,
  clearTransferHistory,
  DirectResumableUploader,
  type DirectUploadState,
  type TransferHistoryItem,
  formatBytes,
  formatSpeed,
  formatEta,
  type UploadJob,
} from '../services/uploadBridge';

type UploadTab = 'torrent' | 'file';

const UploadPage: React.FC = () => {
  const navigate = useNavigate();
  const { accessToken, hasUploadAccess, loginForUpload } = useAuth();

  const [activeTab, setActiveTab] = useState<UploadTab>('torrent');
  const [isOnline, setIsOnline] = useState<boolean>(() => navigator.onLine);

  // Render bridge state
  const [bridgeUrl, setBridgeUrl] = useState<string>(getSavedBridgeUrl);
  const [bridgeSecret, setBridgeSecret] = useState<string>(getSavedBridgeSecret);
  const [serverStatus, setServerStatus] = useState<'idle' | 'waking' | 'ready' | 'error'>('idle');
  const [serverStatusText, setServerStatusText] = useState<string>('');
  const [totalServerDiskBytes, setTotalServerDiskBytes] = useState<number>(0);

  // Torrent form state
  const [magnetUri, setMagnetUri] = useState<string>('');
  const [torrentFileName, setTorrentFileName] = useState<string>('');
  const [torrentBase64, setTorrentBase64] = useState<string>('');
  const [customTitle, setCustomTitle] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Jobs list (active only) & persistent history
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const jobsRef = useRef<UploadJob[]>([]);
  jobsRef.current = jobs;
  const [history, setHistory] = useState<TransferHistoryItem[]>(getTransferHistory);
  const [justCompletedTitle, setJustCompletedTitle] = useState<string | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const recordedIdsRef = useRef<Set<string>>(new Set());

  // Direct resumable file upload state
  const [selectedVideo, setSelectedVideo] = useState<File | null>(null);
  const [directTitle, setDirectTitle] = useState<string>('');
  const [directState, setDirectState] = useState<DirectUploadState>({
    status: 'idle',
    pausedReason: null,
    loadedBytes: 0,
    totalBytes: 0,
    progress: 0,
    speed: 0,
    message: '',
    error: null,
    driveFileId: null,
  });
  const directUploaderRef = useRef<DirectResumableUploader | null>(null);

  const hasLiveJobs = jobs.some(isJobInProgress);
  const activeJobs = jobs.filter(isJobInProgress);

  const syncHistoryFromJobs = useCallback((fetched: UploadJob[]) => {
    let updatedHistory: TransferHistoryItem[] | null = null;
    for (const j of fetched) {
      if (['completed', 'cancelled', 'error'].includes(j.status) && !recordedIdsRef.current.has(j.id)) {
        recordedIdsRef.current.add(j.id);
        updatedHistory = recordTransferHistory({
          id: j.id,
          fileName: j.fileName,
          status: j.status as 'completed' | 'cancelled' | 'error',
          totalBytes: j.totalBytes,
          driveFileId: j.driveFileId,
          error: j.error,
          source: 'cloud',
          finishedAt: j.updatedAt || Date.now(),
        });
        if (j.status === 'completed') {
          setJustCompletedTitle(j.fileName);
          clearCatalogCache();
        }
      }
    }
    if (updatedHistory) {
      setHistory(updatedHistory);
    }
  }, []);

  const refreshQueueFromServer = useCallback(async (url: string, secret: string) => {
    const data = await listTorrentJobs(url, secret);
    syncHistoryFromJobs(data.jobs);
    const running = data.jobs.filter(isJobInProgress);
    setJobs(running);
    setTotalServerDiskBytes(data.totalServerDiskBytes);
    setActiveUploadFlag(running.length > 0);
  }, [syncHistoryFromJobs]);

  useEffect(() => {
    const onHistoryUpdate = () => setHistory(getTransferHistory());
    window.addEventListener('transfer-history-updated', onHistoryUpdate);
    return () => window.removeEventListener('transfer-history-updated', onHistoryUpdate);
  }, []);

  const handleWakeAndConnect = useCallback(async () => {
    const cleanUrl = saveBridgeUrl(bridgeUrl);
    saveBridgeSecret(bridgeSecret);
    setBridgeUrl(cleanUrl);
    setFormError(null);
    setServerStatus('waking');
    setServerStatusText('Connecting to cloud upload server...');

    try {
      const health = await wakeBridgeServer(cleanUrl, (attempt, max) => {
        setServerStatusText(`Connecting to server (attempt ${attempt}/${max})...`);
      });
      setServerStatus('ready');
      setTotalServerDiskBytes(health.totalServerDiskBytes || 0);
      setServerStatusText(
        `Connected (${health.activeJobs} active job${health.activeJobs === 1 ? '' : 's'} • Server temp: ${formatBytes(
          health.totalServerDiskBytes || 0
        )})`
      );
      try {
        await refreshQueueFromServer(cleanUrl, bridgeSecret);
      } catch {
        // Ignore if secret isn't entered yet
      }
      return cleanUrl;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to reach upload server.';
      setServerStatus('error');
      setServerStatusText(msg);
      throw err;
    }
  }, [bridgeUrl, bridgeSecret, refreshQueueFromServer]);

  // Monitor browser online/offline state and auto-sync when connection comes back
  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      const saved = getSavedBridgeUrl();
      if (saved) {
        void refreshQueueFromServer(saved, getSavedBridgeSecret()).catch(() => {});
      }
    };
    const onOffline = () => setIsOnline(false);

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [refreshQueueFromServer]);

  // Restore queue automatically on mount when returning from Home/other pages
  useEffect(() => {
    const saved = getSavedBridgeUrl();
    if (!saved) return;
    void refreshQueueFromServer(saved, getSavedBridgeSecret())
      .then(() => {
        setServerStatus('ready');
        setServerStatusText('Connected to cloud upload server');
      })
      .catch(() => {
        // Server may be sleeping; user can wake on demand or click Wake / Test Server
      });
  }, [refreshQueueFromServer]);

  // Poll jobs every 2.5s while any job is running or paused
  useEffect(() => {
    if (!hasLiveJobs || !bridgeUrl) {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    const poll = async () => {
      if (!navigator.onLine) return;
      try {
        await refreshQueueFromServer(bridgeUrl, bridgeSecret);
      } catch {
        // Transient polling error; retry on next tick
      }
    };

    pollTimerRef.current = window.setInterval(() => {
      void poll();
    }, 2500);
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [hasLiveJobs, bridgeUrl, bridgeSecret, refreshQueueFromServer]);

  // Keep running/auth-paused cloud jobs synced only when accessToken itself changes (never depend on jobs to avoid update loops)
  useEffect(() => {
    if (!accessToken || !hasUploadAccess || !bridgeUrl) return;
    const active = jobsRef.current.filter(isJobInProgress);
    for (const job of active) {
      void updateJobAccessToken(bridgeUrl, job.id, accessToken, bridgeSecret).then((updated) => {
        if (updated) {
          setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
        }
      });
    }
  }, [accessToken, hasUploadAccess, bridgeUrl, bridgeSecret]);

  const handleTorrentFilePick = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const base64 = result.includes(',') ? result.split(',')[1] : result;
      setTorrentBase64(base64);
      setTorrentFileName(file.name);
      setMagnetUri('');
    };
    reader.readAsDataURL(file);
  };

  const ensureDriveUploadToken = useCallback(async (): Promise<string | null> => {
    if (hasUploadAccess && accessToken) {
      return accessToken;
    }
    return await loginForUpload();
  }, [hasUploadAccess, accessToken, loginForUpload]);

  const handleTorrentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!magnetUri.trim() && !torrentBase64) {
      setFormError('Paste a magnet:? link or drop a .torrent file.');
      return;
    }
    if (magnetUri.trim() && !magnetUri.trim().startsWith('magnet:?')) {
      setFormError('Invalid link — uTorrent magnet links must start with "magnet:?".');
      return;
    }

    setSubmitting(true);
    try {
      const token = await ensureDriveUploadToken();
      if (!token) {
        setSubmitting(false);
        return;
      }

      const activeUrl =
        serverStatus === 'ready' ? saveBridgeUrl(bridgeUrl) : await handleWakeAndConnect();

      const job = await createTorrentUploadJob({
        baseUrl: activeUrl,
        secret: bridgeSecret,
        magnetUri: magnetUri.trim() || undefined,
        torrentBase64: torrentBase64 || undefined,
        customTitle: customTitle.trim() || undefined,
        folderId: appConfig.driveFolderId,
        accessToken: token,
      });

      setJobs((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      setMagnetUri('');
      setTorrentBase64('');
      setTorrentFileName('');
      setCustomTitle('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to start upload job.');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePauseJob = async (jobId: string) => {
    setBusyJobId(jobId);
    setFormError(null);
    try {
      const updated = await pauseTorrentJob(bridgeUrl, jobId, bridgeSecret);
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not pause job.');
    } finally {
      setBusyJobId(null);
    }
  };

  const handleResumeJob = async (jobId: string) => {
    setBusyJobId(jobId);
    setFormError(null);
    try {
      const token = await ensureDriveUploadToken();
      const updated = await resumeTorrentJob(bridgeUrl, jobId, token, bridgeSecret);
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not resume job.');
    } finally {
      setBusyJobId(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    setBusyJobId(jobId);
    setFormError(null);
    const target = jobs.find((j) => j.id === jobId);
    try {
      const updated = await cancelTorrentJob(bridgeUrl, jobId, bridgeSecret);
      syncHistoryFromJobs([updated]);
    } catch (err) {
      // If Render returned 404 (already finished/restarted), still remove it cleanly
      if (target) {
        recordedIdsRef.current.add(target.id);
        setHistory(
          recordTransferHistory({
            id: target.id,
            fileName: target.fileName,
            status: 'cancelled',
            totalBytes: target.totalBytes,
            driveFileId: null,
            error: null,
            source: 'cloud',
            finishedAt: Date.now(),
          })
        );
      } else {
        setFormError(err instanceof Error ? err.message : 'Could not cancel job.');
      }
    } finally {
      setJobs((prev) => {
        const next = prev.filter((j) => j.id !== jobId);
        setActiveUploadFlag(next.some(isJobInProgress));
        return next;
      });
      setBusyJobId(null);
    }
  };

  const handleDirectUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedVideo) {
      setDirectState((prev) => ({ ...prev, error: 'Please choose a video file first.' }));
      return;
    }

    const fileRef = selectedVideo;
    const targetName = directTitle.trim() || fileRef.name;
    const directJobId = `direct-${Date.now()}`;

    const uploader = new DirectResumableUploader({
      file: fileRef,
      fileName: targetName,
      folderId: appConfig.driveFolderId,
      getAccessToken: ensureDriveUploadToken,
      onStateChange: (next) => {
        setDirectState(next);
        if (next.status === 'completed' || next.status === 'cancelled' || next.status === 'error') {
          setHistory(
            recordTransferHistory({
              id: directJobId,
              fileName: targetName,
              status: next.status,
              totalBytes: fileRef.size,
              driveFileId: next.driveFileId,
              error: next.error,
              source: 'direct',
              finishedAt: Date.now(),
            })
          );
        }
        if (next.status === 'completed') {
          clearCatalogCache();
          setSelectedVideo(null);
          setDirectTitle('');
        }
      },
    });
    directUploaderRef.current = uploader;
    await uploader.start();
  };

  return (
    <div className="admin-helper-page">
      <header className="admin-header">
        <button
          className="back-button"
          onClick={() => navigate('/')}
          data-focusable="true"
          aria-label="Back to library"
        >
          ← Back to Library
        </button>
        <h1 className="admin-title">Upload Movies to Drive</h1>
        <p className="admin-subtitle">
          Paste a magnet link to download in the cloud and save directly to Google Drive, or upload a video file from this device.
        </p>
      </header>

      <main className="admin-content">
        {!isOnline && (
          <div className="admin-notice" style={{ borderColor: 'var(--warning)' }}>
            <h3 style={{ color: 'var(--warning)' }}>📡 Your device is offline</h3>
            <p>
              Your cloud upload server keeps downloading queued magnet links. Direct file uploads from this device are paused and will auto-resume once internet returns.
            </p>
          </div>
        )}

        {/* Google Drive Upload Permission Banner */}
        <div className="admin-notice" style={{ borderColor: hasUploadAccess ? 'var(--success)' : 'var(--accent-primary)' }}>
          <h3 style={{ color: hasUploadAccess ? 'var(--success)' : 'var(--accent-primary)' }}>
            {hasUploadAccess ? '✓ Google Drive Upload Access Ready' : '🔐 Google Sign-In Required for Uploads'}
          </h3>
          <p>
            {hasUploadAccess
              ? 'Your Google account is authorized to save movies straight into your NanduRulz Drive folder.'
              : 'Grant Google Drive upload permission so movies can be saved into your Drive folder.'}
          </p>
          {!hasUploadAccess && (
            <div style={{ marginTop: '12px' }}>
              <button
                type="button"
                className="btn-primary btn-small"
                onClick={() => void loginForUpload()}
                data-focusable="true"
              >
                Sign in with Google (Upload Access)
              </button>
            </div>
          )}
        </div>

        {/* Mode Tabs */}
        <div className="category-tabs" style={{ marginBottom: '20px' }}>
          <button
            type="button"
            className={`category-tab ${activeTab === 'torrent' ? 'active' : ''}`}
            onClick={() => setActiveTab('torrent')}
            data-focusable="true"
          >
            🧲 uTorrent / Magnet Link
          </button>
          <button
            type="button"
            className={`category-tab ${activeTab === 'file' ? 'active' : ''}`}
            onClick={() => setActiveTab('file')}
            data-focusable="true"
          >
            📁 Direct Video File (This Device)
          </button>
        </div>

        {activeTab === 'torrent' ? (
          <>
            {/* Cloud Upload Server Config */}
            <div className="admin-form">
              <div className="form-group">
                <label htmlFor="bridge-url">Cloud Upload Server URL</label>
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <input
                    id="bridge-url"
                    type="url"
                    placeholder="https://nandurulz.onrender.com"
                    value={bridgeUrl}
                    onChange={(e) => {
                      setBridgeUrl(e.target.value);
                      setServerStatus('idle');
                    }}
                    style={{ flex: 1, minWidth: '220px' }}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void handleWakeAndConnect()}
                    disabled={serverStatus === 'waking' || !bridgeUrl.trim()}
                  >
                    {serverStatus === 'waking' ? 'Connecting...' : 'Test & Connect'}
                  </button>
                </div>
                {serverStatusText && (
                  <p
                    className={`validation-status ${
                      serverStatus === 'ready' ? 'valid' : serverStatus === 'error' ? 'invalid' : ''
                    }`}
                  >
                    {serverStatusText}
                  </p>
                )}
              </div>

              <div className="form-group" style={{ marginBottom: 0 }}>
                <label htmlFor="bridge-secret">Upload PIN / Secret (optional, only if set on server)</label>
                <input
                  id="bridge-secret"
                  type="password"
                  placeholder="Leave blank if UPLOAD_SECRET is not set"
                  value={bridgeSecret}
                  onChange={(e) => {
                    setBridgeSecret(e.target.value);
                    saveBridgeSecret(e.target.value);
                  }}
                />
              </div>
            </div>

            {/* Magnet / .torrent Form */}
            <form className="admin-form" onSubmit={handleTorrentSubmit}>
              <div className="form-group">
                <label htmlFor="magnet-input">Paste uTorrent / Magnet Link</label>
                <textarea
                  id="magnet-input"
                  placeholder="magnet:?xt=urn:btih:..."
                  value={magnetUri}
                  onChange={(e) => {
                    setMagnetUri(e.target.value);
                    if (e.target.value) {
                      setTorrentBase64('');
                      setTorrentFileName('');
                    }
                  }}
                  rows={3}
                />
              </div>

              <div className="form-group">
                <label htmlFor="torrent-file">Or Drop / Choose a .torrent File</label>
                <input
                  id="torrent-file"
                  type="file"
                  accept=".torrent"
                  onChange={(e) => handleTorrentFilePick(e.target.files?.[0] || null)}
                />
                {torrentFileName && (
                  <p className="validation-status valid">Selected: {torrentFileName}</p>
                )}
              </div>

              <div className="form-group">
                <label htmlFor="custom-title">Movie Filename Override (optional)</label>
                <input
                  id="custom-title"
                  type="text"
                  placeholder="e.g. Interstellar (2014)"
                  value={customTitle}
                  onChange={(e) => setCustomTitle(e.target.value)}
                />
              </div>

              {formError && <p className="validation-status invalid" style={{ marginBottom: '12px' }}>{formError}</p>}

              <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="submit" className="btn-primary" disabled={submitting}>
                  {submitting ? 'Starting Transfer...' : '⬇ Download & Save to Google Drive'}
                </button>
                <span style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                  Continues in the cloud even if you switch tabs or close the browser; pause or cancel anytime.
                </span>
              </div>
            </form>

            {justCompletedTitle && (
              <div className="admin-notice" style={{ borderColor: 'var(--success)' }}>
                <h3 style={{ color: 'var(--success)' }}>✓ Upload Complete</h3>
                <p>
                  <strong>{justCompletedTitle}</strong> has been saved to Google Drive and added to your Transfer History below.
                </p>
                <div style={{ marginTop: '10px', display: 'flex', gap: '10px' }}>
                  <button type="button" className="btn-primary btn-small" onClick={() => navigate('/')}>
                    View in Library →
                  </button>
                  <button type="button" className="btn-secondary btn-small" onClick={() => setJustCompletedTitle(null)}>
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {/* Active Transfers (running or paused only) */}
            {activeJobs.length > 0 && (
              <div className="generated-section">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                  <h3>Active Transfers</h3>
                  <span style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>
                    Total saved on server: <strong>{formatBytes(totalServerDiskBytes)}</strong>
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', marginTop: '12px' }}>
                  {activeJobs.map((job) => {
                    const isActive = isJobInProgress(job);
                    const isPaused = job.status === 'paused';
                    const isUploadingStage =
                      job.status === 'uploading' || (isPaused && job.pausedStage === 'uploading');
                    const pct = isUploadingStage
                      ? job.uploadProgress
                      : job.status === 'completed'
                      ? 100
                      : job.downloadProgress;

                    return (
                      <div
                        key={job.id}
                        style={{
                          background: 'var(--bg-surface)',
                          padding: '16px',
                          borderRadius: '8px',
                          border: '1px solid var(--border-card)',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
                          <div>
                            <div style={{ fontWeight: 700, fontSize: '16px' }}>{job.fileName}</div>
                            <div style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '2px' }}>
                              {job.stageMessage}
                            </div>
                          </div>
                          {isActive ? (
                            <div style={{ display: 'flex', gap: '8px' }}>
                              <button
                                type="button"
                                className="btn-secondary btn-small"
                                disabled={busyJobId === job.id}
                                onClick={() =>
                                  isPaused ? void handleResumeJob(job.id) : void handlePauseJob(job.id)
                                }
                              >
                                {isPaused ? '▶ Resume' : '⏸ Pause'}
                              </button>
                              <button
                                type="button"
                                className="btn-secondary btn-small"
                                style={{ color: 'var(--error)' }}
                                disabled={busyJobId === job.id}
                                onClick={() => void handleCancelJob(job.id)}
                              >
                                ✕ Cancel
                              </button>
                            </div>
                          ) : job.status === 'completed' ? (
                            <button
                              type="button"
                              className="btn-primary btn-small"
                              onClick={() => navigate('/')}
                            >
                              View in Library →
                            </button>
                          ) : null}
                        </div>

                        <div
                          style={{
                            marginTop: '10px',
                            height: '8px',
                            background: 'rgba(255,255,255,0.1)',
                            borderRadius: '999px',
                            overflow: 'hidden',
                          }}
                        >
                          <div
                            style={{
                              width: `${Math.min(100, Math.max(0, pct))}%`,
                              height: '100%',
                              background:
                                job.status === 'error'
                                  ? 'var(--error)'
                                  : job.status === 'completed'
                                  ? 'var(--success)'
                                  : isPaused
                                  ? 'var(--warning)'
                                  : 'var(--accent-gradient)',
                              transition: 'width 300ms ease',
                            }}
                          />
                        </div>

                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            fontSize: '12px',
                            color: 'var(--text-muted)',
                            marginTop: '8px',
                            flexWrap: 'wrap',
                            gap: '8px',
                          }}
                        >
                          {job.status === 'downloading' && (
                            <>
                              <span>
                                Downloading: {job.downloadProgress}% ({formatBytes(job.downloadedBytes)} /{' '}
                                {formatBytes(job.totalBytes)})
                              </span>
                              <span>
                                Speed: {formatSpeed(job.downloadSpeed)} • {formatEta(Math.max(0, job.totalBytes - job.downloadedBytes), job.downloadSpeed)} • {job.numPeers} peer{job.numPeers === 1 ? '' : 's'} • Saved on server: {formatBytes(job.serverDiskBytes)}
                              </span>
                            </>
                          )}
                          {job.status === 'uploading' && (
                            <>
                              <span>
                                Uploading to Drive: {job.uploadProgress}% ({formatBytes(job.uploadedBytes)} /{' '}
                                {formatBytes(job.totalBytes)})
                              </span>
                              <span>
                                Upload Speed: {formatSpeed(job.uploadSpeed)} • {formatEta(Math.max(0, job.totalBytes - job.uploadedBytes), job.uploadSpeed)} • Saved on server: {formatBytes(job.serverDiskBytes)}
                              </span>
                            </>
                          )}
                          {job.status === 'paused' && (
                            <>
                              <span style={{ color: 'var(--warning)' }}>
                                ⏸ Paused
                                {job.pausedReason === 'network'
                                  ? ' (network lost — auto-resuming)'
                                  : job.pausedReason === 'auth'
                                  ? ' (re-authenticating Google Drive)'
                                  : ''}{' '}
                                ({job.pausedStage === 'uploading' ? `Drive upload ${job.uploadProgress}%` : `Torrent ${job.downloadProgress}%`})
                              </span>
                              <span>Saved on server: {formatBytes(job.serverDiskBytes)}</span>
                            </>
                          )}
                          {job.status === 'metadata' && (
                            <span>Connecting to torrent swarm... • Saved on server: {formatBytes(job.serverDiskBytes)}</span>
                          )}
                          {job.status === 'completed' && (
                            <span style={{ color: 'var(--success)' }}>
                              ✓ Saved to Google Drive ({formatBytes(job.totalBytes)}) • Server temp cleaned (0 B)
                            </span>
                          )}
                          {job.status === 'cancelled' && (
                            <span>Cancelled • All server temp & Drive partial data removed (0 B)</span>
                          )}
                          {job.status === 'error' && (
                            <span style={{ color: 'var(--error)' }}>Error: {job.error}</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        ) : (
          /* Direct Local File Upload Tab (chunked, pausable, auto-resumes on network recovery, clean cancel) */
          <form className="admin-form" onSubmit={handleDirectUpload}>
            <div className="form-group">
              <label htmlFor="direct-video-file">Select Video File (.mp4, .mkv, .mov, .webm)</label>
              <input
                id="direct-video-file"
                type="file"
                accept="video/*,.mkv,.mp4,.avi,.mov,.webm"
                disabled={directState.status === 'uploading' || directState.status === 'paused'}
                onChange={(e) => {
                  const file = e.target.files?.[0] || null;
                  setSelectedVideo(file);
                  if (file && !directTitle) {
                    setDirectTitle(file.name);
                  }
                }}
              />
              {selectedVideo && (
                <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '6px' }}>
                  {selectedVideo.name} ({formatBytes(selectedVideo.size)})
                </p>
              )}
            </div>

            <div className="form-group">
              <label htmlFor="direct-title">Filename in Google Drive (optional)</label>
              <input
                id="direct-title"
                type="text"
                placeholder="Movie Name (2025).mp4"
                disabled={directState.status === 'uploading' || directState.status === 'paused'}
                value={directTitle}
                onChange={(e) => setDirectTitle(e.target.value)}
              />
            </div>

            {(directState.status === 'uploading' || directState.status === 'paused') && (
              <div style={{ marginBottom: '14px' }}>
                <div
                  style={{
                    height: '8px',
                    background: 'rgba(255,255,255,0.1)',
                    borderRadius: '999px',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${directState.progress}%`,
                      height: '100%',
                      background:
                        directState.status === 'paused' ? 'var(--warning)' : 'var(--accent-gradient)',
                      transition: 'width 200ms ease',
                    }}
                  />
                </div>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    fontSize: '13px',
                    color: 'var(--text-secondary)',
                    marginTop: '6px',
                    flexWrap: 'wrap',
                    gap: '8px',
                  }}
                >
                  <span>
                    {directState.status === 'paused' ? '⏸ Paused: ' : 'Uploading to Google Drive: '}
                    {directState.progress}% ({formatBytes(directState.loadedBytes)} /{' '}
                    {formatBytes(directState.totalBytes)})
                  </span>
                  <span>
                    {directState.status === 'paused'
                      ? directState.message
                      : `Speed: ${formatSpeed(directState.speed)} • ${formatEta(
                          Math.max(0, directState.totalBytes - directState.loadedBytes),
                          directState.speed
                        )}`}
                  </span>
                </div>
              </div>
            )}

            {directState.error && (
              <p className="validation-status invalid" style={{ marginBottom: '12px' }}>
                {directState.error}
              </p>
            )}
            {directState.status === 'completed' && (
              <div style={{ marginBottom: '12px' }}>
                <p className="validation-status valid">{directState.message}</p>
                <button
                  type="button"
                  className="btn-secondary btn-small"
                  style={{ marginTop: '8px' }}
                  onClick={() => navigate('/')}
                >
                  View in Library →
                </button>
              </div>
            )}
            {directState.status === 'cancelled' && (
              <p style={{ fontSize: '13px', color: 'var(--text-muted)', marginBottom: '12px' }}>
                {directState.message}
              </p>
            )}

            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
              {directState.status !== 'uploading' && directState.status !== 'paused' && (
                <button type="submit" className="btn-primary" disabled={!selectedVideo}>
                  ⬆ Upload File to Google Drive
                </button>
              )}
              {directState.status === 'uploading' && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => directUploaderRef.current?.pause('user')}
                >
                  ⏸ Pause
                </button>
              )}
              {directState.status === 'paused' && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void directUploaderRef.current?.resume()}
                >
                  ▶ Resume
                </button>
              )}
              {(directState.status === 'uploading' || directState.status === 'paused') && (
                <button
                  type="button"
                  className="btn-secondary"
                  style={{ color: 'var(--error)' }}
                  onClick={() => void directUploaderRef.current?.cancel()}
                >
                  ✕ Cancel & Discard
                </button>
              )}
            </div>
            <p style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '10px' }}>
              Note: Direct local file uploads read from your device, so keep this browser tab open until complete (auto-pauses on network drops and deletes any partial session on Cancel).
            </p>
          </form>
        )}

        {/* Persistent Transfer History (stored locally across Render sleeps & reloads) */}
        {history.length > 0 && (
          <div className="generated-section" style={{ marginTop: '24px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
              <h3>Transfer History</h3>
              <button
                type="button"
                className="btn-secondary btn-small"
                onClick={() => {
                  clearTransferHistory();
                  setHistory([]);
                }}
              >
                Clear History
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '12px' }}>
              {history.map((item) => (
                <div
                  key={item.id}
                  style={{
                    background: 'var(--bg-surface)',
                    padding: '12px 14px',
                    borderRadius: '8px',
                    border: '1px solid var(--border-card)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '12px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: '15px' }}>{item.fileName}</div>
                    <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px' }}>
                      {item.status === 'completed' ? (
                        <span style={{ color: 'var(--success)' }}>✓ Saved to Google Drive</span>
                      ) : item.status === 'cancelled' ? (
                        <span>Cancelled</span>
                      ) : (
                        <span style={{ color: 'var(--error)' }}>Failed: {item.error || 'Unknown error'}</span>
                      )}
                      {item.totalBytes > 0 ? ` • ${formatBytes(item.totalBytes)}` : ''}
                      {` • ${item.source === 'direct' ? 'Direct' : 'Cloud'}`}
                      {` • ${new Date(item.finishedAt).toLocaleString()}`}
                    </div>
                  </div>
                  {item.status === 'completed' && (
                    <button
                      type="button"
                      className="btn-secondary btn-small"
                      onClick={() => navigate('/')}
                    >
                      View in Library →
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </main>
    </div>
  );
};

export default UploadPage;
