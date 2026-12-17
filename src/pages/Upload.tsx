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
  wakeBridgeServer,
  createTorrentUploadJob,
  fetchTorrentJobStatus,
  listTorrentJobs,
  cancelTorrentJob,
  uploadLocalFileToDrive,
  formatBytes,
  formatSpeed,
  type UploadJob,
} from '../services/uploadBridge';

type UploadTab = 'torrent' | 'file';

const UploadPage: React.FC = () => {
  const navigate = useNavigate();
  const { accessToken, hasUploadAccess, loginForUpload } = useAuth();

  const [activeTab, setActiveTab] = useState<UploadTab>('torrent');

  // Render bridge state
  const [bridgeUrl, setBridgeUrl] = useState<string>(getSavedBridgeUrl);
  const [bridgeSecret, setBridgeSecret] = useState<string>(getSavedBridgeSecret);
  const [serverStatus, setServerStatus] = useState<'idle' | 'waking' | 'ready' | 'error'>('idle');
  const [serverStatusText, setServerStatusText] = useState<string>('');

  // Torrent form state
  const [magnetUri, setMagnetUri] = useState<string>('');
  const [torrentFileName, setTorrentFileName] = useState<string>('');
  const [torrentBase64, setTorrentBase64] = useState<string>('');
  const [customTitle, setCustomTitle] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Jobs list
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const pollTimerRef = useRef<number | null>(null);

  // Direct file upload state
  const [selectedVideo, setSelectedVideo] = useState<File | null>(null);
  const [directTitle, setDirectTitle] = useState<string>('');
  const [directProgress, setDirectProgress] = useState<number>(0);
  const [directUploading, setDirectUploading] = useState<boolean>(false);
  const [directMessage, setDirectMessage] = useState<string | null>(null);
  const [directError, setDirectError] = useState<string | null>(null);

  const hasActiveJobs = jobs.some((j) => ['metadata', 'downloading', 'uploading'].includes(j.status));

  const handleWakeAndConnect = useCallback(async () => {
    const cleanUrl = saveBridgeUrl(bridgeUrl);
    saveBridgeSecret(bridgeSecret);
    setBridgeUrl(cleanUrl);
    setFormError(null);
    setServerStatus('waking');
    setServerStatusText('Waking up Render server (cold start can take 30–50s)...');

    try {
      const health = await wakeBridgeServer(cleanUrl, (attempt, max) => {
        setServerStatusText(`Connecting to Render server (attempt ${attempt}/${max})...`);
      });
      setServerStatus('ready');
      setServerStatusText(
        `Connected (${health.activeJobs} active job${health.activeJobs === 1 ? '' : 's'})`
      );
      try {
        const existing = await listTorrentJobs(cleanUrl, bridgeSecret);
        setJobs(existing);
      } catch {
        // Ignore if secret isn't entered yet
      }
      return cleanUrl;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to reach Render server.';
      setServerStatus('error');
      setServerStatusText(msg);
      throw err;
    }
  }, [bridgeUrl, bridgeSecret]);

  // Poll active jobs every 2.5s (keeps Render awake while a torrent/upload runs)
  useEffect(() => {
    if (!hasActiveJobs || !bridgeUrl) {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    const poll = async () => {
      const active = jobs.filter((j) => ['metadata', 'downloading', 'uploading'].includes(j.status));
      for (const job of active) {
        try {
          const updated = await fetchTorrentJobStatus(bridgeUrl, job.id, bridgeSecret);
          setJobs((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
          if (updated.status === 'completed') {
            clearCatalogCache();
          }
        } catch {
          // Transient polling error; retry on next tick
        }
      }
    };

    pollTimerRef.current = window.setInterval(poll, 2500);
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [hasActiveJobs, bridgeUrl, bridgeSecret, jobs]);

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

  const ensureDriveUploadToken = async (): Promise<string | null> => {
    if (hasUploadAccess && accessToken) {
      return accessToken;
    }
    return await loginForUpload();
  };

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

  const handleCancelJob = async (jobId: string) => {
    try {
      const updated = await cancelTorrentJob(bridgeUrl, jobId, bridgeSecret);
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not cancel job.');
    }
  };

  const handleDirectUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    setDirectError(null);
    setDirectMessage(null);

    if (!selectedVideo) {
      setDirectError('Please choose a video file first.');
      return;
    }

    setDirectUploading(true);
    setDirectProgress(0);
    try {
      const token = await ensureDriveUploadToken();
      if (!token) {
        setDirectUploading(false);
        return;
      }

      const uploaded = await uploadLocalFileToDrive({
        file: selectedVideo,
        fileName: directTitle.trim() || selectedVideo.name,
        folderId: appConfig.driveFolderId,
        accessToken: token,
        onProgress: (loaded, total) => {
          setDirectProgress(total > 0 ? Math.round((loaded / total) * 100) : 0);
        },
      });

      clearCatalogCache();
      setDirectProgress(100);
      setDirectMessage(`"${uploaded.name}" uploaded to Google Drive!`);
      setSelectedVideo(null);
      setDirectTitle('');
    } catch (err) {
      setDirectError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setDirectUploading(false);
    }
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
          Send a uTorrent / magnet link via your Render bridge, or upload a video file directly to Google Drive.
        </p>
      </header>

      <main className="admin-content">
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
            🧲 uTorrent / Magnet Link (Render)
          </button>
          <button
            type="button"
            className={`category-tab ${activeTab === 'file' ? 'active' : ''}`}
            onClick={() => setActiveTab('file')}
            data-focusable="true"
          >
            📁 Direct Video File (No Server)
          </button>
        </div>

        {activeTab === 'torrent' ? (
          <>
            {/* Render Server Config */}
            <div className="admin-form">
              <div className="form-group">
                <label htmlFor="bridge-url">Render Upload Bridge URL</label>
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                  <input
                    id="bridge-url"
                    type="url"
                    placeholder="https://your-service.onrender.com"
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
                    {serverStatus === 'waking' ? 'Waking Server...' : 'Wake / Test Server'}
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
                <label htmlFor="bridge-secret">Upload PIN / Secret (optional, only if set on Render)</label>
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
                  Keep this tab open while downloading so free Render stays awake.
                </span>
              </div>
            </form>

            {/* Jobs List */}
            {jobs.length > 0 && (
              <div className="generated-section">
                <h3>Transfer Queue</h3>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', marginTop: '12px' }}>
                  {jobs.map((job) => {
                    const isRunning = ['metadata', 'downloading', 'uploading'].includes(job.status);
                    const pct =
                      job.status === 'uploading'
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
                          {isRunning ? (
                            <button
                              type="button"
                              className="btn-secondary btn-small"
                              onClick={() => void handleCancelJob(job.id)}
                            >
                              Cancel
                            </button>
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
                                {formatSpeed(job.downloadSpeed)} • {job.numPeers} peer{job.numPeers === 1 ? '' : 's'}
                              </span>
                            </>
                          )}
                          {job.status === 'uploading' && (
                            <>
                              <span>
                                Uploading to Drive: {job.uploadProgress}% ({formatBytes(job.uploadedBytes)} /{' '}
                                {formatBytes(job.totalBytes)})
                              </span>
                              <span>Streaming directly to your folder</span>
                            </>
                          )}
                          {job.status === 'completed' && (
                            <span style={{ color: 'var(--success)' }}>
                              ✓ Saved to Google Drive ({formatBytes(job.totalBytes)})
                            </span>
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
          /* Direct Local File Upload Tab */
          <form className="admin-form" onSubmit={handleDirectUpload}>
            <div className="form-group">
              <label htmlFor="direct-video-file">Select Video File (.mp4, .mkv, .mov, .webm)</label>
              <input
                id="direct-video-file"
                type="file"
                accept="video/*,.mkv,.mp4,.avi,.mov,.webm"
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
                value={directTitle}
                onChange={(e) => setDirectTitle(e.target.value)}
              />
            </div>

            {directUploading && (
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
                      width: `${directProgress}%`,
                      height: '100%',
                      background: 'var(--accent-gradient)',
                      transition: 'width 200ms ease',
                    }}
                  />
                </div>
                <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '6px' }}>
                  Uploading to Google Drive: {directProgress}%
                </p>
              </div>
            )}

            {directError && <p className="validation-status invalid" style={{ marginBottom: '12px' }}>{directError}</p>}
            {directMessage && (
              <div style={{ marginBottom: '12px' }}>
                <p className="validation-status valid">{directMessage}</p>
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

            <button type="submit" className="btn-primary" disabled={directUploading || !selectedVideo}>
              {directUploading ? `Uploading (${directProgress}%)...` : '⬆ Upload File to Google Drive'}
            </button>
          </form>
        )}
      </main>
    </div>
  );
};

export default UploadPage;
