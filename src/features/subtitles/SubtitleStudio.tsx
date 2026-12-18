import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Captions,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FilePlus2,
  Film,
  Languages,
  Merge,
  Pause,
  Play,
  Plus,
  Redo2,
  Save,
  Send,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Split,
  Trash2,
  Undo2,
  Upload,
  Youtube,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SectionHeader } from '../../components/ui/SectionHeader';
import { YouTubePlayerHandle, YouTubeSyncPlayer } from '../../components/YouTubeSyncPlayer';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useToast } from '../../hooks/useToast';
import {
  batchConvertJapaneseToHiragana,
  convertJapaneseToHiragana,
} from '../../services/japaneseMorphology';
import {
  RawSubtitleCue,
  SubtitleDisplaySettings,
  SubtitleEncodingInfo,
  SubtitleExportFormat,
  SubtitleProject,
  SubtitleSegment,
  UnmatchedSubtitleCue,
} from '../../types';
import { generateId, parseYouTubeUrl } from '../../utils/format';
import {
  assignUnmatchedBurmeseCue,
  createSubtitleSegment,
  DEFAULT_SUBTITLE_DISPLAY_SETTINGS,
  exportSubtitleFormat,
  formatSrtTimestamp,
  formatVttTimestamp,
  getExportFileName,
  insertUnmatchedBurmeseAsSegment,
  mergeAdjacentSubtitleSegments,
  mergeSubtitles,
  parseSubtitleDocument,
  parseSubtitleTimestamp,
  readSubtitleFile,
  reorderSubtitleSegment,
  SAMPLE_BURMESE_SRT,
  SAMPLE_JAPANESE_SRT,
  shiftAllSegmentTimestamps,
  splitSubtitleSegment,
  SUBTITLE_EXPORT_OPTIONS,
} from '../../utils/subtitleStudioEngine';

type StudioStep = 'import' | 'merge' | 'hiragana' | 'edit' | 'export';

interface HistoryState {
  past: SubtitleSegment[][];
  present: SubtitleSegment[];
  future: SubtitleSegment[][];
}

const WORKFLOW_STEPS: { id: StudioStep; num: string; label: string }[] = [
  { id: 'import', num: '01', label: 'Import' },
  { id: 'merge', num: '02', label: 'Merge' },
  { id: 'hiragana', num: '03', label: 'Hiragana' },
  { id: 'edit', num: '04', label: 'Editor' },
  { id: 'export', num: '05', label: 'Export' },
];

const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5] as const;

const ALIGNMENT_LABEL: Record<SubtitleSegment['alignmentStatus'], string> = {
  matched: 'Matched',
  'unmatched-jp': 'Needs Burmese',
  'unmatched-mm': 'Burmese only',
  manual: 'Manual',
};

function createEmptyProject(): SubtitleProject {
  const now = new Date().toISOString();
  return {
    id: generateId('subproj'),
    title: 'Untitled Subtitle Project',
    videoSourceType: 'none',
    youtubeUrl: '',
    youtubeVideoId: undefined,
    localVideoName: undefined,
    segments: [],
    unmatchedBurmese: [],
    displaySettings: { ...DEFAULT_SUBTITLE_DISPLAY_SETTINGS },
    preserveKatakana: true,
    phoneticParticles: false,
    createdAt: now,
    updatedAt: now,
  };
}

export function SubtitleStudio() {
  const { subtitleProjects, saveSubtitleProject, deleteSubtitleProject, sendSubtitleToListening } = useNihongoStore();
  const { pushToast } = useToast();

  const [activeStep, setActiveStep] = useState<StudioStep>('import');
  const [isSendingToListening, setIsSendingToListening] = useState(false);
  const [projectId, setProjectId] = useState<string>(() => generateId('subproj'));
  const [projectTitle, setProjectTitle] = useState<string>('Untitled Subtitle Project');
  const [projectCreatedAt, setProjectCreatedAt] = useState<string>(() => new Date().toISOString());

  // Step 1: Import State
  const [jpRawText, setJpRawText] = useState('');
  const [jpParseText, setJpParseText] = useState('');
  const [jpFileName, setJpFileName] = useState('');
  const [jpEncoding, setJpEncoding] = useState<SubtitleEncodingInfo | null>(null);
  const [mmRawText, setMmRawText] = useState('');
  const [mmParseText, setMmParseText] = useState('');
  const [mmFileName, setMmFileName] = useState('');
  const [mmEncoding, setMmEncoding] = useState<SubtitleEncodingInfo | null>(null);

  // Step 2: Merge Config & Unmatched Cues
  const [toleranceSeconds, setToleranceSeconds] = useState<number>(0.45);
  const [burmeseOffsetSeconds, setBurmeseOffsetSeconds] = useState<number>(0);
  const [unmatchedBurmese, setUnmatchedBurmese] = useState<UnmatchedSubtitleCue[]>([]);
  const [manualAssignTarget, setManualAssignTarget] = useState<Record<string, string>>({});

  // Step 3: Kuromoji Offline Hiragana Settings
  const [preserveKatakana, setPreserveKatakana] = useState<boolean>(true);
  const [phoneticParticles, setPhoneticParticles] = useState<boolean>(false);
  const [isGeneratingHiragana, setIsGeneratingHiragana] = useState<boolean>(false);
  const [hiraganaError, setHiraganaError] = useState<string | null>(null);
  const [expandedTokensId, setExpandedTokensId] = useState<string | null>(null);
  const [quickAnalyzeInput, setQuickAnalyzeInput] = useState<string>('今日は学校へ行きます。');
  const [quickAnalyzeOutput, setQuickAnalyzeOutput] = useState<string>('');
  const [quickAnalyzeTokens, setQuickAnalyzeTokens] = useState<SubtitleSegment['tokens']>([]);

  // Step 4: Timeline Segments + Undo/Redo History
  const [history, setHistory] = useState<HistoryState>({
    past: [],
    present: [],
    future: [],
  });
  const segments = history.present;

  // Step 5: Video Preview & Display Settings
  const [videoSourceType, setVideoSourceType] = useState<'none' | 'youtube' | 'local'>('none');
  const [youtubeUrlInput, setYoutubeUrlInput] = useState<string>('');
  const [youtubeVideoId, setYoutubeVideoId] = useState<string | undefined>(undefined);
  const [localVideoUrl, setLocalVideoUrl] = useState<string | null>(null);
  const [localVideoName, setLocalVideoName] = useState<string | undefined>(undefined);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [currentTime, setCurrentTime] = useState<number>(0);
  const [duration, setDuration] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [autoScrollCue, setAutoScrollCue] = useState<boolean>(true);
  const [displaySettings, setDisplaySettings] = useState<SubtitleDisplaySettings>({
    ...DEFAULT_SUBTITLE_DISPLAY_SETTINGS,
  });

  // Step 6: Export Format
  const [exportFormat, setExportFormat] = useState<SubtitleExportFormat>('trilingual.srt');

  // Refs for players & auto-scroll
  const youtubePlayerRef = useRef<YouTubePlayerHandle | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const activeCueItemRef = useRef<HTMLButtonElement | null>(null);
  const localVideoUrlRef = useRef<string | null>(null);

  useEffect(() => {
    localVideoUrlRef.current = localVideoUrl;
  }, [localVideoUrl]);

  useEffect(() => {
    return () => {
      if (localVideoUrlRef.current) {
        URL.revokeObjectURL(localVideoUrlRef.current);
      }
    };
  }, []);

  // Parsed preview cues from Step 1
  useEffect(() => {
    const timer = window.setTimeout(() => setJpParseText(jpRawText), 250);
    return () => window.clearTimeout(timer);
  }, [jpRawText]);

  useEffect(() => {
    const timer = window.setTimeout(() => setMmParseText(mmRawText), 250);
    return () => window.clearTimeout(timer);
  }, [mmRawText]);

  const parsedJp = useMemo(() => {
    if (!jpParseText.trim()) return { format: 'srt' as const, cues: [] as RawSubtitleCue[], warnings: [] as string[] };
    return parseSubtitleDocument(jpParseText, jpFileName);
  }, [jpFileName, jpParseText]);

  const parsedMm = useMemo(() => {
    if (!mmParseText.trim()) return { format: 'srt' as const, cues: [] as RawSubtitleCue[], warnings: [] as string[] };
    return parseSubtitleDocument(mmParseText, mmFileName);
  }, [mmFileName, mmParseText]);

  const commitSegments = useCallback(
    (updater: SubtitleSegment[] | ((prev: SubtitleSegment[]) => SubtitleSegment[])) => {
      setHistory((prev) => {
        const nextSegments =
          typeof updater === 'function' ? updater(prev.present) : updater;
        if (nextSegments === prev.present) return prev;
        return {
          past: [...prev.past.slice(-39), prev.present],
          present: nextSegments,
          future: [],
        };
      });
    },
    []
  );

  const handleUndo = useCallback(() => {
    setHistory((prev) => {
      if (prev.past.length === 0) return prev;
      const previous = prev.past[prev.past.length - 1];
      return {
        past: prev.past.slice(0, -1),
        present: previous,
        future: [prev.present, ...prev.future.slice(0, 39)],
      };
    });
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((prev) => {
      if (prev.future.length === 0) return prev;
      const [next, ...rest] = prev.future;
      return {
        past: [...prev.past.slice(-39), prev.present],
        present: next,
        future: rest,
      };
    });
  }, []);

  // Keyboard shortcuts for Undo / Redo inside editor
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (activeStep !== 'edit') return;
      const isModifier = e.metaKey || e.ctrlKey;
      if (!isModifier) return;
      const targetTag = (e.target as HTMLElement | null)?.tagName;
      if (targetTag === 'INPUT' || targetTag === 'TEXTAREA') return;

      if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey)) {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeStep, handleRedo, handleUndo]);

  // Apply playbackRate to local video element cleanly
  useEffect(() => {
    if (localVideoRef.current) {
      localVideoRef.current.playbackRate = playbackRate;
    }
    youtubePlayerRef.current?.setPlaybackRate(playbackRate);
  }, [playbackRate]);

  // Active segment synchronized with currentTime
  const activeSegment = useMemo(() => {
    return (
      segments.find((s) => currentTime >= s.startTime && currentTime <= s.endTime) ?? null
    );
  }, [currentTime, segments]);

  useEffect(() => {
    if (false && autoScrollCue) {
      activeCueItemRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [activeSegment?.id, activeStep, autoScrollCue]);

  const handleUploadSubtitleFile = async (
    track: 'japanese' | 'burmese',
    file: File | undefined
  ) => {
    if (!file) return;
    try {
      const { text, encodingInfo } = await readSubtitleFile(file);
      if (track === 'japanese') {
        setJpRawText(text);
        setJpFileName(file.name);
        setJpEncoding(encodingInfo);
      } else {
        setMmRawText(text);
        setMmFileName(file.name);
        setMmEncoding(encodingInfo);
      }
      pushToast({
        type: encodingInfo.warning ? 'warning' : 'success',
        title: `Loaded ${track === 'japanese' ? 'Japanese' : 'Burmese'} subtitle`,
        description: `${file.name} (${encodingInfo.encoding})`,
      });
    } catch (err) {
      pushToast({
        type: 'error',
        title: 'Failed to read subtitle file',
        description: err instanceof Error ? err.message : 'Unable to decode file.',
      });
    }
  };

  const handleUploadBothFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const list = Array.from(files).slice(0, 2);
    for (const file of list) {
      const { text, encodingInfo } = await readSubtitleFile(file);
      const lower = file.name.toLowerCase();
      const hasBurmeseChars = /[\u1000-\u109F]/.test(text);
      const hasJapaneseChars = /[\u3040-\u30ff\u4e00-\u9faf]/.test(text);

      if (hasBurmeseChars && !hasJapaneseChars) {
        setMmRawText(text);
        setMmFileName(file.name);
        setMmEncoding(encodingInfo);
      } else if (hasJapaneseChars && !hasBurmeseChars) {
        setJpRawText(text);
        setJpFileName(file.name);
        setJpEncoding(encodingInfo);
      } else if (lower.includes('mm') || lower.includes('burm') || lower.includes('my')) {
        setMmRawText(text);
        setMmFileName(file.name);
        setMmEncoding(encodingInfo);
      } else if (!jpRawText.trim()) {
        setJpRawText(text);
        setJpFileName(file.name);
        setJpEncoding(encodingInfo);
      } else {
        setMmRawText(text);
        setMmFileName(file.name);
        setMmEncoding(encodingInfo);
      }
    }
    pushToast({
      type: 'success',
      title: `Imported ${list.length} subtitle file${list.length > 1 ? 's' : ''}`,
      description: 'Preview cues below before running Smart Merge.',
    });
  };

  const runSmartMerge = useCallback(
    (advanceToNextStep = false) => {
      const currentJp = jpParseText === jpRawText ? parsedJp : parseSubtitleDocument(jpRawText, jpFileName);
      const currentMm = mmParseText === mmRawText ? parsedMm : parseSubtitleDocument(mmRawText, mmFileName);
      if (currentJp.cues.length === 0 && currentMm.cues.length === 0) {
        pushToast({
          type: 'warning',
          title: 'No subtitles to merge',
          description: 'Import a Japanese or Burmese .SRT / .VTT file first, or load the sample lesson.',
        });
        return;
      }

      const result = mergeSubtitles(currentJp.cues, currentMm.cues, {
        toleranceSeconds,
        burmeseOffsetSeconds,
      });

      commitSegments(result.segments);
      setUnmatchedBurmese(result.unmatchedBurmese);

      pushToast({
        type: result.unmatchedBurmese.length > 0 ? 'info' : 'success',
        title: 'Smart merge completed',
        description: `${result.stats.matchedCount} matched · ${result.stats.unmatchedJapaneseCount} JP unmatched · ${result.stats.unmatchedBurmeseCount} Burmese queued for manual alignment`,
      });

      if (advanceToNextStep) {
        setActiveStep(currentJp.cues.length > 0 ? 'merge' : 'edit');
      }
    },
    [burmeseOffsetSeconds, commitSegments, jpFileName, jpParseText, jpRawText, mmFileName, mmParseText, mmRawText, parsedJp, parsedMm, pushToast, toleranceSeconds]
  );

  const handleLoadSampleLesson = () => {
    setJpRawText(SAMPLE_JAPANESE_SRT);
    setJpFileName('sample_japanese.srt');
    setJpEncoding({ encoding: 'UTF-8', hasBom: false });
    setMmRawText(SAMPLE_BURMESE_SRT);
    setMmFileName('sample_burmese.srt');
    setMmEncoding({ encoding: 'UTF-8', hasBom: false });
    setProjectTitle('Tokyo Morning Sample (3-Layer)');

    const jpCues = parseSubtitleDocument(SAMPLE_JAPANESE_SRT, 'sample_japanese.srt').cues;
    const mmCues = parseSubtitleDocument(SAMPLE_BURMESE_SRT, 'sample_burmese.srt').cues;
    const merged = mergeSubtitles(jpCues, mmCues, { toleranceSeconds: 0.45 });
    commitSegments(merged.segments);
    setUnmatchedBurmese(merged.unmatchedBurmese);
    setActiveStep('merge');

    pushToast({
      type: 'success',
      title: 'Sample 3-layer lesson loaded',
      description: 'Note Cue #2 spans 2 Burmese lines and Cue #6 is queued as unmatched so you can test alignment.',
    });
  };

  const handleGenerateHiraganaAll = async (onlyMissing = false) => {
    const targets = segments.filter(
      (s) => s.japanese.trim() && (!onlyMissing || !s.hiragana.trim())
    );
    if (targets.length === 0) {
      pushToast({
        type: 'info',
        title: 'Nothing to analyze',
        description: onlyMissing
          ? 'All segments with Japanese text already have Hiragana readings.'
          : 'Add or import Japanese subtitle segments first.',
      });
      return;
    }

    setIsGeneratingHiragana(true);
    setHiraganaError(null);
    try {
      const results = await batchConvertJapaneseToHiragana(
        targets.map((t) => t.japanese),
        { preserveKatakana, phoneticParticles }
      );
      const mapById = new Map(targets.map((t, idx) => [t.id, results[idx]]));

      commitSegments((prev) =>
        prev.map((seg) => {
          const analyzed = mapById.get(seg.id);
          if (!analyzed) return seg;
          return {
            ...seg,
            hiragana: analyzed.hiragana,
            tokens: analyzed.tokens,
          };
        })
      );

      pushToast({
        type: 'success',
        title: 'Offline Hiragana readings generated',
        description: `Analyzed ${targets.length} Japanese segments with local IPAdic morphological dictionary.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to load offline dictionary.';
      setHiraganaError(msg);
      pushToast({
        type: 'error',
        title: 'Hiragana conversion failed',
        description: msg,
      });
    } finally {
      setIsGeneratingHiragana(false);
    }
  };

  const handleQuickAnalyzeSentence = async () => {
    const clean = quickAnalyzeInput.trim();
    if (!clean) {
      setQuickAnalyzeOutput('');
      setQuickAnalyzeTokens([]);
      return;
    }
    setIsGeneratingHiragana(true);
    setHiraganaError(null);
    try {
      const res = await convertJapaneseToHiragana(clean, {
        preserveKatakana,
        phoneticParticles,
      });
      setQuickAnalyzeOutput(res.hiragana);
      setQuickAnalyzeTokens(res.tokens);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to load offline dictionary.';
      setHiraganaError(msg);
      pushToast({
        type: 'error',
        title: 'Hiragana conversion failed',
        description: msg,
      });
    } finally {
      setIsGeneratingHiragana(false);
    }
  };

  const handleRegenerateSingleRow = async (segmentId: string) => {
    const target = segments.find((s) => s.id === segmentId);
    if (!target || !target.japanese.trim()) return;
    setHiraganaError(null);
    try {
      const analyzed = await convertJapaneseToHiragana(target.japanese, {
        preserveKatakana,
        phoneticParticles,
      });
      commitSegments((prev) =>
        prev.map((s) =>
          s.id === segmentId
            ? { ...s, hiragana: analyzed.hiragana, tokens: analyzed.tokens }
            : s
        )
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not analyze segment.';
      setHiraganaError(msg);
      pushToast({
        type: 'error',
        title: 'Analysis failed',
        description: msg,
      });
    }
  };

  const handleManualAssignCue = (cueId: string, mode: 'append' | 'replace') => {
    const targetSegmentId = manualAssignTarget[cueId] || segments[0]?.id;
    if (!targetSegmentId) return;
    const next = assignUnmatchedBurmeseCue(
      segments,
      unmatchedBurmese,
      cueId,
      targetSegmentId,
      mode
    );
    commitSegments(next.segments);
    setUnmatchedBurmese(next.unmatchedBurmese);
    pushToast({ type: 'success', title: 'Burmese cue aligned manually' });
  };

  const handleInsertCueAsSegment = (cueId: string) => {
    const next = insertUnmatchedBurmeseAsSegment(segments, unmatchedBurmese, cueId);
    commitSegments(next.segments);
    setUnmatchedBurmese(next.unmatchedBurmese);
    pushToast({ type: 'success', title: 'Inserted unmatched cue into timeline' });
  };

  const handleConnectYouTube = () => {
    const parsed = parseYouTubeUrl(youtubeUrlInput);
    if (!parsed.valid || !parsed.videoId) {
      pushToast({
        type: 'error',
        title: 'Invalid YouTube URL',
        description:
          parsed.error ||
          'Paste a valid youtube.com/watch?v=, youtu.be/, or youtube.com/shorts/ link.',
      });
      return;
    }
    setVideoSourceType('youtube');
    setYoutubeVideoId(parsed.videoId);
    setCurrentTime(0);
    setIsPlaying(false);
    pushToast({ type: 'success', title: 'YouTube player ready for subtitle sync' });
  };

  const handleSelectLocalVideo = (file: File | undefined) => {
    if (!file) return;
    if (localVideoUrlRef.current) {
      URL.revokeObjectURL(localVideoUrlRef.current);
    }
    const url = URL.createObjectURL(file);
    setLocalVideoUrl(url);
    setLocalVideoName(file.name);
    setVideoSourceType('local');
    setCurrentTime(0);
    setIsPlaying(false);
    pushToast({
      type: 'success',
      title: 'Local video loaded for offline sync',
      description: file.name,
    });
  };

  const seekToTime = useCallback(
    (seconds: number, autoplay = true) => {
      const clamped = Math.max(0, seconds);
      setCurrentTime(clamped);
      if (videoSourceType === 'youtube') {
        youtubePlayerRef.current?.seekTo(clamped, autoplay);
      } else if (videoSourceType === 'local' && localVideoRef.current) {
        localVideoRef.current.currentTime = clamped;
        if (autoplay) {
          void localVideoRef.current.play().catch(() => {});
        }
      }
    },
    [videoSourceType]
  );

  const togglePlayPause = () => {
    if (videoSourceType === 'youtube') {
      if (isPlaying) youtubePlayerRef.current?.pause();
      else youtubePlayerRef.current?.play();
    } else if (videoSourceType === 'local' && localVideoRef.current) {
      if (localVideoRef.current.paused) {
        void localVideoRef.current.play().catch(() => {});
      } else {
        localVideoRef.current.pause();
      }
    }
  };

  const jumpRelativeSegment = (dir: -1 | 1) => {
    if (segments.length === 0) return;
    const currentIdx = activeSegment
      ? segments.findIndex((s) => s.id === activeSegment.id)
      : -1;
    const nextIdx =
      currentIdx === -1
        ? dir > 0
          ? 0
          : segments.length - 1
        : Math.max(0, Math.min(segments.length - 1, currentIdx + dir));
    seekToTime(segments[nextIdx].startTime, isPlaying);
  };

  const handleSaveCurrentProject = async () => {
    const now = new Date().toISOString();
    const project: SubtitleProject = {
      id: projectId,
      title: projectTitle.trim() || 'Untitled Subtitle Project',
      videoSourceType: videoSourceType === 'local' ? 'local' : videoSourceType,
      youtubeUrl: youtubeUrlInput.trim() || undefined,
      youtubeVideoId,
      localVideoName,
      segments,
      unmatchedBurmese,
      displaySettings,
      preserveKatakana,
      phoneticParticles,
      createdAt: projectCreatedAt,
      updatedAt: now,
    };
    await saveSubtitleProject(project);
    pushToast({
      type: 'success',
      title: 'Subtitle project saved',
      description: `${project.title} (${segments.length} segments)`,
    });
  };

  const handleLoadProject = (proj: SubtitleProject) => {
    setProjectId(proj.id);
    setProjectTitle(proj.title);
    setProjectCreatedAt(proj.createdAt);
    setHistory({ past: [], present: proj.segments, future: [] });
    setUnmatchedBurmese(proj.unmatchedBurmese ?? []);
    setDisplaySettings(proj.displaySettings ?? { ...DEFAULT_SUBTITLE_DISPLAY_SETTINGS });
    setPreserveKatakana(proj.preserveKatakana ?? true);
    setPhoneticParticles(proj.phoneticParticles ?? false);
    setYoutubeUrlInput(proj.youtubeUrl ?? '');
    setYoutubeVideoId(proj.youtubeVideoId);
    setLocalVideoName(proj.localVideoName);
    setVideoSourceType(proj.youtubeVideoId ? 'youtube' : 'none');
    setActiveStep('edit');
    pushToast({ type: 'info', title: `Loaded "${proj.title}"` });
  };

  const handleNewProject = () => {
    const fresh = createEmptyProject();
    setProjectId(fresh.id);
    setProjectTitle(fresh.title);
    setProjectCreatedAt(fresh.createdAt);
    setJpRawText('');
    setJpFileName('');
    setJpEncoding(null);
    setMmRawText('');
    setMmFileName('');
    setMmEncoding(null);
    setHistory({ past: [], present: [], future: [] });
    setUnmatchedBurmese([]);
    setYoutubeUrlInput('');
    setYoutubeVideoId(undefined);
    if (localVideoUrlRef.current) {
      URL.revokeObjectURL(localVideoUrlRef.current);
      setLocalVideoUrl(null);
    }
    setLocalVideoName(undefined);
    setVideoSourceType('none');
    setCurrentTime(0);
    setActiveStep('import');
  };

  const exportPreviewText = useMemo(
    () => exportSubtitleFormat(segments, exportFormat),
    [exportFormat, segments]
  );

  const handleDownloadExport = () => {
    if (!exportPreviewText.trim()) {
      pushToast({
        type: 'warning',
        title: 'Nothing to export',
        description: 'Ensure the selected subtitle layer contains text before downloading.',
      });
      return;
    }
    const fileName = getExportFileName(exportFormat);
    const mime = exportFormat.endsWith('.vtt')
      ? 'text/vtt;charset=utf-8'
      : 'text/plain;charset=utf-8';
    const blob = new Blob([exportPreviewText], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    pushToast({
      type: 'success',
      title: `Downloaded ${fileName}`,
      description: 'UTF-8 subtitle file saved.',
    });
  };

  const handleCopyExport = async () => {
    if (!exportPreviewText.trim()) return;
    try {
      await navigator.clipboard.writeText(exportPreviewText);
      pushToast({ type: 'success', title: 'Subtitle text copied to clipboard' });
    } catch {
      pushToast({ type: 'error', title: 'Clipboard access unavailable' });
    }
  };

  const handleSendToListening = async () => {
    if (isSendingToListening || !exportPreviewText.trim() || !(exportFormat.endsWith('.srt') || exportFormat.endsWith('.vtt'))) return;
    setIsSendingToListening(true);
    try {
      const fileName = getExportFileName(exportFormat);
      let hash = 2166136261;
      for (let offset = 0; offset < exportPreviewText.length; offset += 65536) {
        const end = Math.min(offset + 65536, exportPreviewText.length);
        for (let index = offset; index < end; index += 1) {
          hash = Math.imul(hash ^ exportPreviewText.charCodeAt(index), 16777619);
        }
        if (end < exportPreviewText.length) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      const hasJapanese = segments.some((segment) => /[\u3040-\u30ff\u3400-\u9fff]/.test(segment.japanese));
      const hasEnglish = segments.some((segment) => /[A-Za-z]/.test(segment.japanese));
      sendSubtitleToListening({ id: `${projectId}:${exportFormat}:${(hash >>> 0).toString(36)}`, content: exportPreviewText, fileName, language: hasJapanese && hasEnglish ? 'auto' : hasJapanese ? 'ja' : 'en' });
      pushToast({ type: 'success', title: 'Sent to Listening Studio', description: `${fileName} is ready to review and save.` });
    } finally {
      setIsSendingToListening(false);
    }
  };

  const overlayPositionClass =
    displaySettings.position === 'top'
      ? 'top-4 items-start'
      : displaySettings.position === 'middle'
        ? 'inset-y-0 items-center'
        : 'bottom-4 items-end';

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Subtitle Studio"
        subtitle="Offline 3-Layer Subtitle Sync · Japanese Kanji, Word-Level Hiragana & Burmese Unicode"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleLoadSampleLesson}
              className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 text-xs font-medium text-[#172033] dark:text-slate-200 hover:border-[#2563EB]/50 transition-colors whitespace-nowrap shrink-0"
            >
              <Captions className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
              <span>Load Sample</span>
            </button>
            <button
              type="button"
              onClick={handleNewProject}
              className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 text-xs font-medium text-[#172033] dark:text-slate-200 hover:border-[#2563EB]/50 transition-colors whitespace-nowrap shrink-0"
            >
              <FilePlus2 className="w-4 h-4" />
              <span>New</span>
            </button>
            <button
              type="button"
              onClick={handleSaveCurrentProject}
              className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold shadow-sm transition-colors whitespace-nowrap shrink-0"
            >
              <Save className="w-4 h-4" />
              <span>Save Project</span>
            </button>
          </div>
        }
      />

      {/* Project Title & Saved Projects Strip */}
      <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex-1 min-w-0 flex flex-col sm:flex-row sm:items-center gap-3">
          <label className="sr-only" htmlFor="subtitle-project-title">
            Project title
          </label>
          <input
            id="subtitle-project-title"
            type="text"
            value={projectTitle}
            onChange={(e) => setProjectTitle(e.target.value)}
            placeholder="Project title..."
            className="flex-1 min-h-[44px] px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sm font-semibold text-[#172033] dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
          />
          <p className="text-xs text-[#64748B] dark:text-slate-400 tabular-nums whitespace-nowrap">
            {segments.length} segments · {unmatchedBurmese.length} unmatched · Offline IPAdic
          </p>
        </div>

        {subtitleProjects.length > 0 && (
          <div className="flex items-center gap-2 shrink-0">
            <select
              aria-label="Load saved subtitle project"
              value={subtitleProjects.some((p) => p.id === projectId) ? projectId : ''}
              onChange={(e) => {
                const found = subtitleProjects.find((p) => p.id === e.target.value);
                if (found) handleLoadProject(found);
              }}
              className="min-h-[44px] max-w-[240px] px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs font-medium text-[#172033] dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
            >
              <option value="" disabled>
                Open saved project ({subtitleProjects.length})
              </option>
              {subtitleProjects.map((proj) => (
                <option key={proj.id} value={proj.id}>
                  {proj.title} ({proj.segments.length})
                </option>
              ))}
            </select>

            {subtitleProjects.some((p) => p.id === projectId) && (
              <button
                type="button"
                aria-label="Delete current saved project"
                onClick={() => void deleteSubtitleProject(projectId)}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 text-slate-500 hover:text-red-600 dark:text-slate-400 dark:hover:text-red-400 transition-colors"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* 6-Step Workflow Stepper */}
      <nav
        aria-label="Subtitle Studio workflow steps"
        className="flex items-center gap-1.5 p-1.5 rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 overflow-x-auto"
      >
        {WORKFLOW_STEPS.map((step) => {
          const isActive = activeStep === step.id;
          return (
            <button
              key={step.id}
              type="button"
              onClick={() => setActiveStep(step.id)}
              className={`min-h-[44px] flex-1 min-w-[104px] px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap shrink-0 ${
                isActive
                  ? 'bg-[#2563EB] text-white shadow-sm shadow-blue-600/20'
                  : 'text-[#64748B] dark:text-slate-400 hover:bg-[#F5F8FF] dark:hover:bg-slate-800/70 hover:text-[#172033] dark:hover:text-slate-100'
              }`}
            >
              <span className="font-mono-tabular opacity-75">{step.num}.</span>
              <span>{step.label}</span>
            </button>
          );
        })}
      </nav>

      {/* STEP 1: IMPORT SUBTITLES */}
      {activeStep === 'import' && (
        <section className="space-y-6">
          <div className="sticky top-2 z-10 flex justify-end">
            <button
              type="button"
              onClick={() => runSmartMerge(true)}
              className="min-h-[44px] w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-sm font-semibold shadow-sm"
            >
              <Check className="w-4 h-4" />
              <span>Confirm</span>
            </button>
          </div>
          {/* Combined Quick Upload Bar */}
          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                Import .SRT or .VTT Subtitle Files
              </h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400">
                Upload Japanese only, Burmese only, or select both files together. UTF-8 BOM &amp; Burmese Unicode are preserved automatically.
              </p>
            </div>

            <label className="min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold cursor-pointer transition-colors whitespace-nowrap shrink-0">
              <Upload className="w-4 h-4" />
              <span>Import Both Files</span>
              <input
                type="file"
                multiple
                accept=".srt,.vtt,text/vtt,application/x-subrip"
                onChange={(e) => {
                  void handleUploadBothFiles(e.target.files);
                  e.target.value = '';
                }}
                className="sr-only"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Japanese Track */}
            <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-[#172033] dark:text-slate-100">
                    Layer 1 · Japanese Subtitles
                  </h3>
                  <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                    {jpFileName || 'No file selected'} · {parsedJp.cues.length} cues
                    {jpEncoding ? ` · ${jpEncoding.encoding}` : ''}
                  </p>
                </div>
                <label className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 cursor-pointer hover:border-[#2563EB]/50 whitespace-nowrap shrink-0">
                  <Upload className="w-3.5 h-3.5" />
                  <span>Upload JP</span>
                  <input
                    type="file"
                    accept=".srt,.vtt,text/vtt,application/x-subrip"
                    onChange={(e) => {
                      void handleUploadSubtitleFile('japanese', e.target.files?.[0]);
                      e.target.value = '';
                    }}
                    className="sr-only"
                  />
                </label>
              </div>

              <textarea
                value={jpRawText}
                onChange={(e) => setJpRawText(e.target.value)}
                rows={7}
                placeholder={'1\n00:00:01,000 --> 00:00:04,000\n今日は学校へ行きます。'}
                className="w-full rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 text-xs font-mono-tabular font-jp text-[#172033] dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
              />

              {/* Cue Preview */}
              <div className="space-y-2">
                <p className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Parsed Preview ({parsedJp.format.toUpperCase()} · {parsedJp.cues.length} cues)
                </p>
                <div className="max-h-52 overflow-y-auto rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 divide-y divide-slate-200/60 dark:divide-slate-800">
                  {parsedJp.cues.length === 0 ? (
                    <p className="p-4 text-xs text-[#64748B] dark:text-slate-400">
                      Upload or paste a Japanese .SRT / .VTT file to preview cues here.
                    </p>
                  ) : (
                    parsedJp.cues.slice(0, 40).map((cue) => (
                      <div key={cue.id} className="px-3.5 py-2.5 space-y-1">
                        <p className="text-[11px] font-mono-tabular text-[#64748B] dark:text-slate-400">
                          {formatVttTimestamp(cue.startTime)} → {formatVttTimestamp(cue.endTime)}
                        </p>
                        <p className="text-sm font-jp text-[#172033] dark:text-slate-100">
                          {cue.text}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* Burmese Track */}
            <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-[#172033] dark:text-slate-100">
                    Layer 3 · Burmese Subtitles (Optional)
                  </h3>
                  <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                    {mmFileName || 'No file selected'} · {parsedMm.cues.length} cues
                    {mmEncoding ? ` · ${mmEncoding.encoding}` : ''}
                  </p>
                </div>
                <label className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 cursor-pointer hover:border-[#2563EB]/50 whitespace-nowrap shrink-0">
                  <Upload className="w-3.5 h-3.5" />
                  <span>Upload Burmese</span>
                  <input
                    type="file"
                    accept=".srt,.vtt,text/vtt,application/x-subrip"
                    onChange={(e) => {
                      void handleUploadSubtitleFile('burmese', e.target.files?.[0]);
                      e.target.value = '';
                    }}
                    className="sr-only"
                  />
                </label>
              </div>

              <textarea
                value={mmRawText}
                onChange={(e) => setMmRawText(e.target.value)}
                rows={7}
                placeholder={'1\n00:00:01,000 --> 00:00:04,000\nဒီနေ့ ကျောင်းကို သွားမယ်။'}
                className="w-full rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3.5 text-xs font-mono-tabular font-mm text-[#172033] dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
              />

              {/* Cue Preview */}
              <div className="space-y-2">
                <p className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Parsed Preview ({parsedMm.format.toUpperCase()} · {parsedMm.cues.length} cues)
                </p>
                <div className="max-h-52 overflow-y-auto rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 divide-y divide-slate-200/60 dark:divide-slate-800">
                  {parsedMm.cues.length === 0 ? (
                    <p className="p-4 text-xs text-[#64748B] dark:text-slate-400">
                      Upload a Burmese translated .SRT / .VTT file, or continue with Japanese only.
                    </p>
                  ) : (
                    parsedMm.cues.slice(0, 40).map((cue) => (
                      <div key={cue.id} className="px-3.5 py-2.5 space-y-1">
                        <p className="text-[11px] font-mono-tabular text-[#64748B] dark:text-slate-400">
                          {formatVttTimestamp(cue.startTime)} → {formatVttTimestamp(cue.endTime)}
                        </p>
                        <p className="text-sm font-mm text-[#172033] dark:text-slate-100 leading-relaxed">
                          {cue.text}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>

        </section>
      )}

      {/* STEP 2: SMART SUBTITLE MERGER */}
      {activeStep === 'merge' && (
        <section className="space-y-6">
          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                  Smart Subtitle Merger &amp; Manual Alignment
                </h2>
                <p className="text-xs text-[#64748B] dark:text-slate-400">
                  Combines Japanese and Burmese cues using timestamp overlap, handles multi-cue spans, and surfaces unmatched lines for manual alignment.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => runSmartMerge(false)}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 transition-colors whitespace-nowrap"
                >
                  <Merge className="w-4 h-4" />
                  <span>Re-run Auto Merge</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveStep('hiragana')}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold transition-colors whitespace-nowrap"
                >
                  <Languages className="w-4 h-4" />
                  <span>Next: Generate Hiragana</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
              <label className="space-y-1.5">
                <span className="flex items-center justify-between text-xs font-medium text-[#64748B] dark:text-slate-400">
                  <span>Timestamp Match Tolerance</span>
                  <span className="font-mono-tabular text-[#172033] dark:text-slate-200">
                    {toleranceSeconds.toFixed(2)}s
                  </span>
                </span>
                <input
                  type="range"
                  min={0}
                  max={2}
                  step={0.05}
                  value={toleranceSeconds}
                  onChange={(e) => setToleranceSeconds(Number(e.target.value))}
                  className="w-full accent-[#2563EB]"
                />
              </label>

              <label className="space-y-1.5">
                <span className="flex items-center justify-between text-xs font-medium text-[#64748B] dark:text-slate-400">
                  <span>Burmese Track Shift</span>
                  <span className="font-mono-tabular text-[#172033] dark:text-slate-200">
                    {burmeseOffsetSeconds >= 0 ? '+' : ''}
                    {burmeseOffsetSeconds.toFixed(1)}s
                  </span>
                </span>
                <input
                  type="range"
                  min={-5}
                  max={5}
                  step={0.1}
                  value={burmeseOffsetSeconds}
                  onChange={(e) => setBurmeseOffsetSeconds(Number(e.target.value))}
                  className="w-full accent-[#2563EB]"
                />
              </label>
            </div>
          </div>

          {/* Unmatched Burmese Queue (Never Silently Discarded) */}
          {unmatchedBurmese.length > 0 && (
            <div className="rounded-2xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/60 p-5 space-y-4">
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-sm font-semibold text-[#172033] dark:text-slate-100">
                    {unmatchedBurmese.length} Unmatched Burmese Cue
                    {unmatchedBurmese.length > 1 ? 's' : ''} Preserved
                  </h3>
                  <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                    These Burmese subtitle lines had no overlapping Japanese timestamp. Attach them to an existing segment or insert them into the timeline.
                  </p>
                </div>
              </div>

              <div className="space-y-3">
                {unmatchedBurmese.map((cue) => (
                  <div
                    key={cue.id}
                    className="rounded-xl bg-white dark:bg-[#0F172A] border border-amber-200/80 dark:border-slate-800 p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                  >
                    <div className="space-y-1 min-w-0">
                      <p className="text-xs font-mono-tabular text-[#64748B] dark:text-slate-400">
                        {formatVttTimestamp(cue.startTime)} → {formatVttTimestamp(cue.endTime)}
                      </p>
                      <p className="text-sm font-mm text-[#172033] dark:text-slate-100 leading-relaxed">
                        {cue.text}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {segments.length > 0 && (
                        <>
                          <select
                            aria-label="Target segment for unmatched Burmese cue"
                            value={manualAssignTarget[cue.id] || segments[0]?.id || ''}
                            onChange={(e) =>
                              setManualAssignTarget((prev) => ({
                                ...prev,
                                [cue.id]: e.target.value,
                              }))
                            }
                            className="min-h-[44px] max-w-[220px] px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-[#172033] dark:text-slate-200"
                          >
                            {segments.map((seg, i) => (
                              <option key={seg.id} value={seg.id}>
                                #{i + 1} · {formatVttTimestamp(seg.startTime)} ·{' '}
                                {(seg.japanese || '(No JP)').slice(0, 18)}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={() => handleManualAssignCue(cue.id, 'append')}
                            className="min-h-[44px] px-3.5 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap"
                          >
                            Attach
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => handleInsertCueAsSegment(cue.id)}
                        className="min-h-[44px] px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 whitespace-nowrap"
                      >
                        Insert New Row
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Merged Rows Overview */}
          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 divide-y divide-slate-100 dark:divide-slate-800/80 overflow-hidden">
            {segments.length === 0 ? (
              <div className="p-8 text-center space-y-3">
                <p className="text-sm text-[#64748B] dark:text-slate-400">
                  No merged subtitle segments yet. Import files in Step 01 or click Load Sample.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveStep('import')}
                  className="min-h-[44px] px-4 py-2 rounded-xl bg-[#2563EB] text-white text-xs font-semibold"
                >
                  Go to Import
                </button>
              </div>
            ) : (
              segments.map((seg, idx) => (
                <div key={seg.id} className="p-4 sm:p-5 grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                  <div className="lg:col-span-3 space-y-1">
                    <p className="text-xs font-mono-tabular text-[#64748B] dark:text-slate-400">
                      #{idx + 1} · {formatVttTimestamp(seg.startTime)} → {formatVttTimestamp(seg.endTime)}
                    </p>
                    <p
                      className={`text-xs font-medium ${
                        seg.alignmentStatus === 'matched' || seg.alignmentStatus === 'manual'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {ALIGNMENT_LABEL[seg.alignmentStatus]}
                    </p>
                  </div>
                  <div className="lg:col-span-4 space-y-1">
                    <p className="text-xs text-[#64748B] dark:text-slate-400">Japanese (Preserved)</p>
                    <p className="text-sm font-jp text-[#172033] dark:text-slate-100">
                      {seg.japanese || '—'}
                    </p>
                  </div>
                  <div className="lg:col-span-5 space-y-1">
                    <label className="block text-xs text-[#64748B] dark:text-slate-400">
                      Burmese Translation (Editable)
                    </label>
                    <input
                      type="text"
                      value={seg.burmese}
                      onChange={(e) => {
                        const val = e.target.value;
                        commitSegments((prev) =>
                          prev.map((row) =>
                            row.id === seg.id
                              ? { ...row, burmese: val, alignmentStatus: 'manual' }
                              : row
                          )
                        );
                      }}
                      placeholder="Enter or adjust Burmese translation..."
                      className="w-full min-h-[40px] px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sm font-mm text-[#172033] dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                    />
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {/* STEP 3: OFFLINE KUROMOJI HIRAGANA GENERATION */}
      {activeStep === 'hiragana' && (
        <section className="space-y-6">
          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                  Word-Level Japanese Hiragana Conversion
                </h2>
                <p className="text-xs text-[#64748B] dark:text-slate-400">
                  Runs 100% offline using Kuromoji morphological analysis and the local IPAdic dictionary (no external AI APIs).
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={isGeneratingHiragana || segments.length === 0}
                  onClick={() => void handleGenerateHiraganaAll(false)}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 text-white text-xs font-semibold transition-colors whitespace-nowrap"
                >
                  <Languages className="w-4 h-4" />
                  <span>
                    {isGeneratingHiragana ? 'Analyzing Dictionary...' : 'Generate Hiragana Readings'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveStep('edit')}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 transition-colors whitespace-nowrap"
                >
                  <span>Next: Edit &amp; Review</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-6 pt-3 border-t border-slate-100 dark:border-slate-800">
              <label className="inline-flex items-center gap-2.5 text-xs font-medium text-[#172033] dark:text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={preserveKatakana}
                  onChange={(e) => setPreserveKatakana(e.target.checked)}
                  className="w-4 h-4 rounded accent-[#2563EB]"
                />
                <span>Preserve Katakana words (e.g. コーヒー stays コーヒー)</span>
              </label>

              <label className="inline-flex items-center gap-2.5 text-xs font-medium text-[#172033] dark:text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={phoneticParticles}
                  onChange={(e) => setPhoneticParticles(e.target.checked)}
                  className="w-4 h-4 rounded accent-[#2563EB]"
                />
                <span>Phonetic particle readings (は → わ / へ → え)</span>
              </label>
            </div>

            {hiraganaError && (
              <div className="rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 p-3.5 flex items-start gap-2.5 text-xs text-red-700 dark:text-red-300">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{hiraganaError}</span>
              </div>
            )}

            {/* Quick Local Sentence Analyzer */}
            <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-3">
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={quickAnalyzeInput}
                  onChange={(e) => setQuickAnalyzeInput(e.target.value)}
                  placeholder="Test any Japanese sentence (e.g. 今日は学校へ行きます。)"
                  className="flex-1 min-h-[42px] px-3.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sm font-jp text-[#172033] dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                />
                <button
                  type="button"
                  disabled={isGeneratingHiragana || !quickAnalyzeInput.trim()}
                  onClick={() => void handleQuickAnalyzeSentence()}
                  className="min-h-[42px] px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-[#172033] dark:text-slate-100 whitespace-nowrap"
                >
                  Analyze Sentence
                </button>
              </div>
              {quickAnalyzeOutput && (
                <div className="rounded-xl bg-[#F5F8FF] dark:bg-slate-900/70 border border-slate-200/70 dark:border-slate-800 p-3.5 space-y-2">
                  <p className="text-sm font-jp font-medium text-[#2563EB] dark:text-[#7DD3FC]">
                    {quickAnalyzeOutput}
                  </p>
                  {quickAnalyzeTokens && quickAnalyzeTokens.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 text-xs">
                      {quickAnalyzeTokens.map((tok, tIdx) => (
                        <span
                          key={`quick-tok-${tIdx}`}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800 font-jp"
                        >
                          <span className="font-semibold text-[#172033] dark:text-slate-100">
                            {tok.surface}
                          </span>
                          <span className="text-[#64748B] dark:text-slate-400">→</span>
                          <span className="text-[#2563EB] dark:text-[#7DD3FC]">{tok.hiragana}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 divide-y divide-slate-100 dark:divide-slate-800/80 overflow-hidden">
            {segments.length === 0 ? (
              <div className="p-8 text-center text-sm text-[#64748B] dark:text-slate-400">
                No segments loaded yet. Import subtitles or load the sample lesson first.
              </div>
            ) : (
              segments.map((seg, idx) => (
                <div key={seg.id} className="p-4 sm:p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-mono-tabular text-[#64748B] dark:text-slate-400">
                      #{idx + 1} · {formatVttTimestamp(seg.startTime)} → {formatVttTimestamp(seg.endTime)}
                    </span>
                    <div className="flex items-center gap-2">
                      {seg.tokens && seg.tokens.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedTokensId((prev) => (prev === seg.id ? null : seg.id))
                          }
                          className="min-h-[36px] px-3 rounded-lg text-xs font-medium text-[#2563EB] dark:text-[#38BDF8] hover:bg-[#F5F8FF] dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                        >
                          {expandedTokensId === seg.id
                            ? 'Hide Word Analysis'
                            : `Word Analysis (${seg.tokens.length})`}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleRegenerateSingleRow(seg.id)}
                        className="min-h-[36px] px-3 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-medium text-[#172033] dark:text-slate-200 transition-colors whitespace-nowrap"
                      >
                        Analyze Row
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    <div>
                      <p className="text-xs text-[#64748B] dark:text-slate-400 mb-1">
                        Layer 1 · Original Japanese
                      </p>
                      <p className="text-base font-jp font-medium text-[#172033] dark:text-slate-100">
                        {seg.japanese || '—'}
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs text-[#64748B] dark:text-slate-400 mb-1">
                        Layer 2 · Hiragana Reading (Editable)
                      </label>
                      <input
                        type="text"
                        value={seg.hiragana}
                        onChange={(e) => {
                          const val = e.target.value;
                          commitSegments((prev) =>
                            prev.map((row) =>
                              row.id === seg.id ? { ...row, hiragana: val } : row
                            )
                          );
                        }}
                        placeholder="Click Generate Hiragana Readings or edit manually..."
                        className="w-full min-h-[40px] px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-sm font-jp text-[#2563EB] dark:text-[#7DD3FC] focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                      />
                    </div>
                  </div>

                  {expandedTokensId === seg.id && seg.tokens && (
                    <div className="pt-2 border-t border-slate-100 dark:border-slate-800 flex flex-wrap gap-2 text-xs">
                      {seg.tokens.map((tok, tIdx) => (
                        <span
                          key={`${seg.id}-tok-${tIdx}`}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 font-jp"
                        >
                          <span className="font-semibold text-[#172033] dark:text-slate-100">
                            {tok.surface}
                          </span>
                          <span className="text-[#64748B] dark:text-slate-400">→</span>
                          <span className="text-[#2563EB] dark:text-[#7DD3FC]">{tok.hiragana}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {/* STEP 4: THREE-LAYER SUBTITLE EDITOR */}
      {activeStep === 'edit' && (
        <section className="space-y-4">
          {/* Editor Toolbar */}
          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleUndo}
                disabled={history.past.length === 0}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-40 text-xs font-semibold text-[#172033] dark:text-slate-100 whitespace-nowrap"
              >
                <Undo2 className="w-4 h-4" />
                <span>Undo</span>
              </button>
              <button
                type="button"
                onClick={handleRedo}
                disabled={history.future.length === 0}
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-40 text-xs font-semibold text-[#172033] dark:text-slate-100 whitespace-nowrap"
              >
                <Redo2 className="w-4 h-4" />
                <span>Redo</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  commitSegments((prev) => [
                    ...prev,
                    createSubtitleSegment(prev[prev.length - 1]),
                  ])
                }
                className="min-h-[44px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap"
              >
                <Plus className="w-4 h-4" />
                <span>Add Segment</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-[#64748B] dark:text-slate-400">Shift All:</span>
              {[-0.5, -0.1, 0.1, 0.5].map((delta) => (
                <button
                  key={delta}
                  type="button"
                  disabled={segments.length === 0}
                  onClick={() =>
                    commitSegments((prev) => shiftAllSegmentTimestamps(prev, delta))
                  }
                  className="min-h-[40px] px-2.5 py-1.5 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-mono-tabular font-medium text-[#172033] dark:text-slate-200 hover:border-[#2563EB]/50 disabled:opacity-40 whitespace-nowrap"
                >
                  {delta > 0 ? `+${delta}s` : `${delta}s`}
                </button>
              ))}
              <button
                type="button"
                disabled={isGeneratingHiragana || segments.length === 0}
                onClick={() => void handleGenerateHiraganaAll(true)}
                className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 disabled:opacity-40 whitespace-nowrap"
              >
                <Languages className="w-3.5 h-3.5" />
                <span>Fill Missing Hiragana</span>
              </button>
            </div>
          </div>

          {/* Segment Cards */}
          {segments.length === 0 ? (
            <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-8 text-center space-y-3">
              <p className="text-sm text-[#64748B] dark:text-slate-400">
                No subtitle segments yet. Add a segment manually or import an .SRT / .VTT file.
              </p>
              <button
                type="button"
                onClick={() => commitSegments([createSubtitleSegment()])}
                className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] text-white text-xs font-semibold"
              >
                <Plus className="w-4 h-4" />
                <span>Create First Segment</span>
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {segments.map((seg, idx) => (
                <div
                  key={seg.id}
                  className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 sm:p-5 space-y-4"
                >
                  {/* Segment Header: Index, Timestamps & Timeline Actions */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="text-xs font-mono-tabular font-semibold text-[#64748B] dark:text-slate-400">
                        #{idx + 1}
                      </span>

                      <label className="inline-flex items-center gap-1.5 text-xs text-[#64748B] dark:text-slate-400">
                        <span>Start</span>
                        <input
                          type="text"
                          defaultValue={formatVttTimestamp(seg.startTime)}
                          key={`${seg.id}-start-${seg.startTime}`}
                          onBlur={(e) => {
                            const parsed = parseSubtitleTimestamp(e.target.value);
                            if (parsed === null || parsed === seg.startTime) return;
                            commitSegments((prev) =>
                              prev.map((row) =>
                                row.id === seg.id
                                  ? {
                                      ...row,
                                      startTime: parsed,
                                      endTime: Math.max(parsed + 0.1, row.endTime),
                                    }
                                  : row
                              )
                            );
                          }}
                          className="w-28 min-h-[38px] px-2.5 rounded-lg bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-mono-tabular text-xs text-[#172033] dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                        />
                      </label>

                      <label className="inline-flex items-center gap-1.5 text-xs text-[#64748B] dark:text-slate-400">
                        <span>End</span>
                        <input
                          type="text"
                          defaultValue={formatVttTimestamp(seg.endTime)}
                          key={`${seg.id}-end-${seg.endTime}`}
                          onBlur={(e) => {
                            const parsed = parseSubtitleTimestamp(e.target.value);
                            if (parsed === null || parsed === seg.endTime) return;
                            commitSegments((prev) =>
                              prev.map((row) =>
                                row.id === seg.id
                                  ? {
                                      ...row,
                                      endTime: Math.max(row.startTime + 0.1, parsed),
                                    }
                                  : row
                              )
                            );
                          }}
                          className="w-28 min-h-[38px] px-2.5 rounded-lg bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 font-mono-tabular text-xs text-[#172033] dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                        />
                      </label>

                      <button
                        type="button"
                        onClick={() => {
                          seekToTime(seg.startTime, true);
                          setActiveStep('export');
                        }}
                        className="min-h-[38px] inline-flex items-center gap-1.5 px-3 rounded-lg bg-[#2563EB]/10 dark:bg-[#38BDF8]/15 text-[#2563EB] dark:text-[#38BDF8] text-xs font-semibold hover:bg-[#2563EB]/20 whitespace-nowrap"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        <span>Seek</span>
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        title="Move up"
                        disabled={idx === 0}
                        onClick={() =>
                          commitSegments((prev) => reorderSubtitleSegment(prev, seg.id, 'up'))
                        }
                        className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 text-[#64748B] dark:text-slate-300 hover:bg-[#F5F8FF] dark:hover:bg-slate-800 disabled:opacity-35"
                      >
                        <ArrowUp className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        title="Move down"
                        disabled={idx === segments.length - 1}
                        onClick={() =>
                          commitSegments((prev) => reorderSubtitleSegment(prev, seg.id, 'down'))
                        }
                        className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 text-[#64748B] dark:text-slate-300 hover:bg-[#F5F8FF] dark:hover:bg-slate-800 disabled:opacity-35"
                      >
                        <ArrowDown className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        title="Split segment"
                        onClick={() =>
                          commitSegments((prev) => splitSubtitleSegment(prev, seg.id))
                        }
                        className="min-h-[38px] inline-flex items-center gap-1 px-2.5 rounded-lg border border-slate-200 dark:border-slate-800 text-xs font-medium text-[#172033] dark:text-slate-200 hover:bg-[#F5F8FF] dark:hover:bg-slate-800 whitespace-nowrap"
                      >
                        <Split className="w-3.5 h-3.5" />
                        <span>Split</span>
                      </button>
                      <button
                        type="button"
                        title="Merge with next segment"
                        disabled={idx === segments.length - 1}
                        onClick={() =>
                          commitSegments((prev) => mergeAdjacentSubtitleSegments(prev, seg.id))
                        }
                        className="min-h-[38px] inline-flex items-center gap-1 px-2.5 rounded-lg border border-slate-200 dark:border-slate-800 text-xs font-medium text-[#172033] dark:text-slate-200 hover:bg-[#F5F8FF] dark:hover:bg-slate-800 disabled:opacity-35 whitespace-nowrap"
                      >
                        <Merge className="w-3.5 h-3.5" />
                        <span>Merge Next</span>
                      </button>
                      <button
                        type="button"
                        title="Delete segment"
                        onClick={() =>
                          commitSegments((prev) =>
                            prev
                              .filter((row) => row.id !== seg.id)
                              .map((row, i) => ({ ...row, index: i }))
                          )
                        }
                        className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 text-slate-400 hover:text-red-600 dark:hover:text-red-400"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {/* Three-Layer Editable Text Fields */}
                  <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                          Layer 1 · Japanese
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleRegenerateSingleRow(seg.id)}
                          className="text-[11px] font-medium text-[#2563EB] dark:text-[#38BDF8] hover:underline"
                        >
                          Sync Hiragana
                        </button>
                      </div>
                      <textarea
                        rows={2}
                        value={seg.japanese}
                        onChange={(e) => {
                          const val = e.target.value;
                          commitSegments((prev) =>
                            prev.map((row) =>
                              row.id === seg.id ? { ...row, japanese: val } : row
                            )
                          );
                        }}
                        placeholder="今日は学校へ行きます。"
                        className="w-full rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-2.5 text-sm font-jp text-[#172033] dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                      />
                    </div>

                    <div className="space-y-1">
                      <span className="block text-xs font-medium text-[#64748B] dark:text-slate-400">
                        Layer 2 · Hiragana Reading
                      </span>
                      <textarea
                        rows={2}
                        value={seg.hiragana}
                        onChange={(e) => {
                          const val = e.target.value;
                          commitSegments((prev) =>
                            prev.map((row) =>
                              row.id === seg.id ? { ...row, hiragana: val } : row
                            )
                          );
                        }}
                        placeholder="きょうはがっこうへいきます。"
                        className="w-full rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-2.5 text-sm font-jp text-[#2563EB] dark:text-[#7DD3FC] focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                      />
                    </div>

                    <div className="space-y-1">
                      <span className="block text-xs font-medium text-[#64748B] dark:text-slate-400">
                        Layer 3 · Burmese Translation
                      </span>
                      <textarea
                        rows={2}
                        value={seg.burmese}
                        onChange={(e) => {
                          const val = e.target.value;
                          commitSegments((prev) =>
                            prev.map((row) =>
                              row.id === seg.id
                                ? { ...row, burmese: val, alignmentStatus: 'manual' }
                                : row
                            )
                          );
                        }}
                        placeholder="ဒီနေ့ ကျောင်းကို သွားမယ်။"
                        className="w-full rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-2.5 text-sm font-mm text-[#172033] dark:text-slate-100 leading-relaxed focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* STEP 5: VIDEO PREVIEW & SYNCHRONIZATION + DISPLAY SETTINGS */}
      {false && (
        <section className="space-y-6">
          {/* Video Source Selector */}
          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <Youtube className="w-4 h-4 text-red-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="url"
                  value={youtubeUrlInput}
                  onChange={(e) => setYoutubeUrlInput(e.target.value)}
                  placeholder="Paste YouTube URL for synced embed playback..."
                  className="w-full min-h-[44px] pl-10 pr-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-[#172033] dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                />
              </div>
              <button
                type="button"
                onClick={handleConnectYouTube}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap shrink-0"
              >
                Load YouTube
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 sm:justify-end">
              <span className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                {videoSourceType === 'local' && localVideoName
                  ? `Local video: ${localVideoName}`
                  : 'Or preview offline with a local video file'}
              </span>
              <label className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 cursor-pointer whitespace-nowrap shrink-0">
                <Film className="w-4 h-4" />
                <span>Open Local Video</span>
                <input
                  type="file"
                  accept="video/*"
                  onChange={(e) => {
                    handleSelectLocalVideo(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                  className="sr-only"
                />
              </label>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Left 7 Columns: Video Frame + 3-Layer Overlay + Transport Controls */}
            <div className="lg:col-span-7 space-y-4">
              <div className="relative aspect-video w-full rounded-2xl overflow-hidden bg-[#080E1E] border border-slate-200/80 dark:border-slate-800/90">
                {videoSourceType === 'youtube' && youtubeVideoId ? (
                  <YouTubeSyncPlayer
                    ref={youtubePlayerRef}
                    videoId={youtubeVideoId ?? ''}
                    playbackRate={playbackRate}
                    onTimeUpdate={(t, d, playing) => {
                      setCurrentTime(t);
                      if (d > 0) setDuration(d);
                      setIsPlaying(playing);
                    }}
                    onPlayStateChange={setIsPlaying}
                    onDurationChange={setDuration}
                    className="border-0 rounded-none"
                  />
                ) : videoSourceType === 'local' && localVideoUrl ? (
                  <video
                    ref={localVideoRef}
                    src={localVideoUrl ?? undefined}
                    controls
                    playsInline
                    onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                    onLoadedMetadata={(e) => {
                      setDuration(e.currentTarget.duration || 0);
                      e.currentTarget.playbackRate = playbackRate;
                    }}
                    onPlay={() => setIsPlaying(true)}
                    onPause={() => setIsPlaying(false)}
                    className="w-full h-full object-contain bg-black"
                  />
                ) : (
                  <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center space-y-2 text-slate-300">
                    <Film className="w-9 h-9 text-slate-500" />
                    <p className="text-sm font-semibold text-white">
                      3-Layer Subtitle Viewport Preview
                    </p>
                    <p className="text-xs text-slate-400 max-w-md">
                      Load a YouTube link or local video above, or click any subtitle segment on the right to preview its 3-layer rendering live.
                    </p>
                  </div>
                )}

                {/* Real-Time 3-Layer Subtitle Overlay */}
                {activeSegment &&
                  (displaySettings.showJapanese ||
                    displaySettings.showHiragana ||
                    displaySettings.showBurmese) && (
                    <div
                      className={`pointer-events-none absolute inset-x-4 flex justify-center z-20 ${overlayPositionClass}`}
                    >
                      <div
                        className="max-w-[92%] rounded-xl px-4 py-2.5 text-center backdrop-blur-sm"
                        style={{
                          backgroundColor: `rgba(8, 14, 30, ${displaySettings.backgroundOpacity})`,
                          lineHeight: displaySettings.lineSpacing,
                        }}
                      >
                        {displaySettings.showJapanese && activeSegment?.japanese.trim() && (
                          <p
                            className="font-jp font-semibold"
                            style={{
                              fontSize: `${displaySettings.fontSizePx}px`,
                              color: displaySettings.japaneseColor,
                            }}
                          >
                            {activeSegment?.japanese}
                          </p>
                        )}
                        {displaySettings.showHiragana && activeSegment?.hiragana.trim() && (
                          <p
                            className="font-jp mt-0.5"
                            style={{
                              fontSize: `${Math.max(12, Math.round(displaySettings.fontSizePx * 0.78))}px`,
                              color: displaySettings.hiraganaColor,
                            }}
                          >
                            {activeSegment?.hiragana}
                          </p>
                        )}
                        {displaySettings.showBurmese && activeSegment?.burmese.trim() && (
                          <p
                            className="font-mm mt-1"
                            style={{
                              fontSize: `${Math.max(13, Math.round(displaySettings.fontSizePx * 0.85))}px`,
                              color: displaySettings.burmeseColor,
                            }}
                          >
                            {activeSegment?.burmese}
                          </p>
                        )}
                      </div>
                    </div>
                  )}
              </div>

              {/* Playback Speed & Transport Controls */}
              <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-label="Previous subtitle segment"
                    onClick={() => jumpRelativeSegment(-1)}
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[#172033] dark:text-slate-100"
                  >
                    <SkipBack className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    aria-label={isPlaying ? 'Pause' : 'Play'}
                    onClick={togglePlayPause}
                    disabled={videoSourceType === 'none'}
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-40 text-white"
                  >
                    {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
                  </button>
                  <button
                    type="button"
                    aria-label="Next subtitle segment"
                    onClick={() => jumpRelativeSegment(1)}
                    className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-[#172033] dark:text-slate-100"
                  >
                    <SkipForward className="w-4 h-4" />
                  </button>
                  <span className="ml-1 text-xs font-mono-tabular text-[#64748B] dark:text-slate-400">
                    {formatVttTimestamp(currentTime)}
                    {duration > 0 ? ` / ${formatVttTimestamp(duration)}` : ''}
                  </span>
                </div>

                {/* Speeds: 0.5x, 0.75x, 1x, 1.25x, 1.5x */}
                <div className="flex items-center gap-1 p-1 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800">
                  {PLAYBACK_SPEEDS.map((speed) => (
                    <button
                      key={speed}
                      type="button"
                      onClick={() => setPlaybackRate(speed)}
                      className={`min-h-[36px] px-2.5 rounded-lg text-xs font-mono-tabular font-semibold transition-colors whitespace-nowrap ${
                        playbackRate === speed
                          ? 'bg-[#2563EB] text-white'
                          : 'text-[#64748B] dark:text-slate-400 hover:text-[#172033] dark:hover:text-slate-100'
                      }`}
                    >
                      {speed}x
                    </button>
                  ))}
                </div>
              </div>

              {/* Display Settings Panel */}
              <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <SlidersHorizontal className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
                    <h3 className="text-sm font-semibold text-[#172033] dark:text-slate-100">
                      Subtitle Display Settings
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDisplaySettings({ ...DEFAULT_SUBTITLE_DISPLAY_SETTINGS })}
                    className="text-xs font-medium text-[#2563EB] dark:text-[#38BDF8] hover:underline"
                  >
                    Reset Defaults
                  </button>
                </div>

                {/* Independent Visibility Toggles */}
                <div className="flex flex-wrap gap-2">
                  {[
                    {
                      key: 'showJapanese' as const,
                      label: 'Japanese',
                      active: displaySettings.showJapanese,
                    },
                    {
                      key: 'showHiragana' as const,
                      label: 'Hiragana',
                      active: displaySettings.showHiragana,
                    },
                    {
                      key: 'showBurmese' as const,
                      label: 'Burmese',
                      active: displaySettings.showBurmese,
                    },
                  ].map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() =>
                        setDisplaySettings((prev) => ({
                          ...prev,
                          [item.key]: !prev[item.key],
                        }))
                      }
                      className={`min-h-[40px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border text-xs font-semibold transition-colors whitespace-nowrap ${
                        item.active
                          ? 'bg-[#2563EB]/10 border-[#2563EB]/40 text-[#2563EB] dark:bg-[#38BDF8]/15 dark:border-[#38BDF8]/40 dark:text-[#38BDF8]'
                          : 'bg-[#F5F8FF] dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-[#64748B] dark:text-slate-400'
                      }`}
                    >
                      {item.active ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <label className="space-y-1.5">
                    <span className="flex justify-between text-xs text-[#64748B] dark:text-slate-400">
                      <span>Font Size</span>
                      <span className="font-mono-tabular">{displaySettings.fontSizePx}px</span>
                    </span>
                    <input
                      type="range"
                      min={14}
                      max={32}
                      step={1}
                      value={displaySettings.fontSizePx}
                      onChange={(e) =>
                        setDisplaySettings((prev) => ({
                          ...prev,
                          fontSizePx: Number(e.target.value),
                        }))
                      }
                      className="w-full accent-[#2563EB]"
                    />
                  </label>

                  <label className="space-y-1.5">
                    <span className="flex justify-between text-xs text-[#64748B] dark:text-slate-400">
                      <span>Background Opacity</span>
                      <span className="font-mono-tabular">
                        {Math.round(displaySettings.backgroundOpacity * 100)}%
                      </span>
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={0.95}
                      step={0.05}
                      value={displaySettings.backgroundOpacity}
                      onChange={(e) =>
                        setDisplaySettings((prev) => ({
                          ...prev,
                          backgroundOpacity: Number(e.target.value),
                        }))
                      }
                      className="w-full accent-[#2563EB]"
                    />
                  </label>

                  <label className="space-y-1.5">
                    <span className="flex justify-between text-xs text-[#64748B] dark:text-slate-400">
                      <span>Line Spacing</span>
                      <span className="font-mono-tabular">
                        {displaySettings.lineSpacing.toFixed(2)}
                      </span>
                    </span>
                    <input
                      type="range"
                      min={1.1}
                      max={2}
                      step={0.05}
                      value={displaySettings.lineSpacing}
                      onChange={(e) =>
                        setDisplaySettings((prev) => ({
                          ...prev,
                          lineSpacing: Number(e.target.value),
                        }))
                      }
                      className="w-full accent-[#2563EB]"
                    />
                  </label>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-100 dark:border-slate-800">
                  <div className="flex items-center gap-1 p-1 rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800">
                    {(['top', 'middle', 'bottom'] as const).map((pos) => (
                      <button
                        key={pos}
                        type="button"
                        onClick={() =>
                          setDisplaySettings((prev) => ({ ...prev, position: pos }))
                        }
                        className={`min-h-[36px] px-3 rounded-lg text-xs font-medium capitalize transition-colors ${
                          displaySettings.position === pos
                            ? 'bg-[#2563EB] text-white'
                            : 'text-[#64748B] dark:text-slate-400'
                        }`}
                      >
                        {pos}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-xs text-[#64748B] dark:text-slate-400">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <span>JP</span>
                      <input
                        type="color"
                        value={displaySettings.japaneseColor}
                        onChange={(e) =>
                          setDisplaySettings((prev) => ({
                            ...prev,
                            japaneseColor: e.target.value,
                          }))
                        }
                        className="w-7 h-7 rounded cursor-pointer border-0 bg-transparent"
                      />
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <span>Hira</span>
                      <input
                        type="color"
                        value={displaySettings.hiraganaColor}
                        onChange={(e) =>
                          setDisplaySettings((prev) => ({
                            ...prev,
                            hiraganaColor: e.target.value,
                          }))
                        }
                        className="w-7 h-7 rounded cursor-pointer border-0 bg-transparent"
                      />
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <span>MM</span>
                      <input
                        type="color"
                        value={displaySettings.burmeseColor}
                        onChange={(e) =>
                          setDisplaySettings((prev) => ({
                            ...prev,
                            burmeseColor: e.target.value,
                          }))
                        }
                        className="w-7 h-7 rounded cursor-pointer border-0 bg-transparent"
                      />
                    </label>
                  </div>
                </div>
              </div>
            </div>

            {/* Right 5 Columns: Synchronized Cue List */}
            <div className="lg:col-span-5 rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 overflow-hidden flex flex-col max-h-[700px]">
              <div className="p-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[#172033] dark:text-slate-100">
                    Synchronized Cue List
                  </h3>
                  <p className="text-xs text-[#64748B] dark:text-slate-400">
                    Click any segment to seek playback
                  </p>
                </div>
                <label className="inline-flex items-center gap-2 text-xs font-medium text-[#64748B] dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoScrollCue}
                    onChange={(e) => setAutoScrollCue(e.target.checked)}
                    className="w-4 h-4 rounded accent-[#2563EB]"
                  />
                  <span>Auto-scroll</span>
                </label>
              </div>

              <div className="overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800/80 flex-1">
                {segments.length === 0 ? (
                  <p className="p-6 text-xs text-[#64748B] dark:text-slate-400 text-center">
                    No subtitle segments available.
                  </p>
                ) : (
                  segments.map((seg, idx) => {
                    const isActive = activeSegment?.id === seg.id;
                    return (
                      <button
                        key={seg.id}
                        ref={isActive ? activeCueItemRef : undefined}
                        type="button"
                        onClick={() => seekToTime(seg.startTime, true)}
                        className={`w-full text-left p-4 space-y-1.5 transition-colors ${
                          isActive
                            ? 'bg-[#2563EB]/10 dark:bg-[#2563EB]/20'
                            : 'hover:bg-[#F5F8FF] dark:hover:bg-slate-800/50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] font-mono-tabular text-[#64748B] dark:text-slate-400">
                          <span>
                            #{idx + 1} · {formatVttTimestamp(seg.startTime)} →{' '}
                            {formatVttTimestamp(seg.endTime)}
                          </span>
                          {isActive && (
                            <span className="font-sans font-semibold text-[#2563EB] dark:text-[#38BDF8]">
                              Active
                            </span>
                          )}
                        </div>

                        {displaySettings.showJapanese && seg.japanese.trim() && (
                          <p className="text-sm font-jp font-semibold text-[#172033] dark:text-slate-100">
                            {seg.japanese}
                          </p>
                        )}
                        {displaySettings.showHiragana && seg.hiragana.trim() && (
                          <p className="text-xs font-jp text-[#2563EB] dark:text-[#7DD3FC]">
                            {seg.hiragana}
                          </p>
                        )}
                        {displaySettings.showBurmese && seg.burmese.trim() && (
                          <p className="text-xs font-mm text-[#475569] dark:text-slate-300 leading-relaxed">
                            {seg.burmese}
                          </p>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* STEP 6: EXPORT OPTIONS & PREVIEW */}
      {activeStep === 'export' && (
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Format Selector */}
          <div className="lg:col-span-5 rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 space-y-3">
            <div>
              <h2 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                Export Subtitle Format
              </h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                All files preserve exact cue timestamps using UTF-8 Unicode encoding.
              </p>
            </div>

            <div className="space-y-2">
              {SUBTITLE_EXPORT_OPTIONS.map((opt) => {
                const selected = exportFormat === opt.format;
                return (
                  <button
                    key={opt.format}
                    type="button"
                    onClick={() => setExportFormat(opt.format)}
                    className={`w-full text-left p-3.5 rounded-xl border transition-colors flex items-start justify-between gap-3 ${
                      selected
                        ? 'bg-[#2563EB]/10 border-[#2563EB] dark:bg-[#2563EB]/20 dark:border-[#38BDF8]'
                        : 'bg-[#F5F8FF] dark:bg-slate-900 border-slate-200/80 dark:border-slate-800 hover:border-[#2563EB]/40'
                    }`}
                  >
                    <div className="space-y-0.5 min-w-0">
                      <p className="text-sm font-mono-tabular font-semibold text-[#172033] dark:text-slate-100">
                        {opt.label}
                      </p>
                      <p className="text-xs text-[#64748B] dark:text-slate-400">
                        {opt.description}
                      </p>
                    </div>
                    {selected && (
                      <Check className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8] shrink-0 mt-0.5" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* UTF-8 Live Preview & Download */}
          <div className="lg:col-span-7 rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-[#172033] dark:text-slate-100">
                  Preview · {getExportFileName(exportFormat)}
                </h3>
                <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                  UTF-8 encoded · {segments.length} timeline segments
                  {exportFormat.endsWith('.srt')
                    ? ` · Timestamp format ${formatSrtTimestamp(segments[0]?.startTime ?? 0)}`
                    : ` · Timestamp format ${formatVttTimestamp(segments[0]?.startTime ?? 0)}`}
                </p>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopyExport()}
                  disabled={!exportPreviewText.trim()}
                  className="min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-40 text-xs font-semibold text-[#172033] dark:text-slate-100 whitespace-nowrap"
                >
                  <Copy className="w-4 h-4" />
                  <span>Copy</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadExport}
                  disabled={!exportPreviewText.trim()}
                  className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-40 text-white text-xs font-semibold whitespace-nowrap"
                >
                  <Download className="w-4 h-4" />
                  <span>Download {getExportFileName(exportFormat)}</span>
                </button>
                {(exportFormat.endsWith('.srt') || exportFormat.endsWith('.vtt')) && (
                  <button
                    type="button"
                    onClick={handleSendToListening}
                    disabled={!exportPreviewText.trim() || isSendingToListening}
                    className="min-h-[44px] w-full sm:w-auto max-w-full inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold text-center"
                  >
                    <Send className="w-4 h-4 shrink-0" />
                    <span className="break-words">{isSendingToListening ? 'Preparing transcript…' : 'Send to Listening Studio'}</span>
                  </button>
                )}
              </div>
            </div>

            <pre className="max-h-[520px] overflow-auto rounded-xl bg-[#F5F8FF] dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 p-4 text-xs font-mono-tabular font-jp font-mm text-[#172033] dark:text-slate-100 whitespace-pre-wrap leading-relaxed">
              {exportPreviewText || 'No cues available for this export format yet.'}
            </pre>
          </div>
        </section>
      )}
    </div>
  );
}
