export function formatTime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '--:--';
  }
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatMinutesLabel(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export function getTodayDateString(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const SUPPORTED_AUDIO_EXTENSIONS = ['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.flac', '.opus'];
const SUPPORTED_VIDEO_EXTENSIONS = ['.mp4', '.webm', '.m4v', '.mov', '.mkv'];
export const MAX_MEDIA_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB streaming cap

export function validateAudioFile(file: File): {
  valid: boolean;
  mediaKind?: 'audio' | 'video';
  reason?: string;
} {
  const lower = file.name.toLowerCase();
  const isAudioExt = SUPPORTED_AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
  const isVideoExt = SUPPORTED_VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext));
  const isAudioMime = file.type.startsWith('audio/');
  const isVideoMime =
    file.type === 'video/mp4' ||
    file.type === 'video/x-m4v' ||
    file.type === 'video/webm' ||
    file.type === 'video/quicktime' ||
    file.type === 'video/x-matroska' ||
    file.type.startsWith('video/');

  if (!isAudioExt && !isVideoExt && !isAudioMime && !isVideoMime) {
    return {
      valid: false,
      reason:
        'Unsupported format. Please select MP4, WEBM, M4V, MOV, MKV, MP3, M4A, WAV, AAC, OGG, or FLAC.',
    };
  }

  if (file.size === 0) {
    return {
      valid: false,
      reason: 'The selected file appears to be empty.',
    };
  }

  if (file.size > MAX_MEDIA_UPLOAD_BYTES) {
    return {
      valid: false,
      reason: `File (${formatBytes(file.size)}) exceeds the 2 GB single-upload limit.`,
    };
  }

  const mediaKind = isVideoMime ? 'video' : isAudioMime ? 'audio' : isVideoExt ? 'video' : 'audio';

  return { valid: true, mediaKind };
}

export interface ParsedEmbedInfo {
  platform: 'youtube' | 'tiktok';
  valid: boolean;
  videoId?: string;
  embedUrl?: string;
  canonicalUrl?: string;
  error?: string;
}

export function parseYouTubeUrl(input: string): ParsedEmbedInfo {
  const trimmed = input.trim();
  if (!trimmed) {
    return { platform: 'youtube', valid: false, error: 'Please paste a YouTube URL.' };
  }
  if (trimmed.length > 2_048) {
    return { platform: 'youtube', valid: false, error: 'YouTube URL is too long.' };
  }
  try {
    const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const url = new URL(withProtocol);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) {
      return { platform: 'youtube', valid: false, error: 'URL must use a valid HTTPS YouTube link.' };
    }
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    let videoId: string | null = null;

    if (host === 'youtube.com' || host === 'm.youtube.com') {
      if (url.pathname === '/watch' || url.pathname === '/watch/') {
        const ids = url.searchParams.getAll('v');
        if (ids.length === 1) videoId = ids[0];
      } else {
        const match = url.pathname.match(/^\/(?:shorts|embed)\/([a-zA-Z0-9_-]+)\/?$/);
        videoId = match?.[1] ?? null;
      }
    } else if (host === 'youtu.be') {
      const match = url.pathname.match(/^\/([a-zA-Z0-9_-]+)\/?$/);
      videoId = match?.[1] ?? null;
    } else {
      return {
        platform: 'youtube',
        valid: false,
        error: 'URL must be from youtube.com or youtu.be.',
      };
    }

    if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      return {
        platform: 'youtube',
        valid: false,
        error: 'Could not recognize a valid YouTube video ID from that link.',
      };
    }

    return {
      platform: 'youtube',
      valid: true,
      videoId,
      embedUrl: `https://www.youtube.com/embed/${videoId}`,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    };
  } catch {
    return {
      platform: 'youtube',
      valid: false,
      error: 'Please enter a valid YouTube URL (watch?v=, youtu.be/, or shorts/).',
    };
  }
}

export function parseTikTokUrl(input: string): ParsedEmbedInfo {
  const trimmed = input.trim();
  if (!trimmed) {
    return { platform: 'tiktok', valid: false, error: 'Please paste a TikTok video URL.' };
  }
  try {
    const url = new URL(trimmed);
    const host = url.hostname.replace(/^www\./, '');
    if (host !== 'tiktok.com' && host !== 'm.tiktok.com' && host !== 'vm.tiktok.com') {
      return {
        platform: 'tiktok',
        valid: false,
        error: 'URL must be from tiktok.com.',
      };
    }

    const match = url.pathname.match(/\/video\/(\d+)/);
    if (!match?.[1]) {
      return {
        platform: 'tiktok',
        valid: false,
        error:
          'TikTok shortened or profile links cannot be embedded directly. Please use a full TikTok video URL containing /video/ID.',
      };
    }

    return {
      platform: 'tiktok',
      valid: true,
      embedUrl: `https://www.tiktok.com/embed/v2/${match[1]}`,
      canonicalUrl: trimmed,
    };
  } catch {
    return {
      platform: 'tiktok',
      valid: false,
      error: 'Please enter a valid URL starting with https://.',
    };
  }
}

export function generateId(prefix = 'ns'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}
