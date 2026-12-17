import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import appConfig from '../config/appConfig';
import { useAuth } from '../contexts/AuthContext';
import { clearCatalogCache } from '../services/movieCatalog';
import {
  getSavedBridgeMode,
  saveBridgeMode,
  getSavedLaptopUrl,
  saveLaptopUrl,
  getSavedRenderUrl,
  saveRenderUrl,
  getSavedBridgeSecret,
  saveBridgeSecret,
  getTrackedJobRefs,
  removeTrackedJobRef,
  setActiveUploadFlag,
  isJobInProgress,
  probeAndResolveRouting,
  wakeBridgeServer,
  createTorrentUploadJob,
  listTorrentJobs,
  fetchTorrentJobStatus,
  pauseTorrentJob,
  resumeTorrentJob,
  cancelTorrentJob,
  updateJobAccessToken,
  getTransferHistory,
  recordTransferHistory,
  clearTransferHistory,
  tryAcquireFailoverLock,
  releaseFailoverLock,
  DirectResumableUploader,
  type BridgeKind,
  type BridgeMode,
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

  // Dual-engine routing state
  const [bridgeMode, setBridgeMode] = useState<BridgeMode>(getSavedBridgeMode);
  const [laptopUrl, setLaptopUrl] = useState<string>(getSavedLaptopUrl);
  const [renderUrl, setRenderUrl] = useState<string>(getSavedRenderUrl);
  const [bridgeSecret, setBridgeSecret] = useState<string>(getSavedBridgeSecret);

  const [laptopOnline, setLaptopOnline] = useState<boolean>(false);
  const [renderOnline, setRenderOnline] = useState<boolean>(false);
  const [activeKind, setActiveKind] = useState<BridgeKind>('render');
  const [engineChecking, setEngineChecking] = useState<boolean>(false);
  const [engineStatusText, setEngineStatusText] = useState<string>('Checking available upload servers...');
  const [totalServerDiskBytes, setTotalServerDiskBytes] = useState<number>(0);

  // Torrent form state
  const [magnetUri, setMagnetUri] = useState<string>('');
  const [torrentFileName, setTorrentFileName] = useState<string>('');
  const [torrentBase64, setTorrentBase64] = useState<string>('');
  const [customTitle, setCustomTitle] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [failoverNotice, setFailoverNotice] = useState<string | null>(null);

  // Active jobs & persistent history
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const jobsRef = useRef<UploadJob[]>([]);
  jobsRef.current = jobs;
  const [history, setHistory] = useState<TransferHistoryItem[]>(getTransferHistory);
  const [justCompletedTitle, setJustCompletedTitle] = useState<string | null>(null);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const recordedIdsRef = useRef<Set<string>>(new Set(getTransferHistory().map((h) => h.id)));
  const jobFailureCountsRef = useRef<Record<string, number>>({});
  const syncInFlightRef = useRef<boolean>(false);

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
          source: j.serverKind || 'cloud',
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

  const ensureDriveUploadToken = useCallback(async (): Promise<string | null> => {
    if (hasUploadAccess && accessToken) {
      return accessToken;
    }
    return await loginForUpload();
  }, [hasUploadAccess, accessToken, loginForUpload]);

  const runRoutingProbe = useCallback(
    async (explicitMode?: BridgeMode, explicitLaptop?: string, explicitRender?: string, wakeRenderIfDown = false) => {
      const mode = explicitMode ?? bridgeMode;
      const cleanLaptop = saveLaptopUrl(explicitLaptop ?? laptopUrl);
      const cleanRender = saveRenderUrl(explicitRender ?? renderUrl);
      saveBridgeMode(mode);
      saveBridgeSecret(bridgeSecret);

      setEngineChecking(true);
      try {
        let probe = await probeAndResolveRouting({
          mode,
          laptopUrl: cleanLaptop,
          renderUrl: cleanRender,
        });

        if (probe.laptopUrl !== laptopUrl) {
          setLaptopUrl(probe.laptopUrl);
        }

        // If Laptop isn't online (or mode is render-only) and Render was asleep, wake Render when requested
        if (wakeRenderIfDown && !probe.renderOnline && (mode === 'render' || (mode === 'auto' && !probe.laptopOnline))) {
          setEngineStatusText('Waking Render Cloud server (cold start can take 30–50s)...');
          const rHealth = await wakeBridgeServer(cleanRender, (attempt, max) => {
            setEngineStatusText(`Waking Render Cloud server (${attempt}/${max})...`);
          });
          probe = {
            ...probe,
            renderOnline: true,
            renderHealth: rHealth,
          };
          if (rHealth.laptopTunnelUrl && mode === 'auto') {
            const discovered = saveLaptopUrl(rHealth.laptopTunnelUrl);
            setLaptopUrl(discovered);
            const recheck = await probeAndResolveRouting({
              mode,
              laptopUrl: discovered,
              renderUrl: cleanRender,
            });
            probe = recheck;
          }
        }

        setLaptopOnline(probe.laptopOnline);
        setRenderOnline(probe.renderOnline);
        setActiveKind(probe.activeKind);

        if (mode === 'auto') {
          if (probe.laptopOnline) {
            setEngineStatusText('Auto Routing: Using Laptop Tunnel (Online • Full Speed)');
          } else if (probe.renderOnline) {
            setEngineStatusText('Auto Routing: Laptop offline — using Render Cloud');
          } else {
            setEngineStatusText('Auto Routing: Laptop offline • Render Cloud sleeping (auto-wakes on upload)');
          }
        } else if (mode === 'laptop') {
          setEngineStatusText(
            probe.laptopOnline
              ? 'Laptop Tunnel Only: Connected'
              : 'Laptop Tunnel Only: Offline (start backend/start-tunnel.bat on your laptop)'
          );
        } else {
          setEngineStatusText(
            probe.renderOnline
              ? 'Render Cloud Only: Connected'
              : 'Render Cloud Only: Sleeping (auto-wakes when you upload)'
          );
        }

        return probe;
      } finally {
        setEngineChecking(false);
      }
    },
    [bridgeMode, laptopUrl, renderUrl, bridgeSecret]
  );

  // Sync active jobs across BOTH tracked job refs and any online servers
  const syncAllJobs = useCallback(async () => {
    if (syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    try {
      const secret = getSavedBridgeSecret();
      const refs = getTrackedJobRefs();
      const collected = new Map<string, UploadJob>();
      let combinedDisk = 0;

      // 1. Poll every tracked active job from its owning server
      for (const ref of refs) {
        try {
          const { job } = await fetchTorrentJobStatus(ref.serverUrl, ref.id, secret, ref.serverKind);
          jobFailureCountsRef.current[ref.id] = 0;

          if (isJobInProgress(job)) {
            collected.set(job.id, job);
            combinedDisk += job.serverDiskBytes || 0;
          } else {
            syncHistoryFromJobs([job]);
            removeTrackedJobRef(ref.id);
          }
        } catch (err: any) {
          if (err?.status === 404) {
            removeTrackedJobRef(ref.id);
            continue;
          }

          const count = (jobFailureCountsRef.current[ref.id] || 0) + 1;
          jobFailureCountsRef.current[ref.id] = count;

          // Auto-failover: if a Laptop job drops mid-transfer while browser is online & mode is Auto, re-queue on Render once!
          if (
            navigator.onLine &&
            bridgeMode === 'auto' &&
            ref.serverKind === 'laptop' &&
            count >= 3 &&
            renderUrl &&
            (ref.magnetUri || ref.torrentBase64) &&
            tryAcquireFailoverLock(ref.id)
          ) {
            try {
              const token = await ensureDriveUploadToken();
              if (token) {
                setFailoverNotice(`Laptop went offline — moving "${ref.fileName || 'download'}" to Render Cloud...`);
                await wakeBridgeServer(renderUrl);
                const failoverJob = await createTorrentUploadJob({
                  baseUrl: renderUrl,
                  serverKind: 'render',
                  secret,
                  magnetUri: ref.magnetUri,
                  torrentBase64: ref.torrentBase64,
                  customTitle: ref.customTitle,
                  folderId: ref.folderId || appConfig.driveFolderId,
                  accessToken: token,
                });
                removeTrackedJobRef(ref.id);
                collected.set(failoverJob.id, failoverJob);
                setLaptopOnline(false);
                setActiveKind('render');
                setFailoverNotice(`"${failoverJob.fileName}" failed over to Render Cloud seamlessly.`);
                continue;
              }
            } catch {
              releaseFailoverLock(ref.id);
            }
          } else if (navigator.onLine && count >= 5) {
            // Drop unreachable dead job ref so it doesn't accumulate repeated failure noise
            removeTrackedJobRef(ref.id);
            continue;
          }

          const prevJob = jobsRef.current.find((j) => j.id === ref.id);
          if (prevJob) collected.set(prevJob.id, prevJob);
        }
      }

      // 2. Also discover active jobs started from another device on currently online servers
      const serverCandidates: Array<{ url: string; kind: BridgeKind }> = [];
      if (laptopOnline && laptopUrl) serverCandidates.push({ url: laptopUrl, kind: 'laptop' });
      if (renderOnline && renderUrl) serverCandidates.push({ url: renderUrl, kind: 'render' });

      for (const srv of serverCandidates) {
        try {
          const res = await listTorrentJobs(srv.url, secret, srv.kind);
          syncHistoryFromJobs(res.jobs);
          for (const j of res.jobs) {
            if (isJobInProgress(j) && !collected.has(j.id)) {
              collected.set(j.id, j);
            }
          }
          if (res.totalServerDiskBytes > combinedDisk) {
            combinedDisk = res.totalServerDiskBytes;
          }
        } catch {
          // Ignore transient list errors
        }
      }

      const nextActive = Array.from(collected.values()).sort((a, b) => b.createdAt - a.createdAt);
      setJobs(nextActive);
      setTotalServerDiskBytes(combinedDisk);
      setActiveUploadFlag(nextActive.length > 0 || getTrackedJobRefs().length > 0);
    } finally {
      syncInFlightRef.current = false;
    }
  }, [bridgeMode, laptopOnline, laptopUrl, renderOnline, renderUrl, syncHistoryFromJobs, ensureDriveUploadToken]);

  // Initial engine probe & restore on mount
  useEffect(() => {
    void runRoutingProbe().then(() => void syncAllJobs());
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onHistoryUpdate = () => setHistory(getTransferHistory());
    window.addEventListener('transfer-history-updated', onHistoryUpdate);
    return () => window.removeEventListener('transfer-history-updated', onHistoryUpdate);
  }, []);

  // Monitor browser online/offline state
  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      void runRoutingProbe().then(() => void syncAllJobs());
    };
    const onOffline = () => setIsOnline(false);

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [runRoutingProbe, syncAllJobs]);

  // Background routing monitor (every 10s): detects Laptop coming back online -> switches back to Laptop automatically!
  useEffect(() => {
    if (bridgeMode !== 'auto') return;
    const timer = window.setInterval(() => {
      if (!navigator.onLine) return;
      void runRoutingProbe();
    }, 10000);
    return () => clearInterval(timer);
  }, [bridgeMode, runRoutingProbe]);

  // Poll active jobs every 2.5s
  useEffect(() => {
    if (!hasLiveJobs) {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      return;
    }

    pollTimerRef.current = window.setInterval(() => {
      if (navigator.onLine) {
        void syncAllJobs();
      }
    }, 2500);
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [hasLiveJobs, syncAllJobs]);

  // Keep running/auth-paused jobs synced only when accessToken itself changes
  useEffect(() => {
    if (!accessToken || !hasUploadAccess) return;
    const active = jobsRef.current.filter(isJobInProgress);
    for (const job of active) {
      if (job.serverUrl) {
        void updateJobAccessToken(job.serverUrl, job.id, accessToken, bridgeSecret, job.serverKind).then(
          (updated) => {
            if (updated) {
              setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
            }
          }
        );
      }
    }
  }, [accessToken, hasUploadAccess, bridgeSecret]);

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

  const handleTorrentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFailoverNotice(null);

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

      // Resolve live server right at submit time (wake Render automatically if selected/fallback)
      const probe = await runRoutingProbe(bridgeMode, laptopUrl, renderUrl, true);

      if (bridgeMode === 'laptop' && !probe.laptopOnline) {
        throw new Error('Laptop Tunnel is offline. Start backend/start-tunnel.bat on your laptop or switch mode to Auto.');
      }
      if (!probe.activeUrl) {
        throw new Error('No upload server URL is configured.');
      }

      const job = await createTorrentUploadJob({
        baseUrl: probe.activeUrl,
        serverKind: probe.activeKind,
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

  const handlePauseJob = async (job: UploadJob) => {
    if (!job.serverUrl) return;
    setBusyJobId(job.id);
    setFormError(null);
    try {
      const updated = await pauseTorrentJob(job.serverUrl, job.id, bridgeSecret, job.serverKind);
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not pause job.');
    } finally {
      setBusyJobId(null);
    }
  };

  const handleResumeJob = async (job: UploadJob) => {
    if (!job.serverUrl) return;
    setBusyJobId(job.id);
    setFormError(null);
    try {
      const token = await ensureDriveUploadToken();
      const updated = await resumeTorrentJob(job.serverUrl, job.id, token, bridgeSecret, job.serverKind);
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not resume job.');
    } finally {
      setBusyJobId(null);
    }
  };

  const handleCancelJob = async (job: UploadJob) => {
    setBusyJobId(job.id);
    setFormError(null);
    try {
      if (job.serverUrl) {
        const updated = await cancelTorrentJob(job.serverUrl, job.id, bridgeSecret, job.serverKind);
        syncHistoryFromJobs([updated]);
      }
    } catch {
      recordedIdsRef.current.add(job.id);
      setHistory(
        recordTransferHistory({
          id: job.id,
          fileName: job.fileName,
          status: 'cancelled',
          totalBytes: job.totalBytes,
          driveFileId: null,
          error: null,
          source: job.serverKind || 'cloud',
          finishedAt: Date.now(),
        })
      );
    } finally {
      removeTrackedJobRef(job.id);
      setJobs((prev) => prev.filter((j) => j.id !== job.id));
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
          Automatically uses your fast Laptop Tunnel whenever your laptop is on, and seamlessly falls back to Render Cloud when it is off.
        </p>
      </header>

      <main className="admin-content">
        {!isOnline && (
          <div className="admin-notice" style={{ borderColor: 'var(--warning)' }}>
            <h3 style={{ color: 'var(--warning)' }}>📡 Your device is offline</h3>
            <p>
              Any cloud upload already running continues on the server. Direct file uploads from this device are paused and will auto-resume once internet returns.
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
            {/* Routing Engine Card */}
            <div className="admin-form">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '14px' }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: '16px' }}>Upload Server Routing</div>
                  <div style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '2px' }}>
                    {engineStatusText}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-secondary btn-small"
                  onClick={() => void runRoutingProbe(bridgeMode, laptopUrl, renderUrl, true).then(() => void syncAllJobs())}
                  disabled={engineChecking}
                >
                  {engineChecking ? 'Checking...' : 'Test & Connect'}
                </button>
              </div>

              {/* 3-way Mode Selector */}
              <div className="category-tabs" style={{ marginBottom: '16px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`category-tab ${bridgeMode === 'auto' ? 'active' : ''}`}
                  onClick={() => {
                    setBridgeMode('auto');
                    void runRoutingProbe('auto', laptopUrl, renderUrl, false);
                  }}
                >
                  ⚡ Auto (Laptop → Render)
                </button>
                <button
                  type="button"
                  className={`category-tab ${bridgeMode === 'laptop' ? 'active' : ''}`}
                  onClick={() => {
                    setBridgeMode('laptop');
                    void runRoutingProbe('laptop', laptopUrl, renderUrl, false);
                  }}
                >
                  💻 Laptop Tunnel Only
                </button>
                <button
                  type="button"
                  className={`category-tab ${bridgeMode === 'render' ? 'active' : ''}`}
                  onClick={() => {
                    setBridgeMode('render');
                    void runRoutingProbe('render', laptopUrl, renderUrl, false);
                  }}
                >
                  ☁️ Render Cloud Only
                </button>
              </div>

              {/* Dual Health Pills */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '12px', marginBottom: '14px' }}>
                <div
                  style={{
                    background: 'var(--bg-surface)',
                    padding: '12px',
                    borderRadius: '8px',
                    border: `1px solid ${activeKind === 'laptop' && laptopOnline ? 'var(--success)' : 'var(--border-card)'}`,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                    <span style={{ fontWeight: 600, fontSize: '14px' }}>💻 Laptop Tunnel</span>
                    <span style={{ fontSize: '12px', color: laptopOnline ? 'var(--success)' : 'var(--text-muted)' }}>
                      {laptopOnline ? '● Online (Active)' : '○ Offline'}
                    </span>
                  </div>
                  <input
                    id="laptop-url"
                    type="url"
                    placeholder="https://...lhr.life (auto-discovered when running)"
                    value={laptopUrl}
                    onChange={(e) => {
                      setLaptopUrl(e.target.value);
                      saveLaptopUrl(e.target.value);
                    }}
                    style={{
                      fontSize: '13px',
                      padding: '8px 10px',
                      background: 'var(--bg-card)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>

                <div
                  style={{
                    background: 'var(--bg-surface)',
                    padding: '12px',
                    borderRadius: '8px',
                    border: `1px solid ${activeKind === 'render' ? 'var(--accent-primary)' : 'var(--border-card)'}`,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                    <span style={{ fontWeight: 600, fontSize: '14px' }}>☁️ Render Cloud (Fallback)</span>
                    <span style={{ fontSize: '12px', color: renderOnline ? 'var(--success)' : 'var(--text-muted)' }}>
                      {renderOnline ? (activeKind === 'render' ? '● Online (Active)' : '● Standby') : '○ Sleeping'}
                    </span>
                  </div>
                  <input
                    id="render-url"
                    type="url"
                    placeholder="https://nandurulz.onrender.com"
                    value={renderUrl}
                    onChange={(e) => {
                      setRenderUrl(e.target.value);
                      saveRenderUrl(e.target.value);
                    }}
                    style={{
                      fontSize: '13px',
                      padding: '8px 10px',
                      background: 'var(--bg-card)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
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

            {failoverNotice && (
              <div className="admin-notice" style={{ borderColor: 'var(--accent-primary)' }}>
                <p style={{ color: 'var(--accent-primary)' }}>⚡ {failoverNotice}</p>
              </div>
            )}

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
                  {submitting
                    ? 'Starting Transfer...'
                    : `⬇ Upload via ${
                        bridgeMode === 'laptop' || (bridgeMode === 'auto' && laptopOnline)
                          ? 'Laptop Tunnel'
                          : bridgeMode === 'render'
                          ? 'Render Cloud'
                          : 'Best Available Server'
                      }`}
                </button>
                <span style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                  Auto mode prefers your Laptop when online, fails over to Render if it goes offline, and switches back when your Laptop returns.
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

            {/* Active Transfers */}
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
                            <div style={{ fontWeight: 700, fontSize: '16px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                              <span>{job.fileName}</span>
                              <span
                                style={{
                                  fontSize: '11px',
                                  fontWeight: 600,
                                  padding: '2px 8px',
                                  borderRadius: '999px',
                                  background: job.serverKind === 'laptop' ? 'rgba(52, 211, 153, 0.15)' : 'rgba(121, 184, 243, 0.15)',
                                  color: job.serverKind === 'laptop' ? 'var(--success)' : 'var(--accent-primary)',
                                }}
                              >
                                {job.serverKind === 'laptop' ? '💻 Laptop Tunnel' : '☁️ Render Cloud'}
                              </span>
                            </div>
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
                                  isPaused ? void handleResumeJob(job) : void handlePauseJob(job)
                                }
                              >
                                {isPaused ? '▶ Resume' : '⏸ Pause'}
                              </button>
                              <button
                                type="button"
                                className="btn-secondary btn-small"
                                style={{ color: 'var(--error)' }}
                                disabled={busyJobId === job.id}
                                onClick={() => void handleCancelJob(job)}
                              >
                                ✕ Cancel
                              </button>
                            </div>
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

        {/* Persistent Transfer History */}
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
                      {` • ${
                        item.source === 'laptop'
                          ? 'Laptop'
                          : item.source === 'direct'
                          ? 'Direct'
                          : 'Render'
                      }`}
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
