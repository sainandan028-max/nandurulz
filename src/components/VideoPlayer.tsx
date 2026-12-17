import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import type { Movie } from '../types/movie';
import { getDrivePreviewUrl } from '../services/drive';
import { getProgress } from '../services/playback';
import { usePlaybackProgress } from '../hooks/usePlaybackProgress';
import PlayerControls from './PlayerControls';
import appConfig from '../config/appConfig';

interface VideoPlayerProps {
  movie: Movie;
  startFromBeginning?: boolean;
  onBack: () => void;
}

const VideoPlayer: React.FC<VideoPlayerProps> = ({
  movie,
  startFromBeginning = false,
  onBack,
}) => {
  const [playerMode, setPlayerMode] = useState<'direct' | 'preview'>('direct');
  const [isLoading, setIsLoading] = useState(true);
  const [showStandaloneBar, setShowStandaloneBar] = useState(true);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hasSetInitialTime = useRef(false);
  const pendingResumeTimeRef = useRef<number | null>(null);
  const standaloneTimerRef = useRef<number | null>(null);

  // Reset initial time flag when switching movies
  useEffect(() => {
    hasSetInitialTime.current = false;
    pendingResumeTimeRef.current = null;
    setIsLoading(true);
  }, [movie.driveFileId]);

  // Auto-hide standalone bar
  const showStandaloneBarTemporarily = useCallback(() => {
    setShowStandaloneBar(true);
    if (standaloneTimerRef.current) clearTimeout(standaloneTimerRef.current);
    standaloneTimerRef.current = window.setTimeout(() => {
      setShowStandaloneBar(false);
    }, 4000);
  }, []);

  useEffect(() => {
    if (playerMode === 'preview') {
      showStandaloneBarTemporarily();
      const handleActivity = () => showStandaloneBarTemporarily();
      window.addEventListener('mousemove', handleActivity);
      window.addEventListener('touchstart', handleActivity);
      window.addEventListener('keydown', handleActivity);
      return () => {
        window.removeEventListener('mousemove', handleActivity);
        window.removeEventListener('touchstart', handleActivity);
        window.removeEventListener('keydown', handleActivity);
        if (standaloneTimerRef.current) clearTimeout(standaloneTimerRef.current);
      };
    }
  }, [playerMode, showStandaloneBarTemporarily]);

  // Playback progress tracking
  usePlaybackProgress({
    movieId: movie.driveFileId,
    videoRef,
    enabled: playerMode === 'direct',
  });

  // Memoize direct stream URL so UI re-renders never disturb the active <video> src
  const directStreamUrl = useMemo(() => {
    const token = localStorage.getItem('gdrive_access_token');
    const authParam = token
      ? `access_token=${encodeURIComponent(token)}`
      : `key=${encodeURIComponent(appConfig.googleApiKey)}`;

    return `https://www.googleapis.com/drive/v3/files/${movie.driveFileId}?alt=media&${authParam}`;
  }, [movie.driveFileId]);

  // Reload the <video> pipeline at a target timestamp (recovers wedged TV hardware decoders / dropped Range connections)
  const handleReloadStream = useCallback((resumeAtTime?: number) => {
    const video = videoRef.current;
    if (!video) return;

    const targetTime =
      typeof resumeAtTime === 'number' && !isNaN(resumeAtTime)
        ? Math.max(0, resumeAtTime)
        : video.currentTime || 0;

    pendingResumeTimeRef.current = targetTime;
    hasSetInitialTime.current = false;
    setIsLoading(true);
    video.load();
  }, []);

  // Set initial time after video loads metadata
  useEffect(() => {
    const video = videoRef.current;
    if (!video || playerMode !== 'direct') return;

    const handleLoadedMetadata = () => {
      setIsLoading(false);
      if (!hasSetInitialTime.current) {
        hasSetInitialTime.current = true;
        if (pendingResumeTimeRef.current !== null) {
          const target = Math.min(pendingResumeTimeRef.current, video.duration || pendingResumeTimeRef.current);
          pendingResumeTimeRef.current = null;
          video.currentTime = Math.max(0, target);
        } else if (!startFromBeginning) {
          const progress = getProgress(movie.driveFileId);
          if (progress && !progress.completed && progress.currentTime > 10) {
            video.currentTime = progress.currentTime;
          }
        }
        video.play().catch(() => {
          // Autoplay may be blocked
        });
      }
    };

    const handleError = () => {
      setIsLoading(false);
      // Automatically fallback to Google Player if the format is unsupported (MKV) or rate limited
      setPlayerMode('preview');
    };

    const handleCanPlay = () => {
      setIsLoading(false);
    };

    video.addEventListener('loadedmetadata', handleLoadedMetadata);
    video.addEventListener('error', handleError);
    video.addEventListener('canplay', handleCanPlay);

    return () => {
      video.removeEventListener('loadedmetadata', handleLoadedMetadata);
      video.removeEventListener('error', handleError);
      video.removeEventListener('canplay', handleCanPlay);
    };
  }, [movie.driveFileId, startFromBeginning, playerMode]);

  const previewUrl = getDrivePreviewUrl(movie.driveFileId, movie.resourceKey);

  return (
    <div className="player-container">
      {playerMode === 'direct' ? (
        <>
          {isLoading && (
            <div className="player-loading">
              <div className="loading-spinner large" />
              <p>Loading video stream...</p>
            </div>
          )}
          <video
            ref={videoRef}
            className="player-video"
            src={directStreamUrl}
            playsInline
            preload="auto"
            style={{ width: '100%', height: '100%', objectFit: 'contain' }}
          />
          <PlayerControls
            videoRef={videoRef}
            onBack={onBack}
            title={movie.title}
            onReloadStream={handleReloadStream}
            onFallbackToPreview={() => setPlayerMode('preview')}
          />
        </>
      ) : (
        <>
          <div
            className="player-top-bar-standalone"
            style={{
              position: 'absolute', top: 0, left: 0, right: 0, zIndex: 50, background: 'linear-gradient(to bottom, rgba(0,0,0,0.8), transparent)', padding: '20px',
              opacity: showStandaloneBar ? 1 : 0,
              pointerEvents: showStandaloneBar ? 'auto' : 'none',
              transition: 'opacity 0.3s ease'
            }}
            onMouseEnter={showStandaloneBarTemporarily}
          >
            <button className="player-btn player-back-btn" onClick={onBack} data-focusable="true" style={{ fontSize: '18px' }}>← Back</button>
            <span style={{ color: 'white', marginLeft: 20, fontSize: '18px', fontWeight: 'bold' }}>{movie.title} (Drive Player)</span>
          </div>
          {/* Invisible trigger area at the top to catch mouse moves even if iframe steals focus */}
          <div
            style={{ position: 'absolute', top: 0, left: 0, right: 0, height: '40px', zIndex: 40 }}
            onMouseMove={showStandaloneBarTemporarily}
          />
          <iframe
            className="player-iframe"
            src={previewUrl}
            title={`${movie.title} - Google Drive Player`}
            allow="autoplay; encrypted-media; fullscreen"
            allowFullScreen
            tabIndex={0}
            ref={(el) => {
              if (el) {
                // Attempt to force focus onto the iframe for Silk browser
                setTimeout(() => el.focus(), 500);
              }
            }}
            onLoad={(e) => {
              setIsLoading(false);
              const target = e.target as HTMLIFrameElement;
              target.focus();
            }}
            style={{ width: '100%', height: '100%', border: 'none' }}
          />
        </>
      )}
    </div>
  );
};

export default VideoPlayer;
