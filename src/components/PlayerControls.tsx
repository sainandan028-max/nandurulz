import React, { useState, useRef, useEffect, useCallback } from 'react';
import type { ViewMode } from '../types/movie';
import { formatTime } from '../services/playback';
import { useRemoteNavigation } from '../hooks/useRemoteNavigation';

interface PlayerControlsProps {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  onBack: () => void;
  title: string;
  onReloadStream?: (resumeAtTime?: number) => void;
  onFallbackToPreview?: () => void;
}

const SEEK_DEBOUNCE_MS = 260;
const SEEK_WATCHDOG_MS = 5500;
const STALL_WARNING_MS = 6000;

const PlayerControls: React.FC<PlayerControlsProps> = ({
  videoRef,
  onBack,
  title,
  onReloadStream,
  onFallbackToPreview,
}) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [isSeeking, setIsSeeking] = useState(false);
  const [stallWarning, setStallWarning] = useState(false);
  const [seekPreviewTime, setSeekPreviewTime] = useState<number | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [viewMode, setViewMode] = useState<ViewMode>('fit');

  const hideTimerRef = useRef<number | null>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const showControlsRef = useRef(showControls);
  showControlsRef.current = showControls;

  // Seek debouncing & stall recovery refs
  const pendingSeekRef = useRef<number | null>(null);
  const seekDebounceTimerRef = useRef<number | null>(null);
  const seekWatchdogTimerRef = useRef<number | null>(null);
  const lastSeekTargetRef = useRef<number>(0);
  const shouldPlayAfterSeekRef = useRef<boolean>(false);
  const isInternalSeekPauseRef = useRef<boolean>(false);
  const hasAutoRecoveredRef = useRef<boolean>(false);
  const lastProgressTimeRef = useRef<number>(0);

  const clearSeekWatchdog = useCallback(() => {
    if (seekWatchdogTimerRef.current) {
      clearTimeout(seekWatchdogTimerRef.current);
      seekWatchdogTimerRef.current = null;
    }
  }, []);

  const showControlsTemporarily = useCallback(() => {
    setShowControls(true);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    if (isPlaying) {
      hideTimerRef.current = window.setTimeout(() => {
        setShowControls(false);
      }, 4000);
    }
  }, [isPlaying]);

  useRemoteNavigation({
    enabled: showControls,
    containerRef: controlsRef,
    onBack: () => {
      if (document.fullscreenElement) {
        document.exitFullscreen();
      } else {
        onBack();
      }
    }
  });

  const startSeekWatchdog = useCallback(
    (targetTime: number) => {
      clearSeekWatchdog();
      seekWatchdogTimerRef.current = window.setTimeout(() => {
        const video = videoRef.current;
        if (!video) return;

        // If playback already moved past the stall, nothing to recover
        if (!video.seeking && !video.paused && video.readyState >= 3) {
          setIsSeeking(false);
          setStallWarning(false);
          return;
        }

        if (!hasAutoRecoveredRef.current && onReloadStream) {
          hasAutoRecoveredRef.current = true;
          shouldPlayAfterSeekRef.current = true;
          onReloadStream(targetTime);
          seekWatchdogTimerRef.current = window.setTimeout(() => {
            const v = videoRef.current;
            if (v && (v.seeking || v.readyState < 3)) {
              setStallWarning(true);
            }
          }, STALL_WARNING_MS);
        } else {
          setStallWarning(true);
        }
      }, SEEK_WATCHDOG_MS);
    },
    [clearSeekWatchdog, onReloadStream, videoRef]
  );

  // Sync with video element
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const onPlay = () => {
      isInternalSeekPauseRef.current = false;
      setIsPlaying(true);
    };

    const onPlaying = () => {
      isInternalSeekPauseRef.current = false;
      shouldPlayAfterSeekRef.current = false;
      hasAutoRecoveredRef.current = false;
      setIsPlaying(true);
      setIsSeeking(false);
      setStallWarning(false);
      clearSeekWatchdog();
    };

    const onPause = () => {
      if (!isInternalSeekPauseRef.current) {
        setIsPlaying(false);
        setShowControls(true);
      }
    };

    const onTimeUpdate = () => {
      if (pendingSeekRef.current === null) {
        setCurrentTime(video.currentTime);
      }
      if (Math.abs(video.currentTime - lastProgressTimeRef.current) > 0.2) {
        lastProgressTimeRef.current = video.currentTime;
        if (!video.seeking) {
          setIsSeeking(false);
          setStallWarning(false);
          hasAutoRecoveredRef.current = false;
          clearSeekWatchdog();
        }
      }
    };

    const onDurationChange = () => setDuration(video.duration);

    const onVolumeChange = () => {
      setVolume(video.volume);
      setIsMuted(video.muted);
    };

    const onEnded = () => {
      shouldPlayAfterSeekRef.current = false;
      isInternalSeekPauseRef.current = false;
      setIsPlaying(false);
      setIsSeeking(false);
      setShowControls(true);
      clearSeekWatchdog();
    };

    const onSeeking = () => {
      setIsSeeking(true);
    };

    const onSeeked = () => {
      if (shouldPlayAfterSeekRef.current) {
        if (video.readyState >= 2) {
          isInternalSeekPauseRef.current = false;
          video.play().catch(() => {});
        }
        if (video.readyState >= 3) {
          shouldPlayAfterSeekRef.current = false;
          setIsSeeking(false);
          setStallWarning(false);
          clearSeekWatchdog();
        }
      } else if (video.readyState >= 2) {
        setIsSeeking(false);
        setStallWarning(false);
        clearSeekWatchdog();
      }
    };

    const onCanPlay = () => {
      setIsSeeking(false);
      setStallWarning(false);
      clearSeekWatchdog();
      if (shouldPlayAfterSeekRef.current && video.paused) {
        shouldPlayAfterSeekRef.current = false;
        isInternalSeekPauseRef.current = false;
        video.play().catch(() => {});
      }
    };

    const onWaiting = () => {
      if (!video.paused || shouldPlayAfterSeekRef.current) {
        setIsSeeking(true);
        startSeekWatchdog(video.currentTime);
      }
    };

    const onStalled = () => {
      if (!video.paused) {
        if (video.readyState >= 3) {
          video.play().catch(() => {});
        } else {
          setIsSeeking(true);
          startSeekWatchdog(video.currentTime);
        }
      }
    };

    video.addEventListener('play', onPlay);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('pause', onPause);
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('durationchange', onDurationChange);
    video.addEventListener('volumechange', onVolumeChange);
    video.addEventListener('ended', onEnded);
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('stalled', onStalled);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('canplaythrough', onCanPlay);

    return () => {
      clearSeekWatchdog();
      if (seekDebounceTimerRef.current) clearTimeout(seekDebounceTimerRef.current);
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('durationchange', onDurationChange);
      video.removeEventListener('volumechange', onVolumeChange);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('seeking', onSeeking);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('stalled', onStalled);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('canplaythrough', onCanPlay);
    };
  }, [videoRef, clearSeekWatchdog, startSeekWatchdog]);

  // Fullscreen change listener
  useEffect(() => {
    const onFSChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };
    document.addEventListener('fullscreenchange', onFSChange);
    return () => document.removeEventListener('fullscreenchange', onFSChange);
  }, []);

  // Mouse/touch/key activity listener
  useEffect(() => {
    const handleActivity = () => showControlsTemporarily();
    window.addEventListener('mousemove', handleActivity);
    window.addEventListener('touchstart', handleActivity);
    window.addEventListener('keydown', handleActivity);
    return () => {
      window.removeEventListener('mousemove', handleActivity);
      window.removeEventListener('touchstart', handleActivity);
      window.removeEventListener('keydown', handleActivity);
    };
  }, [showControlsTemporarily]);

  // Auto-hide when play state changes to true
  useEffect(() => {
    if (isPlaying) {
      showControlsTemporarily();
    } else if (!isInternalSeekPauseRef.current) {
      setShowControls(true);
    }
  }, [isPlaying, showControlsTemporarily]);

  // Helper: check if a time is already in the browser's downloaded buffer
  const isTimeBuffered = useCallback(
    (time: number): boolean => {
      const video = videoRef.current;
      if (!video) return false;
      for (let i = 0; i < video.buffered.length; i++) {
        if (time >= video.buffered.start(i) && time <= video.buffered.end(i)) {
          return true;
        }
      }
      return false;
    },
    [videoRef]
  );

  // Execute a single clean seek using standard currentTime (avoids TV fastSeek/keyframe freezes)
  const commitSeek = useCallback(
    (targetTime: number) => {
      const video = videoRef.current;
      if (!video) return;

      const maxDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : targetTime;
      const clampedTime = Math.max(0, Math.min(maxDuration, targetTime));
      const buffered = isTimeBuffered(clampedTime);
      const wantPlay = shouldPlayAfterSeekRef.current || !video.paused;

      lastSeekTargetRef.current = clampedTime;
      hasAutoRecoveredRef.current = false;
      setStallWarning(false);
      setCurrentTime(clampedTime);

      if (wantPlay) {
        shouldPlayAfterSeekRef.current = true;
      }

      if (!buffered) {
        setIsSeeking(true);
        // Pause briefly before an unbuffered Range seek so TV hardware decoders flush cleanly
        if (!video.paused) {
          isInternalSeekPauseRef.current = true;
          video.pause();
        }
        startSeekWatchdog(clampedTime);
      } else {
        clearSeekWatchdog();
      }

      video.currentTime = clampedTime;

      if (buffered && wantPlay && video.paused) {
        shouldPlayAfterSeekRef.current = false;
        isInternalSeekPauseRef.current = false;
        video.play().catch(() => {});
      }
    },
    [videoRef, isTimeBuffered, startSeekWatchdog, clearSeekWatchdog]
  );

  const seek = useCallback(
    (time: number) => {
      if (seekDebounceTimerRef.current) {
        clearTimeout(seekDebounceTimerRef.current);
        seekDebounceTimerRef.current = null;
      }
      pendingSeekRef.current = null;
      setSeekPreviewTime(null);
      commitSeek(time);
    },
    [commitSeek]
  );

  const seekRelative = useCallback(
    (delta: number) => {
      const video = videoRef.current;
      if (!video) return;

      const maxDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Number.MAX_SAFE_INTEGER;
      const baseTime = pendingSeekRef.current !== null ? pendingSeekRef.current : video.currentTime;
      const targetTime = Math.max(0, Math.min(maxDuration, baseTime + delta));

      if (!video.paused) {
        shouldPlayAfterSeekRef.current = true;
      }

      pendingSeekRef.current = targetTime;
      setCurrentTime(targetTime);
      setSeekPreviewTime(targetTime);

      if (seekDebounceTimerRef.current) {
        clearTimeout(seekDebounceTimerRef.current);
      }

      // Coalesce rapid TV remote presses into one clean Range seek
      seekDebounceTimerRef.current = window.setTimeout(() => {
        const finalTarget = pendingSeekRef.current;
        pendingSeekRef.current = null;
        seekDebounceTimerRef.current = null;
        setSeekPreviewTime(null);
        if (finalTarget !== null) {
          commitSeek(finalTarget);
        }
      }, SEEK_DEBOUNCE_MS);
    },
    [videoRef, commitSeek]
  );

  // Keyboard controls for player
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      const video = videoRef.current;
      if (!video) return;

      // Don't handle if in an input
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT') return;

      const controlsVisible = showControlsRef.current;

      switch (e.key) {
        case ' ':
        case 'Enter':
          if (!controlsVisible) {
            e.preventDefault();
            if (video.paused) {
              isInternalSeekPauseRef.current = false;
              video.play().catch(() => {});
            } else {
              video.pause();
            }
          }
          // If controls are shown, useRemoteNavigation handles Enter
          break;
        case 'ArrowLeft':
          if (!controlsVisible) {
            e.preventDefault();
            seekRelative(-10);
            showControlsTemporarily();
          }
          break;
        case 'ArrowRight':
          if (!controlsVisible) {
            e.preventDefault();
            seekRelative(10);
            showControlsTemporarily();
          }
          break;
        case 'ArrowUp':
          if (!controlsVisible) {
            e.preventDefault();
            showControlsTemporarily();
          }
          break;
        case 'ArrowDown':
          if (!controlsVisible) {
            e.preventDefault();
            showControlsTemporarily();
          } else {
            e.preventDefault();
            setShowControls(false);
          }
          break;
        case 'f':
        case 'F':
          e.preventDefault();
          toggleFullscreen();
          break;
        case 'm':
        case 'M':
          e.preventDefault();
          toggleMute();
          break;
        case 'Escape':
        case 'Backspace':
          // useRemoteNavigation handles Backspace/Escape when controls are visible
          if (!controlsVisible) {
            e.preventDefault();
            if (document.fullscreenElement) {
              document.exitFullscreen();
            } else {
              onBack();
            }
          }
          break;
      }
    };

    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [videoRef, onBack, showControlsTemporarily, seekRelative]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    isInternalSeekPauseRef.current = false;
    shouldPlayAfterSeekRef.current = false;
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
  };

  const changeVolume = (v: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = v;
    video.muted = v === 0;
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        const playerContainer = videoRef.current?.closest('.player-container');
        if (playerContainer) {
          await playerContainer.requestFullscreen();
        }
      }
    } catch {
      console.warn('Fullscreen not supported');
    }
  };

  const toggleViewMode = () => {
    const video = videoRef.current;
    if (!video) return;
    const newMode = viewMode === 'fit' ? 'fill' : 'fit';
    setViewMode(newMode);
    video.style.objectFit = newMode === 'fit' ? 'contain' : 'cover';
  };

  const handleProgressClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const bar = e.currentTarget;
    const rect = bar.getBoundingClientRect();
    const percent = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seek(percent * duration);
  };

  const handleProgressTouch = (e: React.TouchEvent<HTMLDivElement>) => {
    const bar = e.currentTarget;
    const rect = bar.getBoundingClientRect();
    const touch = e.touches[0];
    const percent = Math.max(0, Math.min(1, (touch.clientX - rect.left) / rect.width));
    seek(percent * duration);
  };

  const progressPercent = duration > 0 ? (currentTime / duration) * 100 : 0;

  return (
    <div
      ref={controlsRef}
      className={`player-controls-overlay ${showControls ? 'visible' : 'hidden'}`}
      onClick={(e) => {
        // Click on the overlay (not on controls) toggles play
        if (e.target === e.currentTarget) {
          togglePlay();
        }
      }}
    >
      {/* Top bar */}
      <div className="player-top-bar">
        <button
          className="player-btn player-back-btn"
          onClick={onBack}
          aria-label="Go back"
          data-focusable="true"
        >
          ← Back
        </button>
        <div className="player-title">{title}</div>
      </div>

      {/* Seek preview badge while tapping remote */}
      {seekPreviewTime !== null && (
        <div
          style={{
            position: 'absolute',
            top: '38%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
            background: 'rgba(0, 0, 0, 0.85)',
            color: '#fff',
            padding: '10px 20px',
            borderRadius: '8px',
            fontSize: '1.25rem',
            fontWeight: 700,
            zIndex: 30,
            pointerEvents: 'none',
            border: '1px solid rgba(255, 255, 255, 0.2)',
          }}
        >
          {formatTime(seekPreviewTime)}
        </div>
      )}

      {/* Center play button, seeking spinner, or stall recovery prompt */}
      {stallWarning ? (
        <div
          style={{
            position: 'absolute',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
            background: 'rgba(0, 0, 0, 0.92)',
            border: '1px solid rgba(255, 255, 255, 0.2)',
            borderRadius: '12px',
            padding: '20px 24px',
            textAlign: 'center',
            zIndex: 35,
            maxWidth: '90vw',
          }}
        >
          <p style={{ marginBottom: '14px', color: '#fff', fontSize: '16px' }}>
            Stream stalled while seeking on this device.
          </p>
          <div style={{ display: 'flex', gap: '12px', justifyContent: 'center', flexWrap: 'wrap' }}>
            {onReloadStream && (
              <button
                className="btn-primary"
                onClick={() => {
                  setStallWarning(false);
                  hasAutoRecoveredRef.current = false;
                  onReloadStream(lastSeekTargetRef.current || currentTime);
                }}
                data-focusable="true"
              >
                ↻ Retry Stream
              </button>
            )}
            {onFallbackToPreview && (
              <button
                className="btn-secondary"
                onClick={onFallbackToPreview}
                data-focusable="true"
              >
                ▶ Google Drive Player
              </button>
            )}
          </div>
        </div>
      ) : isSeeking ? (
        <div className="player-center-seeking">
          <div className="loading-spinner large" />
        </div>
      ) : !isPlaying ? (
        <button
          className="player-center-play"
          onClick={togglePlay}
          aria-label="Play"
        >
          ▶
        </button>
      ) : null}

      {/* Bottom controls */}
      <div className="player-bottom-bar">
        {/* Progress bar */}
        <div
          className="player-progress-bar"
          onClick={handleProgressClick}
          onTouchMove={handleProgressTouch}
          role="slider"
          aria-label="Video progress"
          aria-valuemin={0}
          aria-valuemax={duration}
          aria-valuenow={currentTime}
        >
          <div className="player-progress-track">
            <div
              className="player-progress-fill"
              style={{ width: `${progressPercent}%` }}
            />
            <div
              className="player-progress-handle"
              style={{ left: `${progressPercent}%` }}
            />
          </div>
        </div>

        <div className="player-controls-row">
          {/* Left controls */}
          <div className="player-controls-left">
            <button
              className="player-btn"
              onClick={() => seekRelative(-10)}
              aria-label="Seek back 10 seconds"
              data-focusable="true"
            >
              ⏪ 10s
            </button>
            <button
              className="player-btn player-btn-play"
              onClick={togglePlay}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              data-focusable="true"
            >
              {isPlaying ? '❚❚' : '▶'}
            </button>
            <button
              className="player-btn"
              onClick={() => seekRelative(10)}
              aria-label="Seek forward 10 seconds"
              data-focusable="true"
            >
              10s ⏩
            </button>

            <div className="player-time">
              {formatTime(currentTime)} / {formatTime(duration)}
            </div>
          </div>

          {/* Right controls */}
          <div className="player-controls-right">
            {/* Volume */}
            <div className="player-volume-group">
              <button
                className="player-btn"
                onClick={toggleMute}
                aria-label={isMuted ? 'Unmute' : 'Mute'}
                data-focusable="true"
              >
                {isMuted || volume === 0 ? '🔇' : volume < 0.5 ? '🔉' : '🔊'}
              </button>
              <input
                type="range"
                className="player-volume-slider"
                min="0"
                max="1"
                step="0.05"
                value={isMuted ? 0 : volume}
                onChange={(e) => changeVolume(parseFloat(e.target.value))}
                aria-label="Volume"
              />
            </div>

            {/* View mode */}
            <button
              className="player-btn"
              onClick={toggleViewMode}
              aria-label={viewMode === 'fit' ? 'Fill screen' : 'Fit screen'}
              data-focusable="true"
            >
              {viewMode === 'fit' ? 'FIT' : 'FILL'}
            </button>

            {/* Fullscreen */}
            <button
              className="player-btn"
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
              data-focusable="true"
            >
              {isFullscreen ? '⛶' : '⛶'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default PlayerControls;
