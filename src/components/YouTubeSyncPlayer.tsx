import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

interface YTPlayerInstance {
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  setPlaybackRate: (suggestedRate: number) => void;
  getPlayerState: () => number;
  destroy: () => void;
}

interface YTNamespace {
  Player: new (
    element: HTMLElement | string,
    options: {
      videoId: string;
      width?: string | number;
      height?: string | number;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: (e: { target: YTPlayerInstance }) => void;
        onStateChange?: (e: { data: number; target: YTPlayerInstance }) => void;
        onError?: (e: { data: number }) => void;
      };
    }
  ) => YTPlayerInstance;
  PlayerState: {
    UNSTARTED: number;
    ENDED: number;
    PLAYING: number;
    PAUSED: number;
    BUFFERING: number;
    CUED: number;
  };
}

declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<YTNamespace> | null = null;

function loadYouTubeIframeApi(): Promise<YTNamespace> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('YouTube IFrame API requires a browser environment.'));
  }
  if (window.YT?.Player) {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) {
    return ytApiPromise;
  }

  ytApiPromise = new Promise<YTNamespace>((resolve, reject) => {
    const prevCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prevCallback?.();
      if (window.YT?.Player) {
        resolve(window.YT);
      } else {
        reject(new Error('YouTube IFrame Player API failed to initialize.'));
      }
    };

    const existingScript = document.querySelector<HTMLScriptElement>(
      'script[src="https://www.youtube.com/iframe_api"]'
    );
    if (!existingScript) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => {
        ytApiPromise = null;
        reject(new Error('Unable to load YouTube IFrame API script.'));
      };
      document.head.appendChild(script);
    }
  });

  return ytApiPromise;
}

export interface YouTubePlayerHandle {
  seekTo: (seconds: number, autoplay?: boolean) => void;
  play: () => void;
  pause: () => void;
  setPlaybackRate: (rate: number) => void;
}

interface YouTubeSyncPlayerProps {
  videoId: string;
  playbackRate?: number;
  onReady?: () => void;
  onTimeUpdate?: (currentTime: number, duration: number, isPlaying: boolean) => void;
  onPlayStateChange?: (isPlaying: boolean) => void;
  onDurationChange?: (duration: number) => void;
  onError?: (message: string) => void;
  className?: string;
  followAppTheme?: boolean;
}

function mapYouTubeErrorCode(code: number): string {
  switch (code) {
    case 2:
      return 'Invalid YouTube video ID parameter.';
    case 5:
      return 'HTML5 player error occurred for this YouTube video.';
    case 100:
      return 'This YouTube video was removed or marked private.';
    case 101:
    case 150:
      return 'The video owner disabled embedded playback on external sites. You can still open it on YouTube.';
    default:
      return `YouTube player reported error code ${code}.`;
  }
}

export const YouTubeSyncPlayer = forwardRef<YouTubePlayerHandle, YouTubeSyncPlayerProps>(
  function YouTubeSyncPlayer(
    {
      videoId,
      playbackRate = 1,
      onReady,
      onTimeUpdate,
      onPlayStateChange,
      onDurationChange,
      onError,
      className = '',
      followAppTheme = false,
    },
    ref
  ) {
    const mountRef = useRef<HTMLDivElement | null>(null);
    const playerRef = useRef<YTPlayerInstance | null>(null);
    const pollTimerRef = useRef<number | null>(null);
    const [playerReady, setPlayerReady] = useState(false);
    const [embedError, setEmbedError] = useState<string | null>(null);

    const callbacksRef = useRef({
      onReady,
      onTimeUpdate,
      onPlayStateChange,
      onDurationChange,
      onError,
    });
    useEffect(() => {
      callbacksRef.current = {
        onReady,
        onTimeUpdate,
        onPlayStateChange,
        onDurationChange,
        onError,
      };
    }, [onReady, onTimeUpdate, onPlayStateChange, onDurationChange, onError]);

    useImperativeHandle(
      ref,
      () => ({
        seekTo: (seconds: number, autoplay = true) => {
          const p = playerRef.current;
          if (!p) return;
          p.seekTo(Math.max(0, seconds), true);
          if (autoplay) {
            p.playVideo();
          }
          const dur = p.getDuration?.() || 0;
          callbacksRef.current.onTimeUpdate?.(Math.max(0, seconds), dur, autoplay);
        },
        play: () => {
          playerRef.current?.playVideo();
        },
        pause: () => {
          playerRef.current?.pauseVideo();
        },
        setPlaybackRate: (rate: number) => {
          playerRef.current?.setPlaybackRate?.(rate);
        },
      }),
      []
    );

    useEffect(() => {
      let disposed = false;
      setPlayerReady(false);
      setEmbedError(null);

      const stopPolling = () => {
        if (pollTimerRef.current !== null) {
          window.clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
        }
      };

      const startPolling = (player: YTPlayerInstance, YT: YTNamespace) => {
        stopPolling();
        pollTimerRef.current = window.setInterval(() => {
          if (disposed) return;
          try {
            const t = player.getCurrentTime?.() ?? 0;
            const d = player.getDuration?.() ?? 0;
            const state = player.getPlayerState?.();
            const playing = state === YT.PlayerState.PLAYING;
            callbacksRef.current.onTimeUpdate?.(t, d, playing);
          } catch {
            // Ignore transient player reads during teardown
          }
        }, 180);
      };

      void loadYouTubeIframeApi()
        .then((YT) => {
          if (disposed || !mountRef.current) return;

          // Clear mount host cleanly before creating YT.Player
          mountRef.current.innerHTML = '';
          const playerNode = document.createElement('div');
          playerNode.className = 'w-full h-full';
          mountRef.current.appendChild(playerNode);

          const player = new YT.Player(playerNode, {
            videoId,
            width: '100%',
            height: '100%',
            playerVars: {
              playsinline: 1,
              rel: 0,
              modestbranding: 1,
              enablejsapi: 1,
              origin: window.location.origin,
            },
            events: {
              onReady: (e) => {
                if (disposed) return;
                setPlayerReady(true);
                const d = e.target.getDuration?.() ?? 0;
                if (d > 0) callbacksRef.current.onDurationChange?.(d);
                e.target.setPlaybackRate?.(playbackRate);
                callbacksRef.current.onReady?.();
              },
              onStateChange: (e) => {
                if (disposed) return;
                const state = e.data;
                const playing = state === YT.PlayerState.PLAYING;
                callbacksRef.current.onPlayStateChange?.(playing);
                const d = e.target.getDuration?.() ?? 0;
                if (d > 0) callbacksRef.current.onDurationChange?.(d);

                if (playing) {
                  startPolling(e.target, YT);
                } else {
                  stopPolling();
                  const t = e.target.getCurrentTime?.() ?? 0;
                  callbacksRef.current.onTimeUpdate?.(t, d, false);
                }
              },
              onError: (e) => {
                if (disposed) return;
                const msg = mapYouTubeErrorCode(e.data);
                setEmbedError(msg);
                callbacksRef.current.onError?.(msg);
              },
            },
          });

          playerRef.current = player;
        })
        .catch((err) => {
          if (disposed) return;
          const msg = err instanceof Error ? err.message : 'Unable to load YouTube player.';
          setEmbedError(msg);
          callbacksRef.current.onError?.(msg);
        });

      return () => {
        disposed = true;
        stopPolling();
        try {
          playerRef.current?.destroy();
        } catch {
          // Ignore destroy error
        }
        playerRef.current = null;
      };
    }, [videoId]);

    useEffect(() => {
      if (playerReady) {
        try {
          playerRef.current?.setPlaybackRate?.(playbackRate);
        } catch {
          // Ignore if player doesn't support rate change yet
        }
      }
    }, [playbackRate, playerReady]);

    const playerSurfaceClass = followAppTheme ? 'bg-surface dark:bg-chrome' : 'bg-chrome';
    const errorSurfaceClass = followAppTheme
      ? 'bg-surface/95 dark:bg-chrome/92 text-text dark:text-stone-100 border-line dark:border-stone-700'
      : 'bg-chrome/92 text-stone-100 border-stone-700';

    return (
      <div className={`relative aspect-video w-full rounded-2xl overflow-hidden ${playerSurfaceClass} border border-line ${className}`}>
        <div ref={mountRef} className="w-full h-full" />
        {embedError && (
          <div className={`absolute inset-x-3 bottom-3 rounded-xl border ${errorSurfaceClass} px-3.5 py-2.5 text-xs leading-relaxed`}>
            {embedError}
          </div>
        )}
      </div>
    );
  }
);
