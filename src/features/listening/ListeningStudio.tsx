import {
  BookmarkPlus,
  ArrowLeft,
  ExternalLink,
  FileAudio,
  FileText,
  Headphones,
  Info,
  Library,
  Link2,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  RotateCcw,
  RotateCw,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isMaterialProcessing,
  TranscriptProcessingPanel,
} from '../../components/TranscriptProcessingPanel';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { EmptyState } from '../../components/ui/EmptyState';
import { SectionHeader } from '../../components/ui/SectionHeader';
import { YouTubePlayerHandle, YouTubeSyncPlayer } from '../../components/YouTubeSyncPlayer';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useToast } from '../../hooks/useToast';
import { checkLocalWhisperBridge, isLocalWhisperSupported, transcribeWithLocalWhisper, type LocalWhisperProgress } from '../../services/localWhisperBridge';
import { getApiUrl } from '../../utils/apiConfig';
import {
  ExtractedVocabItem,
  extractVocabularyFromSentence,
  fetchYouTubeMetadata,
} from '../../services/aiArchitecture';
import {
  JLPTLevel,
  LearningMaterial,
  TranscriptSentence,
} from '../../types';
import { formatBytes, formatTime, parseYouTubeUrl, validateAudioFile } from '../../utils/format';
import { findActiveSubtitleSentence } from '../../utils/subtitleSync';
import { parseTranscriptImportFile, serializeTranscriptForEditing } from '../../utils/subtitleParser';
import { addMissingTranscriptHiragana } from '../../services/transcriptHiragana';
import {
  ListeningSubtitleWorkflow,
  ListeningSubtitleWorkflowError,
  publicTranscriptFetch,
  serializePreparedSubtitleTrack,
  type ListeningSubtitleWorkflowStatus,
  type ListeningSubtitleWorkflowDiagnostic,
  type PreparedSubtitleTrack,
} from '../../services/listeningSubtitleWorkflow';
import {
  createEmptySubtitleCue,
  exportEditableSubtitlePreview,
  parseEditableSubtitlePreview,
  serializeEditableSubtitlePreview,
  validateSubtitlePreview,
  type EditableSubtitleCue,
  type SubtitleSourceLanguage,
} from '../../utils/subtitlePreview';
import { LyricsPanel, renderSynchronizedJapanese } from './LyricsPanel';

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const JLPT_LEVELS: JLPTLevel[] = ['N5', 'N4', 'N3', 'N2', 'N1'];

function logListeningSubtitleDiagnostic(event: ListeningSubtitleWorkflowDiagnostic): void {
  console.warn(`[listening-subtitles] ${JSON.stringify({
    stage: event.stage,
    code: event.code,
    elapsedMs: event.elapsedMs,
  })}`);
}

interface VideoDetailPlayerProps {
  material: LearningMaterial;
  videoId: string;
  sentences: TranscriptSentence[];
  duration: number;
  currentTime: number;
  playbackRate: number;
  playerRef: React.RefObject<YouTubePlayerHandle | null>;
  onBack: () => void;
  onReady: () => void;
  onTimeUpdate: (time: number, duration: number, playing: boolean) => void;
  onPlayStateChange: (playing: boolean) => void;
  onSeek: (seconds: number) => void;
  onSentenceClick: (sentence: TranscriptSentence) => void;
}

function VideoDetailPlayer({
  material, videoId, sentences, duration, currentTime, playbackRate, playerRef,
  onBack, onReady, onTimeUpdate, onPlayStateChange, onSeek, onSentenceClick,
}: VideoDetailPlayerProps) {
  const rowsRef = useRef(new Map<string, HTMLButtonElement>());
  const orderedSentences = useMemo(
    () => [...sentences].sort((a, b) => (a.startTime ?? Number.MAX_SAFE_INTEGER) - (b.startTime ?? Number.MAX_SAFE_INTEGER) || a.index - b.index),
    [sentences]
  );
  const { activeSentenceId } = useMemo(
    () => findActiveSubtitleSentence(orderedSentences, currentTime, true),
    [orderedSentences, currentTime]
  );

  useEffect(() => {
    if (!activeSentenceId) return;
    rowsRef.current.get(activeSentenceId)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [activeSentenceId]);

  return (
    <section className="h-full min-h-0 w-full flex flex-col overflow-hidden bg-chrome text-stone-100">
      <header className="shrink-0 flex items-center gap-3 border-b border-stone-800 px-[max(12px,env(safe-area-inset-right))] py-[max(12px,env(safe-area-inset-top))] sm:px-5">
        <button type="button" onClick={onBack} aria-label="Back to Listening Studio" className="min-h-11 min-w-11 rounded-xl border-stone-700 bg-chrome hover:bg-chrome-2 inline-flex items-center justify-center"><ArrowLeft className="w-5 h-5" /></button>
        <div className="min-w-0"><p className="text-[11px] font-medium text-accent">YouTube Listening</p><h1 className="truncate text-sm sm:text-base font-semibold">{material.title}</h1></div>
      </header>
      <div className="shrink-0 w-full max-w-4xl mx-auto px-2 py-2 sm:px-5 sm:py-4">
        <YouTubeSyncPlayer
          ref={playerRef}
          videoId={videoId}
          playbackRate={playbackRate}
          onReady={onReady}
          onTimeUpdate={onTimeUpdate}
          onPlayStateChange={onPlayStateChange}
          className="!rounded-xl"
        />
        {duration > 0 && <div className="px-1 pt-2"><input type="range" aria-label="Video progress" min={0} max={duration} step={0.25} value={Math.min(currentTime, duration)} onChange={(event) => onSeek(Number(event.target.value))} className="w-full accent-accent" /><div className="flex justify-between font-mono text-[11px] text-stone-400"><span>{formatTime(currentTime)}</span><span>{formatTime(duration)}</span></div></div>}
      </div>
      <div className="shrink-0 flex items-center justify-between border-y border-stone-800 px-4 py-2 sm:px-5">
        <h2 className="text-sm font-semibold">Transcript</h2><span className="text-xs text-stone-400">{orderedSentences.length} sentences</span>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 sm:px-5 sm:py-4">
        {orderedSentences.length ? <div className="mx-auto max-w-3xl space-y-2.5">{orderedSentences.map((sentence) => {
          const active = sentence.id === activeSentenceId;
          return <button key={sentence.id} ref={(el) => { if (el) rowsRef.current.set(sentence.id, el); else rowsRef.current.delete(sentence.id); }} type="button" onClick={() => onSentenceClick(sentence)} disabled={sentence.startTime === null || !Number.isFinite(sentence.startTime)} className={`block w-full rounded-xl border p-3.5 text-left transition-colors disabled:cursor-default ${active ? 'border-accent bg-accent/10 ring-1 ring-accent/30' : 'border-stone-800 bg-chrome/70 hover:border-stone-700'}`}>
            <div className="mb-2 text-[11px] font-mono text-stone-400">{sentence.startTime !== null ? formatTime(sentence.startTime) : 'Timestamp unavailable'}</div>
            <p className="font-jp text-base sm:text-lg font-semibold leading-relaxed text-stone-100">{renderSynchronizedJapanese(sentence, active, currentTime)}</p>
            {sentence.hiragana && <p className="mt-1 font-jp text-sm leading-relaxed text-accent">{sentence.hiragana}</p>}
            {sentence.burmese && <p className="mt-1.5 font-mm text-sm leading-relaxed text-stone-300">{sentence.burmese}</p>}
          </button>;
        })}</div> : <div className="mx-auto max-w-xl rounded-xl border-stone-800 bg-chrome/70 p-5 text-center text-sm text-stone-300">{material.transcriptStatus && material.transcriptStatus !== 'completed' ? 'Transcript is being prepared. It will appear here when ready.' : 'No transcript is available for this video yet.'}</div>}
      </div>
    </section>
  );
}

export function ListeningStudio() {
  const {
    materials,
    transcripts,
    selectedMaterialId,
    setSelectedMaterialId,
    settings,
    getMaterialAudioUrl,
    importAudioFile,
    retryTranscription,
    cancelTranscription,
    relinkMediaFile,
    importSubtitleFileForMaterial,
    importExternalLink,
    updateMaterialPosition,
    deleteMaterial,
    addListeningTime,
    saveVocabulary,
    openMaterialInStudio,
    subtitleTransfer,
    clearSubtitleTransfer,
    createTranscriptMaterial,
  } = useNihongoStore();
  const { pushToast } = useToast();

  // Import panel state
  const [showImport, setShowImport] = useState(false);
  const [importMode, setImportMode] = useState<'audio' | 'youtube' | 'youtube-subtitle' | 'tiktok'>('audio');
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [linkInput, setLinkInput] = useState('');
  const [subtitleText, setSubtitleText] = useState('');
  const [subtitleFileName, setSubtitleFileName] = useState('pasted.txt');
  const [subtitleLanguage, setSubtitleLanguage] = useState<SubtitleSourceLanguage>('ja');
  const [subtitleCues, setSubtitleCues] = useState<EditableSubtitleCue[]>([]);
  const [invalidSubtitleCueCount, setInvalidSubtitleCueCount] = useState(0);
  const [subtitleExportFormat, setSubtitleExportFormat] = useState<'srt' | 'vtt'>('srt');
  const [youtubeMetadata, setYoutubeMetadata] = useState<{ videoId: string; canonicalUrl: string; title: string | null } | null>(null);
  const [youtubeWorkflowStatus, setYoutubeWorkflowStatus] = useState<ListeningSubtitleWorkflowStatus | null>(null);
  const [youtubeWorkflowTracks, setYoutubeWorkflowTracks] = useState<PreparedSubtitleTrack[]>([]);
  const youtubeWorkflowRef = useRef(new ListeningSubtitleWorkflow());
  const [subtitleValidationError, setSubtitleValidationError] = useState<string | null>(null);
  const [customTitle, setCustomTitle] = useState('');
  const [importLevel, setImportLevel] = useState<JLPTLevel>('N4');
  const [isImporting, setIsImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const subtitleInputRef = useRef<HTMLInputElement | null>(null);
  const youtubeSubtitleInputRef = useRef<HTMLInputElement | null>(null);

  const subtitleValidationErrors = useMemo(
    () => validateSubtitlePreview(subtitleCues, subtitleLanguage, invalidSubtitleCueCount),
    [invalidSubtitleCueCount, subtitleCues, subtitleLanguage],
  );
  const subtitleExportText = useMemo(
    () => subtitleValidationErrors.length === 0
      ? exportEditableSubtitlePreview(subtitleCues, subtitleLanguage, subtitleExportFormat)
      : '',
    [subtitleCues, subtitleExportFormat, subtitleLanguage, subtitleValidationErrors.length],
  );

  const loadSubtitlePreview = (content: string, fileName: string, language: SubtitleSourceLanguage) => {
    const preview = parseEditableSubtitlePreview(content, fileName, language);
    setSubtitleCues(preview.cues);
    setInvalidSubtitleCueCount(preview.invalidInputCount);
  };

  const handleSubtitleLanguageChange = (nextLanguage: SubtitleSourceLanguage) => {
    setSubtitleCues((current) => current.map((cue) => {
      const currentField = subtitleLanguage === 'ja' ? cue.japanese : cue.english;
      const nextField = nextLanguage === 'ja' ? cue.japanese : cue.english;
      if (nextField.trim() || !currentField.trim()) return cue;
      return nextLanguage === 'ja'
        ? { ...cue, japanese: currentField, english: '' }
        : { ...cue, japanese: '', english: currentField };
    }));
    setSubtitleLanguage(nextLanguage);
  };

  const updateSubtitleCue = (cueId: string, patch: Partial<EditableSubtitleCue>) => {
    setSubtitleCues((current) => current.map((cue) => cue.id === cueId ? { ...cue, ...patch } : cue));
  };

  const addSubtitleCue = () => {
    const id = `cue-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setSubtitleCues((current) => [...current, createEmptySubtitleCue(id)]);
  };

  const handleDownloadSubtitleExport = (format: 'srt' | 'vtt') => {
    if (subtitleValidationErrors.length > 0 || !subtitleCues.length) return;
    const content = exportEditableSubtitlePreview(subtitleCues, subtitleLanguage, format);
    const blob = new Blob([content], { type: `${format === 'vtt' ? 'text/vtt' : 'application/x-subrip'};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `subtitles.${format}`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  const handleCheckYoutubeMetadata = async () => {
    setSubtitleValidationError(null);
    setYoutubeMetadata(null);
    const parsedUrl = parseYouTubeUrl(linkInput);
    if (!parsedUrl.valid || !parsedUrl.canonicalUrl) {
      setSubtitleValidationError(parsedUrl.error || 'Enter a valid YouTube URL.');
      return;
    }
    setIsImporting(true);
    try {
      const metadata = await fetchYouTubeMetadata(parsedUrl.canonicalUrl, logListeningSubtitleDiagnostic);
      setYoutubeMetadata(metadata);
    } catch (error) {
      setSubtitleValidationError(error instanceof Error ? error.message : 'Could not retrieve YouTube metadata.');
    } finally {
      setIsImporting(false);
    }
  };

  const runYoutubeSubtitleWorkflow = async (
    metadata: { videoId: string; canonicalUrl: string; title: string | null },
    title: string,
  ) => {
    setYoutubeWorkflowTracks([]);
    setYoutubeWorkflowStatus(null);
    const existingForVideo = materials.filter(
      (material) => material.sourceType === 'youtube' && material.videoId === metadata.videoId,
    );
    const existingWithTranscript = existingForVideo.find((material) =>
      transcripts.some((transcript) => transcript.materialId === material.id),
    );
    const hasIncompleteTranslation = existingForVideo.some((material) =>
      transcripts.some((transcript) =>
        transcript.materialId === material.id &&
        transcript.sentences.some((sentence) => !sentence.burmese?.trim()),
      ),
    );
    if (existingWithTranscript && !hasIncompleteTranslation) {
      const preferred = existingForVideo.find((material) =>
        transcripts.some((transcript) => transcript.materialId === material.id && transcript.language === 'ja'),
      ) ?? existingWithTranscript;
      setSelectedMaterialId(preferred.id);
      setYoutubeWorkflowStatus({ stage: 'completed', message: 'Existing transcript opened without changes.' });
      pushToast({
        type: 'info',
        title: 'YouTube video already in Listening Studio',
        description: 'Opened the existing item without changing its data.',
      });
      return;
    }

    const updateWorkflowPreview = (track: PreparedSubtitleTrack) => {
      setYoutubeWorkflowTracks((current) => [
        ...current.filter((item) => item.language !== track.language),
        track,
      ].sort((a, b) => a.language === b.language ? 0 : a.language === 'ja' ? -1 : 1));
    };

    setYoutubeWorkflowStatus({ stage: 'extracting', message: 'Extracting Japanese and English subtitles…' });
    try {
      const result = await youtubeWorkflowRef.current.process({
        url: metadata.canonicalUrl,
        fetchFn: publicTranscriptFetch,
        onStatus: setYoutubeWorkflowStatus,
        onTrackReady: updateWorkflowPreview,
        onTrackUpdate: (update) => updateWorkflowPreview(update.track),
        onDiagnostic: logListeningSubtitleDiagnostic,
      });
      const imported: Array<{ material: LearningMaterial; language: 'ja' | 'en' }> = [];
      const baseTitle = title.trim() || metadata.title || 'YouTube Study Clip';
      let existingIndex = 0;

      for (const track of result.tracks) {
        let material = existingIndex < existingForVideo.length ? existingForVideo[existingIndex++] : null;
        let created = false;
        if (!material) {
          const trackTitle = result.tracks.length > 1
            ? `${baseTitle} — ${track.language === 'ja' ? 'Japanese' : 'English'}`
            : baseTitle;
          material = await importExternalLink(
            'youtube',
            metadata.canonicalUrl,
            trackTitle,
            importLevel,
            { suppressSuccessToast: true, videoTitle: metadata.title },
          );
          created = Boolean(material);
        }
        if (!material) throw new Error('Unable to create a Listening material for the extracted subtitles.');

        try {
          const content = serializePreparedSubtitleTrack(track);
          if (new Blob([content]).size > 2 * 1024 * 1024) {
            throw new Error('Extracted subtitle content exceeds the 2 MB import limit.');
          }
          const saved = await importSubtitleFileForMaterial(
            material.id,
            new File([content], `youtube-${track.language}.srt`),
            track.language,
            undefined,
            { generateHiragana: false },
          );
          if (!saved) throw new Error('The extracted subtitles could not be saved. Original source data was left unchanged.');
        } catch (error) {
          if (created) await deleteMaterial(material.id).catch(() => undefined);
          throw error;
        }
        imported.push({ material, language: track.language });
      }

      const preferred = imported.find((item) => item.language === 'ja') ?? imported[0];
      if (preferred) setSelectedMaterialId(preferred.material.id);
      const translationError = result.tracks.find((track) => track.translationError)?.translationError ?? null;
      const extractionError = result.errors[0] ?? null;
      const hiraganaWarning = result.tracks.find((track) => track.hiraganaWarning)?.hiraganaWarning ?? null;
      const hasWarning = Boolean(translationError || extractionError || hiraganaWarning);
      const isPartial = hasWarning || result.missingLanguages.length > 0;
      let message: string;
      if (translationError) {
        message = `${translationError.message} Extracted source cues and timestamps were preserved.`;
      } else if (result.missingLanguages.length === 1 && result.tracks.length === 1) {
        message = `Only ${result.tracks[0].language === 'ja' ? 'Japanese' : 'English'} subtitles are available.`;
      } else if (extractionError) {
        message = `${extractionError.message} Available source cues were preserved.`;
      } else if (hiraganaWarning) {
        message = `${hiraganaWarning} Japanese source cues were preserved.`;
      } else if (result.tracks.length === 2) {
        message = 'Japanese and English translations completed.';
      } else {
        message = 'Subtitle translation completed.';
      }
      const timingSummary = `Extraction ${Math.round(result.timings.extractionMs)} ms; Hiragana ${Math.round(result.timings.hiraganaMs)} ms; translation ${Math.round(result.timings.translationMs)} ms; total ${Math.round(result.timings.totalMs)} ms.`;
      setYoutubeWorkflowStatus({ stage: isPartial ? 'partial' : 'completed', message: `${message} ${timingSummary}` });
      pushToast({
        type: hasWarning ? 'warning' : 'success',
        title: hasWarning ? 'Subtitles saved with warnings' : 'YouTube subtitles imported',
        description: `${message} ${timingSummary}`,
      });
    } catch (error) {
      if (!(error instanceof ListeningSubtitleWorkflowError) || error.code !== 'NO_USABLE_SUBTITLES') {
        setYoutubeWorkflowStatus({
          stage: 'error',
          message: error instanceof Error ? error.message : 'The YouTube subtitle workflow failed.',
        });
      }
      throw error;
    }
  };

  const handleImportYoutubeVideo = async () => {
    if (isImporting || !youtubeMetadata) return;
    const parsedUrl = parseYouTubeUrl(linkInput);
    if (!parsedUrl.valid || parsedUrl.videoId !== youtubeMetadata.videoId) {
      setYoutubeMetadata(null);
      setSubtitleValidationError('The YouTube URL changed. Check the video metadata again before importing.');
      return;
    }

    setSubtitleValidationError(null);
    setIsImporting(true);
    try {
      await runYoutubeSubtitleWorkflow(youtubeMetadata, customTitle);
      setLinkInput('');
      setYoutubeMetadata(null);
      setCustomTitle('');
      setShowImport(false);
    } catch (error) {
      pushToast({
        type: 'error',
        title: 'YouTube subtitle import failed',
        description: error instanceof Error ? error.message : 'Please check the video and retry.',
      });
    } finally {
      setIsImporting(false);
    }
  };

  // Delete confirmation
  const [materialToDelete, setMaterialToDelete] = useState<LearningMaterial | null>(null);

  // Media player state (supports local audio/video + official YouTube IFrame API)
  const mediaRef = useRef<HTMLVideoElement | null>(null);
  const ytPlayerRef = useRef<YouTubePlayerHandle | null>(null);
  const [mediaObjectUrl, setMediaObjectUrl] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<number>(settings.defaultPlaybackSpeed || 1);
  const [isRepeat, setIsRepeat] = useState(false);
  const [volume, setVolume] = useState(0.9);
  const [isMuted, setIsMuted] = useState(false);
  const listenedAccumulatorRef = useRef(0);

  // Transcript layer toggles & auto-scroll state
  const [showJapanese, setShowJapanese] = useState(settings.displayLayers.showJapanese);
  const [showHiragana, setShowHiragana] = useState(settings.displayLayers.showHiragana);
  const [showRomaji, setShowRomaji] = useState(settings.displayLayers.showRomaji);
  const [showBurmese, setShowBurmese] = useState(settings.displayLayers.showBurmese);
  const [autoScrollEnabled, setAutoScrollEnabled] = useState(settings.autoAdvanceTranscript);
  const [showMobileLibrary, setShowMobileLibrary] = useState(false);
  const [detailPlayerOpen, setDetailPlayerOpen] = useState(false);
  const [transcriptDraft, setTranscriptDraft] = useState('');
  const [transcriptLanguage, setTranscriptLanguage] = useState<'auto' | 'ja' | 'en'>('auto');
  const [showTranscriptImport, setShowTranscriptImport] = useState(false);
  const [editingTranscript, setEditingTranscript] = useState(false);
  const [isRegeneratingHiragana, setIsRegeneratingHiragana] = useState(false);
  const [transferConflict, setTransferConflict] = useState(false);
  const [isSavingSubtitleTransfer, setIsSavingSubtitleTransfer] = useState(false);
  const [whisperToken, setWhisperToken] = useState('');
  const [whisperConnected, setWhisperConnected] = useState(false);
  const [whisperBusy, setWhisperBusy] = useState(false);
  const [whisperProgress, setWhisperProgress] = useState<LocalWhisperProgress | null>(null);
  const [whisperError, setWhisperError] = useState<string | null>(null);
  const [whisperFile, setWhisperFile] = useState<File | null>(null);
  const [pendingWhisperImport, setPendingWhisperImport] = useState<{ materialId: string; srt: string; replaceRequired: boolean } | null>(null);
  const [showWhisperReplaceConfirm, setShowWhisperReplaceConfirm] = useState(false);
  const whisperAbortRef = useRef<AbortController | null>(null);
  const whisperFileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedSentenceId, setSelectedSentenceId] = useState<string | null>(null);

  useEffect(() => {
    if (!detailPlayerOpen) return;
    const stateKey = 'nihongo-transcript-player';
    window.history.pushState({ [stateKey]: true }, '');
    const handlePopState = () => setDetailPlayerOpen(false);
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (window.history.state?.[stateKey]) window.history.back();
    };
  }, [detailPlayerOpen]);

  const restoredPositionMaterialRef = useRef<string | null>(null);

  useEffect(() => {
    setAutoScrollEnabled(settings.autoAdvanceTranscript);
  }, [settings.autoAdvanceTranscript]);

  // Save-to-vocab quick modal + AI extraction
  const [vocabModalSentence, setVocabModalSentence] = useState<TranscriptSentence | null>(null);
  const [vocabWord, setVocabWord] = useState('');
  const [vocabHiragana, setVocabHiragana] = useState('');
  const [vocabRomaji, setVocabRomaji] = useState('');
  const [vocabBurmese, setVocabBurmese] = useState('');
  const [vocabLevel, setVocabLevel] = useState<JLPTLevel>('N4');
  const [extractedVocab, setExtractedVocab] = useState<ExtractedVocabItem[]>([]);
  const [isExtractingVocab, setIsExtractingVocab] = useState(false);
  const [extractVocabError, setExtractVocabError] = useState<string | null>(null);

  const activeMaterial = useMemo(
    () => materials.find((m) => m.id === selectedMaterialId) ?? materials[0] ?? null,
    [materials, selectedMaterialId]
  );

  const selectMaterial = useCallback((material: LearningMaterial) => {
    setSelectedMaterialId(material.id);
    setDetailPlayerOpen(material.sourceType === 'youtube');
  }, [setSelectedMaterialId]);

  const activeTranscript = useMemo(
    () =>
      activeMaterial
        ? transcripts.find((t) => t.materialId === activeMaterial.id) ?? null
        : null,
    [transcripts, activeMaterial]
  );

  const handleWhisperHealthCheck = async () => {
    setWhisperError(null);
    setWhisperConnected(false);
    if (!whisperToken.trim()) {
      setWhisperError('Enter the one-time token printed by the Local Whisper Bridge.');
      return;
    }
    try {
      await checkLocalWhisperBridge(whisperToken.trim());
      setWhisperConnected(true);
    } catch (error) {
      setWhisperError(error instanceof Error ? error.message : 'Could not connect to the local Whisper Bridge.');
    }
  };

  const handleWhisperTranscription = async () => {
    if (!activeMaterial || !whisperFile || whisperBusy) return;
    const validation = validateAudioFile(whisperFile);
    if (!validation.valid) {
      setWhisperError(validation.reason ?? 'Choose a supported audio or video file.');
      return;
    }
    if (!whisperToken.trim()) {
      setWhisperError('Enter the one-time token printed by the Local Whisper Bridge.');
      return;
    }
    const targetMaterialId = activeMaterial.id;
    const hadTranscript = transcripts.some((transcript) => transcript.materialId === targetMaterialId);
    const controller = new AbortController();
    whisperAbortRef.current = controller;
    setWhisperBusy(true);
    setWhisperError(null);
    setWhisperProgress({ stage: 'receiving', message: 'Connecting to the local Whisper Bridge…' });
    try {
      const srt = await transcribeWithLocalWhisper(whisperFile, whisperToken.trim(), controller.signal, setWhisperProgress);
      setPendingWhisperImport({ materialId: targetMaterialId, srt, replaceRequired: hadTranscript });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') setWhisperProgress(null);
      else setWhisperError(error instanceof Error ? error.message : 'Local Japanese transcription failed. You can retry.');
    } finally {
      if (whisperAbortRef.current === controller) whisperAbortRef.current = null;
      setWhisperBusy(false);
    }
  };

  const saveWhisperTranscript = async (replaceConfirmed = false) => {
    if (!pendingWhisperImport) return;
    const existingTranscript = transcripts.some((transcript) => transcript.materialId === pendingWhisperImport.materialId);
    if ((pendingWhisperImport.replaceRequired || existingTranscript) && !replaceConfirmed) {
      setShowWhisperReplaceConfirm(true);
      return;
    }
    const srt = pendingWhisperImport.srt;
    const file = { name: 'whisper-japanese.srt', size: new Blob([srt]).size, text: async () => srt };
    const transferId = `local-whisper-${pendingWhisperImport.materialId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const saved = await importSubtitleFileForMaterial(pendingWhisperImport.materialId, file, 'ja', transferId, { generateHiragana: false });
    if (saved) {
      setPendingWhisperImport(null);
      setWhisperProgress({ stage: 'completed', message: 'Japanese transcript saved to this material.' });
      setShowWhisperReplaceConfirm(false);
      setWhisperError(null);
    } else {
      setWhisperError('The transcript was not saved. Confirm that the original Listening material still exists, then retry.');
    }
  };

  useEffect(() => {
    if (!subtitleTransfer) return;
    setTranscriptDraft(subtitleTransfer.content);
    setTranscriptLanguage(subtitleTransfer.language);
    setShowTranscriptImport(true);
    setEditingTranscript(false);
    setTransferConflict(false);
  }, [subtitleTransfer?.id]);

  const saveSubtitleTransfer = async (saveAsNew = false) => {
    if (!subtitleTransfer || isSavingSubtitleTransfer) return;
    setIsSavingSubtitleTransfer(true);
    try {
      let target = activeMaterial;
      if (saveAsNew || !target) target = await createTranscriptMaterial(subtitleTransfer.fileName.replace(/\.(srt|vtt)$/i, ''));
      if (!target) return;
      const file = new File([transcriptDraft], subtitleTransfer.fileName, { type: subtitleTransfer.fileName.toLowerCase().endsWith('.vtt') ? 'text/vtt' : 'application/x-subrip' });
      const saved = await importSubtitleFileForMaterial(target.id, file, transcriptLanguage, subtitleTransfer.id);
      if (saved) {
        clearSubtitleTransfer();
        setTransferConflict(false);
        setShowTranscriptImport(false);
        setEditingTranscript(false);
      }
    } finally {
      setIsSavingSubtitleTransfer(false);
    }
  };

  const handleRegenerateDraftHiragana = async () => {
    if (!transcriptDraft.trim() || isRegeneratingHiragana) return;
    setIsRegeneratingHiragana(true);
    try {
      const parsed = parseTranscriptImportFile(transcriptDraft, 'manual.txt');
      const sourceItems = parsed.items.map((item) => ({ ...item, hiragana: '' }));
      const result = await addMissingTranscriptHiragana(sourceItems);
      setTranscriptDraft(serializeTranscriptForEditing(result.items.map((item) => ({
        startTime: item.startTime,
        endTime: item.endTime,
        japanese: item.japanese ?? item.text,
        english: item.english,
        hiragana: item.hiragana ?? '',
        burmese: item.burmese ?? '',
      }))));
      if (result.unresolvedCount > 0) {
        pushToast({ type: 'warning', title: 'Some Hiragana readings were skipped', description: `${result.unresolvedCount} sentence(s) contain Kanji the local dictionary could not read. Japanese text was preserved without guessing.` });
      }
    } catch {
      pushToast({ type: 'error', title: 'Hiragana regeneration failed', description: 'The local Japanese dictionary could not be loaded. Your transcript draft was left unchanged.' });
    } finally {
      setIsRegeneratingHiragana(false);
    }
  };

  const youtubeVideoId = useMemo(() => {
    if (!activeMaterial || activeMaterial.sourceType !== 'youtube') return null;
    if (activeMaterial.videoId) return activeMaterial.videoId;
    if (activeMaterial.sourceUrl) {
      return parseYouTubeUrl(activeMaterial.sourceUrl).videoId ?? null;
    }
    return null;
  }, [activeMaterial]);

  // Load audio/video blob URL when active material changes
  useEffect(() => {
    let revoked = false;
    let createdUrl: string | null = null;

    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(activeMaterial?.durationSeconds || 0);
    setSelectedSentenceId(null);

    if (
      !activeMaterial ||
      activeMaterial.sourceType === 'youtube' ||
      activeMaterial.sourceType === 'tiktok'
    ) {
      setMediaObjectUrl(null);
      return;
    }

    void (async () => {
      const url = await getMaterialAudioUrl(activeMaterial);
      if (revoked) {
        if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
        return;
      }
      createdUrl = url;
      setMediaObjectUrl(url);
    })();

    return () => {
      revoked = true;
      if (createdUrl && createdUrl.startsWith('blob:')) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [activeMaterial?.id, activeMaterial?.serverMediaKey, getMaterialAudioUrl]);

  // Sync playbackRate, loop, and volume
  useEffect(() => {
    const media = mediaRef.current;
    if (!media) return;
    media.playbackRate = playbackRate;
    media.loop = isRepeat;
    media.volume = isMuted ? 0 : volume;
  }, [playbackRate, isRepeat, volume, isMuted, mediaObjectUrl]);

  // Detect active sentence synchronized with actual playback time (safe for overlapping cues)
  const { activeSentenceId: activeTimeSentenceId, hasTimedSubtitles } = useMemo(
    () =>
      findActiveSubtitleSentence(
        activeTranscript?.sentences ?? [],
        currentTime,
        activeTranscript?.timestampsAvailable
      ),
    [activeTranscript?.sentences, activeTranscript?.timestampsAvailable, currentTime]
  );

  const highlightedSentenceId = activeTimeSentenceId ?? selectedSentenceId;

  const handleToggleJapanese = useCallback(() => setShowJapanese((v) => !v), []);
  const handleToggleHiragana = useCallback(() => setShowHiragana((v) => !v), []);
  const handleToggleRomaji = useCallback(() => setShowRomaji((v) => !v), []);
  const handleToggleBurmese = useCallback(() => setShowBurmese((v) => !v), []);
  const handleToggleAutoScroll = useCallback(() => setAutoScrollEnabled((v) => !v), []);
  const handleOpenSubtitlePicker = useCallback(() => subtitleInputRef.current?.click(), []);

  const togglePlayPause = async () => {
    if (activeMaterial?.sourceType === 'youtube' && youtubeVideoId) {
      if (isPlaying) {
        ytPlayerRef.current?.pause();
      } else {
        ytPlayerRef.current?.play();
      }
      return;
    }
    const media = mediaRef.current;
    if (!media || !mediaObjectUrl) return;
    try {
      if (media.paused) {
        await media.play();
        setIsPlaying(true);
      } else {
        media.pause();
        setIsPlaying(false);
      }
    } catch {
      pushToast({
        type: 'warning',
        title: 'Playback blocked',
        description: 'Tap play again to start audio in this browser.',
      });
    }
  };

  const skipBy = (deltaSeconds: number) => {
    if (activeMaterial?.sourceType === 'youtube' && youtubeVideoId) {
      const next = Math.max(0, Math.min(duration || 3600, currentTime + deltaSeconds));
      ytPlayerRef.current?.seekTo(next, isPlaying);
      setCurrentTime(next);
      return;
    }
    const media = mediaRef.current;
    if (!media) return;
    const next = Math.max(0, Math.min(media.duration || duration, media.currentTime + deltaSeconds));
    media.currentTime = next;
    setCurrentTime(next);
  };

  const seekTo = (seconds: number) => {
    if (activeMaterial?.sourceType === 'youtube' && youtubeVideoId) {
      ytPlayerRef.current?.seekTo(seconds, isPlaying);
      setCurrentTime(seconds);
      return;
    }
    const media = mediaRef.current;
    if (!media) return;
    media.currentTime = seconds;
    setCurrentTime(seconds);
  };

  // Click a sentence: seek to startTime, start playback, and highlight
  const handleSentenceClick = useCallback(
    async (sentence: TranscriptSentence) => {
      setSelectedSentenceId(sentence.id);
      if (sentence.startTime === null) {
        return;
      }
      if (activeMaterial?.sourceType === 'youtube' && youtubeVideoId) {
        ytPlayerRef.current?.seekTo(sentence.startTime, true);
        setCurrentTime(sentence.startTime);
        setIsPlaying(true);
        return;
      }
      const media = mediaRef.current;
      if (media && mediaObjectUrl) {
        media.currentTime = sentence.startTime;
        setCurrentTime(sentence.startTime);
        try {
          await media.play();
          setIsPlaying(true);
        } catch {
          // Seek still succeeded even if autoplay prevented
        }
      }
    },
    [activeMaterial?.sourceType, mediaObjectUrl, youtubeVideoId]
  );

  const handleConfirmImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isImporting) return;
    setIsImporting(true);
    try {
      if (importMode === 'audio') {
        if (!pendingFile) {
          pushToast({ type: 'warning', title: 'Select an audio or video file first' });
          return;
        }
        const created = await importAudioFile(pendingFile, customTitle, importLevel);
        if (created) {
          setPendingFile(null);
          setCustomTitle('');
          setShowImport(false);
        }
      } else if (importMode === 'youtube') {
        const parsedUrl = parseYouTubeUrl(linkInput);
        if (!parsedUrl.valid || !parsedUrl.canonicalUrl) {
          throw new Error(parsedUrl.error || 'Enter a valid YouTube URL.');
        }
        const metadata = youtubeMetadata?.canonicalUrl === parsedUrl.canonicalUrl
          ? youtubeMetadata
          : await fetchYouTubeMetadata(parsedUrl.canonicalUrl, logListeningSubtitleDiagnostic);
        await runYoutubeSubtitleWorkflow(metadata, customTitle);
        setLinkInput('');
        setYoutubeMetadata(null);
        setCustomTitle('');
        setShowImport(false);
      } else if (importMode === 'youtube-subtitle') {
        if (!youtubeMetadata) throw new Error('Validate a YouTube URL before importing subtitles.');
        const confirmedVideo = parseYouTubeUrl(youtubeMetadata.canonicalUrl);
        if (!youtubeMetadata.videoId || !confirmedVideo.valid || confirmedVideo.videoId !== youtubeMetadata.videoId) {
          throw new Error('The confirmed YouTube video identifier is missing or does not match its source URL.');
        }
        if (!subtitleCues.length) throw new Error('Add at least one valid subtitle cue before importing.');
        if (subtitleValidationErrors.length) throw new Error(subtitleValidationErrors.map((error) => error.message).join(' '));
        const editedContent = serializeEditableSubtitlePreview(subtitleCues, subtitleLanguage, subtitleExportFormat);
        if (new Blob([editedContent]).size > 2 * 1024 * 1024) throw new Error('Edited subtitle content exceeds the 2 MB limit.');
        let target = materials.find((item) => item.sourceType === 'youtube' && item.videoId === youtubeMetadata.videoId);
        if (target && transcripts.some((transcript) => transcript.materialId === target!.id)) {
          setSelectedMaterialId(target.id);
          throw new Error('This YouTube item already has a transcript. Existing data was left unchanged.');
        }
        const createdNewMaterial = !target;
        if (!target) target = await importExternalLink('youtube', youtubeMetadata.canonicalUrl, customTitle, importLevel, {
          suppressSuccessToast: true,
          videoTitle: youtubeMetadata.title,
        }) ?? undefined;
        if (!target) throw new Error('Unable to save the YouTube item. Check the URL and retry.');
        setSelectedMaterialId(target.id);
        const hash = Array.from(editedContent).reduce((value, char) => Math.imul(value ^ char.charCodeAt(0), 16777619), 2166136261) >>> 0;
        const finalFileName = `subtitle-preview.${subtitleExportFormat}`;
        const saved = await importSubtitleFileForMaterial(
          target.id,
          new File([editedContent], finalFileName),
          subtitleLanguage,
          `youtube:${youtubeMetadata.videoId}:${hash.toString(36)}`,
          { generateHiragana: false },
        );
        if (!saved) {
          if (createdNewMaterial) await deleteMaterial(target.id);
          throw new Error('Could not save the subtitle transcript. The new YouTube item was removed; correct the subtitle input and retry.');
        }
        setLinkInput(''); setSubtitleText(''); setSubtitleCues([]); setInvalidSubtitleCueCount(0); setYoutubeMetadata(null); setCustomTitle(''); setShowImport(false);
      } else {
        const created = await importExternalLink(importMode, linkInput, customTitle, importLevel);
        if (created) {
          setLinkInput('');
          setCustomTitle('');
          setShowImport(false);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'The media could not be imported. Please try again.';
      pushToast({ type: 'error', title: 'Media import failed', description: message });
    } finally {
      setIsImporting(false);
    }
  };

  const openSaveVocabFromSentence = useCallback(
    (sentence: TranscriptSentence) => {
      setVocabModalSentence(sentence);
      setVocabWord('');
      setVocabHiragana('');
      setVocabRomaji('');
      setVocabBurmese(sentence.burmese);
      setVocabLevel(activeMaterial?.level ?? 'N4');
      setExtractedVocab([]);
      setExtractVocabError(null);
    },
    [activeMaterial?.level]
  );

  const handleExtractVocabSuggestions = async () => {
    if (!vocabModalSentence || isExtractingVocab) return;
    setIsExtractingVocab(true);
    setExtractVocabError(null);
    try {
      const items = await extractVocabularyFromSentence(
        vocabModalSentence.japanese,
        vocabModalSentence.burmese,
        activeTranscript?.language ?? 'ja'
      );
      setExtractedVocab(items);
      if (items.length === 0) {
        setExtractVocabError('No distinct vocabulary items suggested for this line.');
      }
    } catch (err) {
      setExtractVocabError(
        err instanceof Error ? err.message : 'Unable to extract vocabulary right now.'
      );
    } finally {
      setIsExtractingVocab(false);
    }
  };

  const handleSaveVocabSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vocabWord.trim() || !vocabBurmese.trim()) {
      pushToast({ type: 'warning', title: 'Enter the word and Burmese meaning' });
      return;
    }
    await saveVocabulary({
      word: vocabWord.trim(),
      hiragana: vocabHiragana.trim() || vocabWord.trim(),
      kanji: vocabWord.trim(),
      romaji: vocabRomaji.trim(),
      burmeseMeaning: vocabBurmese.trim(),
      exampleSentence: vocabModalSentence?.japanese ?? '',
      exampleTranslation: vocabModalSentence?.burmese ?? '',
      jlptLevel: vocabLevel,
      tags: ['Listening'],
      sourceMaterialId: activeMaterial?.id,
      sourceMaterialTitle: activeMaterial?.title,
      sourceSentenceId: vocabModalSentence?.sentenceId,
      learned: false,
    });
    setVocabModalSentence(null);
  };

  const isProcessing = isMaterialProcessing(activeMaterial?.transcriptStatus);

  if (detailPlayerOpen && activeMaterial?.sourceType === 'youtube' && youtubeVideoId) {
    return (
      <div className="fixed inset-0 z-[100] h-[100dvh] w-screen overflow-hidden bg-chrome">
        <VideoDetailPlayer
          key={activeMaterial.id}
          material={activeMaterial}
          videoId={youtubeVideoId}
          sentences={activeTranscript?.sentences ?? []}
          duration={duration}
          currentTime={currentTime}
          playbackRate={playbackRate}
          playerRef={ytPlayerRef}
          onBack={() => setDetailPlayerOpen(false)}
          onReady={() => {
            if (restoredPositionMaterialRef.current !== activeMaterial.id) {
              restoredPositionMaterialRef.current = activeMaterial.id;
              const resumePos = activeMaterial.lastPlayedPosition || 0;
              const maxDur = activeMaterial.durationSeconds || 0;
              if (resumePos > 2 && (maxDur <= 0 || resumePos < maxDur - 2)) {
                ytPlayerRef.current?.seekTo(resumePos, false);
                setCurrentTime(resumePos);
              }
            }
          }}
          onTimeUpdate={(time, playerDuration, playing) => {
            setCurrentTime(time);
            setIsPlaying(playing);
            if (Number.isFinite(playerDuration) && playerDuration > 0) setDuration(playerDuration);
            if (playing) {
              listenedAccumulatorRef.current += 0.18;
              if (listenedAccumulatorRef.current >= 5) {
                const chunk = Math.floor(listenedAccumulatorRef.current);
                listenedAccumulatorRef.current -= chunk;
                void addListeningTime(chunk, activeMaterial.id);
                void updateMaterialPosition(activeMaterial.id, time);
              }
            }
          }}
          onPlayStateChange={setIsPlaying}
          onSeek={seekTo}
          onSentenceClick={handleSentenceClick}
        />
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2 sm:gap-3.5 overflow-hidden">
      {/* Compact Header */}
      <div className="shrink-0 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h1 className="text-sm sm:text-xl lg:text-2xl font-bold tracking-tight text-text truncate">
            Listening Studio
          </h1>
          <p className="hidden lg:block mt-0.5 text-xs sm:text-sm text-text-muted">
            Fixed player with synchronized Japanese, Hiragana &amp; Burmese lyrics.
          </p>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowMobileLibrary(true)}
            aria-label={`Open Video Library, ${materials.length} saved items`}
            title="Video Library"
            className="min-h-10 min-w-10 inline-flex items-center justify-center gap-1 rounded-xl bg-surface border border-line text-text shadow-sm transition-colors hover:bg-surface-2"
          >
            <Library className="w-4 h-4 text-accent-strong dark:text-accent" />
            <span aria-hidden="true" className="text-[10px] font-semibold tabular-nums">{materials.length}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setYoutubeWorkflowTracks([]);
              setYoutubeWorkflowStatus(null);
              setShowImport(true);
            }}
            className="min-h-[34px] sm:min-h-[40px] inline-flex items-center gap-1.5 px-2.5 sm:px-4 py-1 sm:py-2 rounded-xl bg-accent hover:bg-accent-strong text-on-accent hover:text-white dark:hover:text-on-accent shadow-sm transition-colors whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
            <span>Import Content</span>
          </button>
        </div>
      </div>

      {/* Workspace Split: Fixed Player + Library (Left on desktop/landscape, Player top on portrait mobile) & Full-Height Scrollable Transcript (Right/Bottom) */}
      <div className="flex-1 min-h-0 flex flex-col [@media(max-height:539px)]:flex-row lg:flex-row gap-2.5 sm:gap-3 lg:gap-4 overflow-hidden">
        {/* Left Column: Fixed Player (always visible) + Independent Desktop Library below */}
        <div
          className={`shrink-0 [@media(max-height:539px)]:w-[260px] [@media(max-height:539px)]:overflow-y-auto lg:w-[340px] xl:w-[390px] lg:min-h-0 flex flex-col gap-3 lg:overflow-hidden ${
            !activeMaterial ? 'hidden lg:flex' : ''
          }`}
        >
          {activeMaterial && (
            <section
              data-testid="fixed-video-player"
              className="shrink-0 rounded-2xl sm:rounded-3xl bg-surface border border-line overflow-hidden shadow-sm"
            >
              {activeMaterial.sourceType === 'video-file' && mediaObjectUrl ? (
                <div className="bg-chrome">
                  <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 sm:px-3.5 sm:py-2 bg-chrome/90 border-b border-stone-800 text-stone-100">
                    <div className="min-w-0 flex-1">
                      <p className="text-[11px] text-accent truncate">{activeMaterial.sourceLabel}</p>
                      <h2 className="text-xs sm:text-sm font-semibold truncate">{activeMaterial.title}</h2>
                    </div>
                    <button
                      type="button"
                      onClick={() => openMaterialInStudio(activeMaterial.id, 'shadowing')}
                      className="min-h-[30px] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-accent hover:bg-accent-strong text-on-accent hover:text-white dark:hover:text-on-accent transition-colors whitespace-nowrap"
                    >
                      <Repeat className="w-3.5 h-3.5" />
                      <span>Shadow This</span>
                    </button>
                  </div>
                  <video
                    ref={mediaRef}
                    src={mediaObjectUrl}
                    playsInline
                    className="w-full max-h-[116px] sm:max-h-[168px] lg:max-h-[185px] xl:max-h-[210px] [@media(max-height:539px)]:max-h-[108px] object-contain mx-auto bg-chrome"
                    onLoadedMetadata={(e) => {
                      const d = e.currentTarget.duration;
                      if (Number.isFinite(d) && d > 0) setDuration(d);
                      if (restoredPositionMaterialRef.current !== activeMaterial.id) {
                        restoredPositionMaterialRef.current = activeMaterial.id;
                        const resumePos = activeMaterial.lastPlayedPosition || 0;
                        if (resumePos > 2 && (!Number.isFinite(d) || d <= 0 || resumePos < d - 2)) {
                          e.currentTarget.currentTime = resumePos;
                          setCurrentTime(resumePos);
                        }
                      }
                    }}
                    onError={() => {
                      if (
                        activeMaterial.serverMediaKey &&
                        !mediaObjectUrl.includes('track=audio')
                      ) {
                        setMediaObjectUrl(
                          getApiUrl(`/api/media/${encodeURIComponent(activeMaterial.serverMediaKey)}?track=audio`)
                        );
                      }
                    }}
                    onTimeUpdate={(e) => {
                      const t = e.currentTarget.currentTime;
                      setCurrentTime(t);
                      if (!e.currentTarget.paused) {
                        listenedAccumulatorRef.current += 0.25;
                        if (listenedAccumulatorRef.current >= 5) {
                          const chunk = Math.floor(listenedAccumulatorRef.current);
                          listenedAccumulatorRef.current -= chunk;
                          void addListeningTime(chunk, activeMaterial.id);
                          void updateMaterialPosition(activeMaterial.id, t);
                        }
                      }
                    }}
                    onEnded={() => {
                      if (!isRepeat) setIsPlaying(false);
                    }}
                  />
                </div>
              ) : activeMaterial.sourceType === 'youtube' || activeMaterial.sourceType === 'tiktok' ? (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 sm:px-3.5 sm:py-2 bg-chrome text-stone-100 border-b border-stone-800">
                  <div className="min-w-0 flex-1">
                    <p className="text-[11px] text-accent truncate">
                      {activeMaterial.sourceLabel} · JLPT {activeMaterial.level}
                    </p>
                    <h2 className="text-xs sm:text-sm font-semibold truncate">{activeMaterial.title}</h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => openMaterialInStudio(activeMaterial.id, 'shadowing')}
                    className="min-h-[30px] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-accent hover:bg-accent-strong text-on-accent hover:text-white dark:hover:text-on-accent transition-colors whitespace-nowrap"
                  >
                    <Repeat className="w-3.5 h-3.5" />
                    <span>Shadow This</span>
                  </button>
                </div>
              ) : (
                <div className="relative h-16 sm:h-24 bg-chrome">
                  <img
                    src="/src/assets/images/listening_tokyo_morning_1797070437528.jpg"
                    alt="Listening studio desk"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-stone-950/90 via-stone-900/45 to-transparent" />
                  <div className="absolute bottom-2 left-3 right-3 sm:bottom-2.5 sm:left-4 sm:right-4 flex flex-wrap items-end justify-between gap-2 text-white">
                    <div className="min-w-0">
                      <p className="text-[11px] text-accent font-medium truncate">
                        {activeMaterial.sourceLabel} · JLPT {activeMaterial.level}
                        {activeMaterial.isSample ? ' · Sample Audio' : ''}
                      </p>
                      <h2 className="text-sm sm:text-base font-bold truncate">
                        {activeMaterial.title}
                      </h2>
                    </div>

                    <button
                      type="button"
                      onClick={() => openMaterialInStudio(activeMaterial.id, 'shadowing')}
                      className="min-h-[30px] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white/15 hover:bg-white/25 backdrop-blur-sm text-xs font-semibold text-white transition-colors whitespace-nowrap"
                    >
                      <Repeat className="w-3.5 h-3.5" />
                      <span>Shadow This</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Official YouTube IFrame API Sync Player vs TikTok Embed vs Local Media */}
              {activeMaterial.sourceType === 'youtube' && youtubeVideoId ? (
                <div className="p-2 sm:p-3 space-y-1.5 sm:space-y-2">
                  <YouTubeSyncPlayer
                    ref={ytPlayerRef}
                    videoId={youtubeVideoId}
                    playbackRate={playbackRate}
                    className=""
                      onReady={() => {
                        if (restoredPositionMaterialRef.current !== activeMaterial.id) {
                          restoredPositionMaterialRef.current = activeMaterial.id;
                          const resumePos = activeMaterial.lastPlayedPosition || 0;
                          const maxDur = activeMaterial.durationSeconds || 0;
                          if (resumePos > 2 && (maxDur <= 0 || resumePos < maxDur - 2)) {
                            ytPlayerRef.current?.seekTo(resumePos, false);
                            setCurrentTime(resumePos);
                          }
                        }
                      }}
                      onPlayStateChange={(playing) => setIsPlaying(playing)}
                      onDurationChange={(d) => {
                        if (Number.isFinite(d) && d > 0) setDuration(d);
                      }}
                      onTimeUpdate={(t, d, playing) => {
                        setCurrentTime(t);
                        setIsPlaying(playing);
                        if (Number.isFinite(d) && d > 0) setDuration(d);
                        if (playing) {
                          listenedAccumulatorRef.current += 0.18;
                          if (listenedAccumulatorRef.current >= 5) {
                            const chunk = Math.floor(listenedAccumulatorRef.current);
                            listenedAccumulatorRef.current -= chunk;
                            void addListeningTime(chunk, activeMaterial.id);
                            void updateMaterialPosition(activeMaterial.id, t);
                          }
                        }
                      }}
                    />

                  {/* Synchronized YouTube Transport Controls */}
                  {duration > 0 && (
                    <div className="space-y-1">
                      <input
                        type="range"
                        aria-label="YouTube video progress"
                        min={0}
                        max={Math.max(1, duration)}
                        step={0.5}
                        value={Math.min(currentTime, Math.max(1, duration))}
                        onChange={(e) => seekTo(Number(e.target.value))}
                        className="w-full accent-accent cursor-pointer"
                      />
                      <div className="flex items-center justify-between text-[11px] font-mono-tabular text-text-muted">
                        <span>{formatTime(currentTime)}</span>
                        <span>{formatTime(duration)}</span>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => skipBy(-10)}
                        aria-label="Skip back 10 seconds"
                        className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-xl bg-surface-2 hover:bg-line text-text"
                      >
                        <RotateCcw className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void togglePlayPause()}
                        aria-label={isPlaying ? 'Pause video' : 'Play video'}
                        className="min-h-[34px] px-3 flex items-center justify-center gap-1.5 rounded-xl bg-accent hover:bg-accent-strong text-on-accent hover:text-white dark:hover:text-on-accent shadow-sm"
                      >
                        {isPlaying ? (
                          <>
                            <Pause className="w-3.5 h-3.5 fill-current" />
                            <span>Pause</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-3.5 h-3.5 fill-current" />
                            <span>Play</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => skipBy(10)}
                        aria-label="Skip forward 10 seconds"
                        className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-xl bg-surface-2 hover:bg-line text-text"
                      >
                        <RotateCw className="w-4 h-4" />
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      <div className="hidden sm:flex items-center gap-1">
                        {SPEED_OPTIONS.map((spd) => (
                          <button
                            key={spd}
                            type="button"
                            onClick={() => {
                              setPlaybackRate(spd);
                              ytPlayerRef.current?.setPlaybackRate(spd);
                            }}
                            className={`min-h-[28px] px-1.5 py-0.5 rounded-lg text-[11px] font-mono-tabular font-medium transition-colors ${
                              playbackRate === spd
                                ? 'bg-accent text-on-accent'
                                : 'bg-surface-2 text-text-muted'
                            }`}
                          >
                            {spd}x
                          </button>
                        ))}
                      </div>

                      {activeMaterial.sourceType === 'youtube' && youtubeVideoId && (
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setDetailPlayerOpen(true)}
                            className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1 rounded-xl border-accent/40 bg-accent/10 hover:bg-accent/20 text-accent-strong dark:text-accent transition-colors whitespace-nowrap"
                          >
                            Transcript Player
                          </button>
                          <button
                            type="button"
                            onClick={handleToggleAutoScroll}
                            aria-pressed={autoScrollEnabled}
                            className="min-h-[36px] inline-flex items-center px-2.5 py-1 rounded-xl border-accent/30 bg-accent/10 text-accent-strong dark:text-accent whitespace-nowrap"
                          >
                            Auto Scroll: {autoScrollEnabled ? 'ON' : 'OFF'}
                          </button>
                        </div>
                      )}
                      {activeMaterial.sourceUrl && (
                        <a
                          href={activeMaterial.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-xs font-semibold text-accent-strong dark:text-accent hover:underline whitespace-nowrap ml-1"
                        >
                          <span>Open original</span>
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      )}
                    </div>
                  </div>
                </div>
              ) : activeMaterial.sourceType === 'tiktok' ? (
                <div className="p-2 sm:p-3 space-y-1.5 sm:space-y-2">
                  <div className="w-full h-[116px] sm:h-[168px] lg:h-[185px] xl:h-[210px] [@media(max-height:539px)]:h-[108px] rounded-2xl overflow-hidden bg-chrome border-line">
                    <iframe
                      src={activeMaterial.embedUrl}
                      title={activeMaterial.title}
                      className="w-full h-full"
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                      allowFullScreen
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-muted">
                    <span>Playing via official TikTok embed.</span>
                    {activeMaterial.sourceUrl && (
                      <a
                        href={activeMaterial.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-accent-strong dark:text-accent hover:underline whitespace-nowrap"
                      >
                        <span>Open original</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    )}
                  </div>
                </div>
              ) : (
                <div className="p-2.5 sm:p-3.5 space-y-2">
                  {activeMaterial.sourceType !== 'video-file' && mediaObjectUrl && (
                    <video
                        ref={mediaRef}
                        src={mediaObjectUrl}
                        playsInline
                        className="hidden"
                        onError={() => {
                          if (
                            activeMaterial.serverMediaKey &&
                            !mediaObjectUrl.includes('track=audio')
                          ) {
                            setMediaObjectUrl(
                              getApiUrl(`/api/media/${encodeURIComponent(activeMaterial.serverMediaKey)}?track=audio`)
                            );
                          }
                        }}
                        onLoadedMetadata={(e) => {
                          const d = e.currentTarget.duration;
                          if (Number.isFinite(d) && d > 0) setDuration(d);
                          if (restoredPositionMaterialRef.current !== activeMaterial.id) {
                            restoredPositionMaterialRef.current = activeMaterial.id;
                            const resumePos = activeMaterial.lastPlayedPosition || 0;
                            if (resumePos > 2 && (!Number.isFinite(d) || d <= 0 || resumePos < d - 2)) {
                              e.currentTarget.currentTime = resumePos;
                              setCurrentTime(resumePos);
                            }
                          }
                        }}
                        onTimeUpdate={(e) => {
                          const t = e.currentTarget.currentTime;
                          setCurrentTime(t);
                          if (!e.currentTarget.paused) {
                            listenedAccumulatorRef.current += 0.25;
                            if (listenedAccumulatorRef.current >= 5) {
                              const chunk = Math.floor(listenedAccumulatorRef.current);
                              listenedAccumulatorRef.current -= chunk;
                              void addListeningTime(chunk, activeMaterial.id);
                              void updateMaterialPosition(activeMaterial.id, t);
                            }
                          }
                        }}
                        onEnded={() => {
                          if (!isRepeat) setIsPlaying(false);
                        }}
                      />
                    )}

                    {/* Scrubber */}
                    <div className="space-y-1">
                      <input
                        type="range"
                        aria-label="Audio progress"
                        min={0}
                        max={Math.max(1, duration)}
                        step={0.1}
                        value={Math.min(currentTime, Math.max(1, duration))}
                        onChange={(e) => seekTo(Number(e.target.value))}
                        className="w-full accent-accent cursor-pointer"
                      />
                      <div className="flex items-center justify-between text-[11px] font-mono-tabular text-text-muted">
                        <span>{formatTime(currentTime)}</span>
                        <span>{formatTime(duration)}</span>
                      </div>
                    </div>

                    {/* Compact Transport + Speed Controls */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => skipBy(-10)}
                          aria-label="Skip back 10 seconds"
                          className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl bg-surface-2 hover:bg-line text-text transition-colors"
                        >
                          <RotateCcw className="w-4 h-4" />
                        </button>

                        <button
                          type="button"
                          onClick={togglePlayPause}
                          disabled={!mediaObjectUrl}
                          aria-label={isPlaying ? 'Pause' : 'Play'}
                          className="min-h-[40px] min-w-[48px] px-4 flex items-center justify-center rounded-xl bg-accent hover:bg-accent-strong disabled:opacity-50 text-on-accent hover:text-white dark:hover:text-on-accent shadow-sm shadow-accent/20 transition-colors"
                        >
                          {isPlaying ? (
                            <Pause className="w-4 h-4 fill-current" />
                          ) : (
                            <Play className="w-4 h-4 fill-current" />
                          )}
                        </button>

                        <button
                          type="button"
                          onClick={() => skipBy(10)}
                          aria-label="Skip forward 10 seconds"
                          className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl bg-surface-2 hover:bg-line text-text transition-colors"
                        >
                          <RotateCw className="w-4 h-4" />
                        </button>

                        <button
                          type="button"
                          onClick={() => setIsRepeat((r) => !r)}
                          aria-label="Toggle repeat"
                          className={`min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl transition-colors ${
                            isRepeat
                              ? 'bg-accent/10 text-accent-strong dark:text-accent'
                              : 'bg-surface-2 text-text-muted'
                          }`}
                        >
                          <Repeat className="w-4 h-4" />
                        </button>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {/* Volume */}
                        <div className="hidden sm:flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setIsMuted((m) => !m)}
                            aria-label={isMuted ? 'Unmute' : 'Mute'}
                            className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-lg text-text-muted hover:bg-surface-2"
                          >
                            {isMuted || volume === 0 ? (
                              <VolumeX className="w-4 h-4" />
                            ) : (
                              <Volume2 className="w-4 h-4" />
                            )}
                          </button>
                          <input
                            type="range"
                            aria-label="Volume"
                            min={0}
                            max={1}
                            step={0.05}
                            value={isMuted ? 0 : volume}
                            onChange={(e) => {
                              setIsMuted(false);
                              setVolume(Number(e.target.value));
                            }}
                            className="w-20 accent-accent cursor-pointer"
                          />
                        </div>

                        {/* Compact Speed Selector (select on xs mobile, buttons on sm+) */}
                        <select
                          aria-label="Playback speed"
                          value={playbackRate}
                          onChange={(e) => setPlaybackRate(Number(e.target.value))}
                          className="sm:hidden min-h-[34px] px-2 py-1 rounded-lg text-xs font-mono-tabular font-medium bg-surface-2 text-text"
                        >
                          {SPEED_OPTIONS.map((spd) => (
                            <option key={spd} value={spd}>
                              {spd}x
                            </option>
                          ))}
                        </select>
                      <div className="hidden sm:flex flex-wrap items-center gap-1">
                        {SPEED_OPTIONS.map((spd) => (
                          <button
                            key={spd}
                            type="button"
                            onClick={() => setPlaybackRate(spd)}
                            className={`min-h-[28px] px-1.5 py-0.5 rounded-lg text-[11px] font-mono-tabular font-medium transition-colors ${
                              playbackRate === spd
                                ? 'bg-accent text-on-accent'
                                : 'bg-surface-2 text-text-muted hover:bg-line'
                            }`}
                          >
                            {spd}x
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Desktop Library Sidebar below Fixed Player (independent scroll, never moves video or transcript) */}
          <aside className="hidden lg:flex lg:flex-col flex-1 min-h-0 gap-2 overflow-hidden">
            <div className="shrink-0">
              <SectionHeader
                title="Video Library"
                subtitle={`${materials.length} saved items`}
              />
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain rounded-2xl bg-surface border border-line divide-y divide-line">
              {materials.length === 0 ? (
                <div className="p-5 text-sm text-text-muted">
                  Your library is empty. Click Import Content above to get started.
                </div>
              ) : (
                materials.map((mat) => {
                  const isSelected = activeMaterial?.id === mat.id;
                  const statusLabel =
                    mat.transcriptStatus === 'completed'
                      ? 'Synced'
                      : mat.transcriptStatus === 'failed'
                        ? 'Failed'
                        : mat.transcriptStatus === 'cancelled'
                          ? 'Cancelled'
                          : mat.transcriptStatus && mat.transcriptStatus !== 'idle'
                            ? 'Processing'
                            : '';
                  return (
                    <div
                      key={mat.id}
                      className={`p-3 flex items-start justify-between gap-2 transition-colors ${
                        isSelected
                          ? 'bg-accent/10'
                          : 'hover:bg-surface-2'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => selectMaterial(mat)}
                        className="flex-1 min-w-0 text-left space-y-0.5"
                      >
                        <p
                          className={`text-xs sm:text-sm font-semibold truncate ${
                            isSelected
                              ? 'text-accent-strong dark:text-accent'
                              : 'text-text'
                          }`}
                        >
                          {mat.title}
                        </p>
                        <p className="text-[11px] text-text-muted truncate">
                          {mat.sourceLabel} · {mat.level}
                          {mat.durationSeconds > 0 ? ` · ${formatTime(mat.durationSeconds)}` : ''}
                          {statusLabel ? ` · ${statusLabel}` : ''}
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => setMaterialToDelete(mat)}
                        aria-label={`Delete ${mat.title}`}
                        className="min-h-[34px] min-w-[34px] flex items-center justify-center rounded-lg text-text-muted hover:text-danger hover:bg-danger-soft transition-colors shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </aside>
        </div>

        {/* Right Column (Desktop/Landscape) / Bottom Area (Portrait Mobile): Independent Full-Height Scrollable Transcript */}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col gap-2 sm:gap-2.5 overflow-hidden">
          {subtitleTransfer && !activeMaterial && <section className="shrink-0 rounded-xl border-accent/40 bg-chrome p-4 text-stone-100"><h2 className="font-semibold">Subtitle ready to import</h2><p className="mt-1 text-sm text-stone-300">{subtitleTransfer.fileName} · review and save without downloading.</p><pre className="mt-3 max-h-36 overflow-auto rounded-lg bg-chrome p-3 text-xs whitespace-pre-wrap">{transcriptDraft.slice(0, 2000)}</pre><button type="button" onClick={() => void saveSubtitleTransfer(true)} className="mt-3 rounded-lg bg-success px-4 py-2 text-sm font-semibold text-white dark:text-stone-950">Save as new Listening item</button></section>}
          {!activeMaterial ? (
            <div className="flex-1 min-h-0 flex items-center justify-center">
              <EmptyState
                icon={<Headphones className="w-6 h-6" />}
                title="No listening material selected"
                description="Import an audio/video file or paste a YouTube/TikTok link to start listening."
              />
            </div>
          ) : (
            <>
              <section className="shrink-0 rounded-xl border-stone-800 bg-chrome p-3 text-stone-100">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold">Transcript input</h2>
                  <div className="flex gap-2">
                    <select aria-label="Transcript language" value={transcriptLanguage} onChange={(e) => setTranscriptLanguage(e.target.value as 'auto'|'ja'|'en')} className="rounded-lg border-stone-700 bg-chrome px-2 py-1 text-xs"><option value="auto">Auto Detect</option><option value="ja">Japanese</option><option value="en">English</option></select>
                    {activeTranscript && <button type="button" onClick={() => { setTranscriptDraft(serializeTranscriptForEditing(activeTranscript.sentences)); setTranscriptLanguage(activeTranscript.language === 'en' ? 'en' : 'ja'); setShowTranscriptImport(true); setEditingTranscript(true); }} className="rounded-lg border-stone-700 px-3 py-1 text-xs hover:bg-chrome-2">Edit Transcript</button>}
                    <button type="button" onClick={() => { setEditingTranscript(false); setShowTranscriptImport((v) => !v); }} className="rounded-lg border-stone-700 px-3 py-1 text-xs hover:bg-chrome-2">{showTranscriptImport ? 'Close' : 'Paste Text'}</button>
                    <button type="button" onClick={handleOpenSubtitlePicker} className="rounded-lg bg-accent px-3 py-1 text-xs font-semibold text-on-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent">Upload SRT/VTT</button>
                  </div>
                </div>
                {isLocalWhisperSupported() && (
                <div className="mt-3 rounded-lg border-stone-700 bg-chrome/70 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-stone-100">Local Whisper (Japanese)</span>
                    <span className="text-[11px] text-stone-400">Only select media you are authorized to process. It stays on this device; YouTube URLs are not processed.</span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      aria-label="Local Whisper one-time token"
                      type="password"
                      autoComplete="off"
                      value={whisperToken}
                      onChange={(event) => { setWhisperToken(event.target.value); setWhisperConnected(false); }}
                      placeholder="Paste bridge token"
                      className="min-h-10 min-w-0 flex-1 rounded-lg border-stone-700 bg-chrome px-3 py-2 text-xs text-stone-100"
                    />
                    <button type="button" onClick={() => void handleWhisperHealthCheck()} disabled={!whisperToken.trim() || whisperBusy} className="min-h-10 rounded-lg border-stone-600 px-3 py-2 text-xs font-semibold hover:bg-chrome-2 disabled:opacity-50">{whisperConnected ? 'Connected' : 'Connect'}</button>
                    <input
                      ref={whisperFileInputRef}
                      type="file"
                      accept=".mp3,.m4a,.wav,.aac,.ogg,.flac,.opus,.mp4,.webm,.m4v,.mov,.mkv,audio/*,video/*"
                      className="sr-only"
                      onChange={(event) => {
                        const file = event.currentTarget.files?.[0] ?? null;
                        event.currentTarget.value = '';
                        if (!file) return;
                        const validation = validateAudioFile(file);
                        if (!validation.valid) { setWhisperError(validation.reason ?? 'Choose a supported media file.'); return; }
                        setWhisperError(null);
                        setWhisperFile(file);
                      }}
                    />
                    <button type="button" onClick={() => whisperFileInputRef.current?.click()} disabled={whisperBusy} className="min-h-10 rounded-lg border-stone-600 px-3 py-2 text-xs font-semibold hover:bg-chrome-2 disabled:opacity-50">{whisperFile ? 'Choose another file' : 'Select local audio/video'}</button>
                    <button type="button" onClick={() => void handleWhisperTranscription()} disabled={!whisperConnected || !whisperFile || whisperBusy} className="min-h-10 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-on-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent disabled:opacity-50">{whisperBusy ? 'Transcribing…' : 'Transcribe Japanese'}</button>
                    {whisperBusy && <button type="button" onClick={() => whisperAbortRef.current?.abort()} className="min-h-10 rounded-lg border-danger/40 px-3 py-2 text-xs font-semibold text-red-200 dark:text-danger">Cancel</button>}
                  </div>
                  {whisperFile && <p className="mt-1 text-[11px] text-stone-400">{whisperFile.name} · {formatBytes(whisperFile.size)}</p>}
                  {whisperProgress && <p role="status" className="mt-2 text-xs text-accent">{whisperProgress.message ?? whisperProgress.stage}</p>}
                  {whisperError && <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-red-300 dark:text-danger"><span>{whisperError}</span>{whisperFile && whisperConnected && !whisperBusy && <button type="button" onClick={() => void handleWhisperTranscription()} className="underline underline-offset-2">Retry</button>}</div>}
                  {pendingWhisperImport && <div className="mt-3 rounded-lg border-emerald-800 dark:border-success/40 bg-emerald-950/30 dark:bg-success-soft p-3">
                    <p className="text-emerald-200 dark:text-success">Japanese SRT ready · {pendingWhisperImport.materialId === activeMaterial.id ? activeMaterial.title : 'original selected material'}</p>
                    <pre className="mt-2 max-h-24 overflow-auto whitespace-pre-wrap text-[11px] text-stone-300">{pendingWhisperImport.srt.slice(0, 1200)}</pre>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button type="button" onClick={() => void saveWhisperTranscript()} className="min-h-10 rounded-lg bg-success px-3 py-2 text-xs font-semibold text-white dark:text-stone-950">{pendingWhisperImport.replaceRequired ? 'Replace existing transcript' : 'Save transcript'}</button>
                      <button type="button" onClick={() => setPendingWhisperImport(null)} className="min-h-10 rounded-lg border-stone-600 px-3 py-2 text-xs">Discard result</button>
                    </div>
                  </div>}
                </div>
                )}
                {showTranscriptImport && <div className="mt-3 space-y-2">{subtitleTransfer && <div className="rounded-lg border-accent/40 bg-accent/10 px-3 py-2 text-accent">{subtitleTransfer.fileName} received · timestamps will be preserved.</div>}<textarea aria-label="Transcript text" value={transcriptDraft} onChange={(e) => setTranscriptDraft(e.target.value)} placeholder="Paste or edit transcript text here…" className="min-h-24 w-full rounded-lg border-stone-700 bg-chrome p-3 text-sm"/>{editingTranscript && activeTranscript && !subtitleTransfer && <button type="button" disabled={isRegeneratingHiragana} onClick={() => void handleRegenerateDraftHiragana()} className="rounded-lg border-accent/40 px-3 py-2 text-xs font-semibold text-accent disabled:opacity-50">{isRegeneratingHiragana ? 'Generating readings?' : 'Regenerate all Hiragana'}</button>}<div className="flex items-center justify-between gap-2"><span className="text-xs text-stone-400">{transcriptDraft.length.toLocaleString()} characters {subtitleTransfer ? '· timestamped subtitle' : '· timestamps unavailable'}</span>{subtitleTransfer ? <button type="button" disabled={!transcriptDraft.trim() || isSavingSubtitleTransfer} onClick={() => { if (activeTranscript && !transferConflict) setTransferConflict(true); else void saveSubtitleTransfer(false); }} className="rounded-lg bg-success px-4 py-2 text-sm font-semibold text-white dark:text-stone-950 disabled:opacity-50">Review and Save</button> : <button type="button" disabled={!transcriptDraft.trim()} onClick={() => { const source = { name: 'manual.txt', size: transcriptDraft.length, text: async () => transcriptDraft }; void importSubtitleFileForMaterial(activeMaterial.id, source, transcriptLanguage).then((ok) => { if (ok) setShowTranscriptImport(false); }); }} className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-on-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent disabled:opacity-50">Import and Save</button>}</div>{transferConflict && <div className="flex flex-wrap items-center gap-2 rounded-lg border-accent/40 bg-accent/10 p-3 text-xs"><span className="mr-auto">This item already has a transcript. Replace it or save this transfer as a separate Listening item?</span><button type="button" onClick={() => void saveSubtitleTransfer(false)} className="rounded-md bg-accent px-3 py-2 font-semibold text-on-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent">Replace transcript</button><button type="button" onClick={() => void saveSubtitleTransfer(true)} className="rounded-md bg-accent px-3 py-2 font-semibold text-on-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent">Save as new item</button><button type="button" onClick={() => setTransferConflict(false)} className="rounded-md border-stone-600 px-3 py-2">Cancel</button></div>}</div>}
              </section>
              {/* Hidden Subtitle File Input (.srt / .vtt / .txt) */}
              <input
                ref={subtitleInputRef}
                type="file"
                accept=".srt,.vtt,.txt,text/plain,text/vtt,application/x-subrip"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file && activeMaterial) {
                    void importSubtitleFileForMaterial(activeMaterial.id, file, transcriptLanguage);
                  }
                  e.currentTarget.value = '';
                }}
              />

              {/* Browser Storage Quota Notice */}
              {activeMaterial.storageWarning && (
                <section className="shrink-0 rounded-2xl bg-warning-soft border-warning/40 px-3.5 py-2 flex items-start gap-2 text-xs text-warning">
                  <Info className="w-4 h-4 shrink-0 mt-0.5 text-warning" />
                  <span>{activeMaterial.storageWarning}</span>
                </section>
              )}

              {/* Transcript Processing Pipeline Banner (bounded height so transcript & player stay visible) */}
              {(isProcessing ||
                ((activeMaterial.transcriptStatus === 'failed' ||
                  activeMaterial.transcriptStatus === 'cancelled') &&
                  !activeTranscript)) && (
                <div className="shrink-0 max-h-28 sm:max-h-36 overflow-y-auto overscroll-contain">
                  <TranscriptProcessingPanel
                    material={activeMaterial}
                    hasTranscript={Boolean(activeTranscript)}
                    onRetry={(opts) => void retryTranscription(activeMaterial.id, opts)}
                    onCancel={() => cancelTranscription(activeMaterial.id)}
                    onRelinkFile={(file) => void relinkMediaFile(activeMaterial.id, file)}
                    onUploadSubtitle={handleOpenSubtitlePicker}
                  />
                </div>
              )}

              {/* Independent Auto-Scrolling Lyrics Container */}
              <LyricsPanel
                transcriptId={activeTranscript?.id ?? null}
                sentences={activeTranscript?.sentences ?? []}
                currentTime={currentTime}
                highlightedSentenceId={highlightedSentenceId}
                activeTimeSentenceId={activeTimeSentenceId}
                hasTimedSubtitles={hasTimedSubtitles}
                timestampsAvailable={activeTranscript?.timestampsAvailable}
                hasTranscript={Boolean(activeTranscript)}
                showJapanese={true}
                showHiragana={true}
                showRomaji={false}
                showBurmese={showBurmese}
                onToggleJapanese={handleToggleJapanese}
                onToggleHiragana={handleToggleHiragana}
                onToggleRomaji={handleToggleRomaji}
                onToggleBurmese={handleToggleBurmese}
                autoScrollEnabled={autoScrollEnabled}
                onToggleAutoScroll={handleToggleAutoScroll}
                playbackRate={playbackRate}
                onSentenceClick={handleSentenceClick}
                onUploadSubtitle={handleOpenSubtitlePicker}
                onSaveVocab={openSaveVocabFromSentence}
                emptyStateContent={
                  !isProcessing &&
                  activeMaterial.transcriptStatus !== 'failed' &&
                  activeMaterial.transcriptStatus !== 'cancelled' ? (
                    <EmptyState
                      icon={<FileAudio className="w-6 h-6" />}
                      title={
                        activeMaterial.sourceType === 'youtube'
                          ? 'YouTube video ready for study'
                          : activeMaterial.sourceType === 'tiktok'
                            ? 'TikTok embed player active'
                            : 'No subtitles or transcript loaded yet'
                      }
                      description={
                        activeMaterial.sourceType === 'youtube'
                          ? 'Official YouTube player active. Upload an .SRT, .VTT, or .TXT file to add synced or text transcripts.'
                          : activeMaterial.sourceType === 'tiktok'
                            ? 'TikTok embeds play directly through the official player. You can also load an .SRT, .VTT, or .TXT file.'
                            : 'Generate an automatic transcript or load an .SRT, .VTT, or .TXT file.'
                      }
                      action={
                        <div className="flex flex-wrap items-center justify-center gap-2.5">
                          {activeMaterial.sourceType !== 'youtube' &&
                          (activeMaterial.audioFileId || activeMaterial.serverMediaKey) ? (
                            <button
                              type="button"
                              onClick={() => void retryTranscription(activeMaterial.id)}
                              className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-accent hover:bg-accent-strong text-on-accent hover:text-white dark:hover:text-on-accent text-sm font-semibold"
                            >
                              <RefreshCw className="w-4 h-4" />
                              <span>Generate Synchronized Transcript</span>
                            </button>
                          ) : activeMaterial.sourceType !== 'youtube' &&
                            activeMaterial.sourceType !== 'tiktok' &&
                            !activeMaterial.isSample ? (
                            <label className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-accent hover:bg-accent-strong text-on-accent hover:text-white dark:hover:text-on-accent text-sm font-semibold cursor-pointer">
                              <Upload className="w-4 h-4" />
                              <span>Relink Video &amp; Generate</span>
                              <input
                                type="file"
                                accept="audio/*,video/mp4,video/webm,video/quicktime,video/x-m4v,video/x-matroska,.mp4,.webm,.m4v,.mov,.mkv,.mp3,.m4a,.wav,.aac,.ogg,.flac,.opus"
                                className="hidden"
                                onChange={(e) => {
                                  const f = e.target.files?.[0];
                                  if (f) void relinkMediaFile(activeMaterial.id, f);
                                  e.currentTarget.value = '';
                                }}
                              />
                            </label>
                          ) : null}

                          <button
                            type="button"
                            onClick={handleOpenSubtitlePicker}
                            className={`min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold ${
                              activeMaterial.sourceType === 'youtube'
                                ? 'bg-accent hover:bg-accent-strong text-on-accent hover:text-white dark:hover:text-on-accent'
                                : 'bg-surface-2 hover:bg-line text-text'
                            }`}
                          >
                            <FileText className="w-4 h-4" />
                            <span>Upload .SRT / .VTT / .TXT</span>
                          </button>
                        </div>
                      }
                    />
                  ) : null
                }
              />
            </>
          )}
        </div>
      </div>

      {/* Mobile Library Drawer Modal */}
      {showMobileLibrary && (
        <div
          className="fixed inset-0 z-[110] flex items-end sm:items-center justify-center bg-chrome/50 backdrop-blur-sm p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Video Library"
        >
          <div className="w-full max-w-lg max-h-[82dvh] flex flex-col rounded-2xl bg-surface border border-line shadow-2xl overflow-hidden">
            <div className="shrink-0 px-4 py-3 border-b border-line flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-text">
                  Video Library
                </h2>
                <p className="text-xs text-text-muted">
                  {materials.length} saved items (shared with Shadowing)
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowMobileLibrary(false)}
                aria-label="Close library"
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-text-muted hover:bg-surface-2"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain divide-y divide-line">
              {materials.length === 0 ? (
                <div className="p-5 text-sm text-text-muted">
                  Your library is empty.
                </div>
              ) : (
                materials.map((mat) => {
                  const isSelected = activeMaterial?.id === mat.id;
                  return (
                    <div
                      key={mat.id}
                      className={`p-4 flex items-start justify-between gap-2 ${
                        isSelected
                          ? 'bg-accent/10'
                          : 'hover:bg-surface-2'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          selectMaterial(mat);
                          setShowMobileLibrary(false);
                        }}
                        className="flex-1 min-w-0 text-left space-y-1"
                      >
                        <p
                          className={`text-sm font-semibold truncate ${
                            isSelected
                              ? 'text-accent-strong dark:text-accent'
                              : 'text-text'
                          }`}
                        >
                          {mat.title}
                        </p>
                        <p className="text-xs text-text-muted truncate">
                          {mat.sourceLabel} · {mat.level}
                          {mat.durationSeconds > 0 ? ` · ${formatTime(mat.durationSeconds)}` : ''}
                        </p>
                      </button>

                      <button
                        type="button"
                        onClick={() => setMaterialToDelete(mat)}
                        aria-label={`Delete ${mat.title}`}
                        className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-lg text-text-muted hover:text-danger shrink-0"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Import Learning Material Modal (keeps fixed player workspace intact) */}
      {showImport && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-chrome/50 backdrop-blur-sm p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Import Learning Material"
        >
          <section className="w-full max-w-2xl max-h-[88dvh] overflow-y-auto overscroll-contain rounded-2xl bg-surface border border-line p-5 sm:p-6 space-y-5 shadow-2xl">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-text">
                  Import Learning Material
                </h2>
                <p className="text-xs text-text-muted mt-0.5">
                  Uploaded media is stored locally and automatically transcribed into synced Japanese &amp; Burmese sentences.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-surface-2 border border-line">
                  {[
                    { id: 'audio' as const, label: 'Audio / Video' },
                    { id: 'youtube' as const, label: 'YouTube' },
                    { id: 'youtube-subtitle' as const, label: 'YouTube + Subtitles' },
                    { id: 'tiktok' as const, label: 'TikTok' },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setImportMode(tab.id)}
                      className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                        importMode === tab.id
                          ? 'bg-surface text-accent-strong dark:text-accent shadow-sm'
                          : 'text-text-muted hover:text-text'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setPendingFile(null);
                    if (fileInputRef.current) fileInputRef.current.value = '';
                    setShowImport(false);
                  }}
                  aria-label="Close import dialog"
                  className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-xl text-text-muted hover:bg-surface-2"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <form onSubmit={handleConfirmImport} className="space-y-4">
              {youtubeWorkflowStatus && (
                <div role="status" className={`rounded-lg border px-3 py-2 text-xs ${youtubeWorkflowStatus.stage === 'error' || youtubeWorkflowStatus.stage === 'no-subtitles' ? 'border-danger/40 bg-danger-soft text-danger' : youtubeWorkflowStatus.stage === 'partial' ? 'border-warning/40 bg-warning-soft text-warning' : 'border-accent/40 bg-accent/10 text-accent-strong dark:text-accent'}`}>
                  {youtubeWorkflowStatus.message}
                </div>
              )}
              {(importMode === 'youtube' || importMode === 'youtube-subtitle') && youtubeWorkflowTracks.length > 0 && (
                <section aria-label="YouTube subtitle preview" className="rounded-xl border-stone-700 bg-chrome/60 p-3">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-stone-100">Subtitle preview</h3>
                    <p className="text-[11px] text-stone-400">Original cues stay visible while translated batches arrive.</p>
                  </div>
                  <div className="max-h-72 space-y-3 overflow-y-auto [content-visibility:auto] [contain-intrinsic-size:auto_80px]">
                    {youtubeWorkflowTracks.map((track) => (
                      <div key={track.language}>
                        <p className="mb-1 text-[11px] font-semibold text-accent">
                          {track.language === 'ja' ? 'Japanese' : 'English'} · {track.translatedCueCount}/{track.cues.length} translated
                        </p>
                        {track.cues.map((cue) => (
                          <div key={cue.id} className="mb-2 rounded-lg bg-chrome/80 p-2 last:mb-0">
                            <p className="font-jp text-sm text-stone-100">{(track.language === 'ja' ? cue.japanese : cue.english) || cue.sourceText}</p>
                            {track.language === 'ja' && cue.hiragana && <p className="mt-1 font-jp text-xs text-accent">{cue.hiragana}</p>}
                            {cue.burmese && <p className="mt-1 font-mm text-xs text-stone-300">{cue.burmese}</p>}
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </section>
              )}
              {importMode === 'audio' ? (
                <div className="space-y-3">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="audio/*,video/mp4,video/webm,video/quicktime,video/x-m4v,video/x-matroska,.mp4,.webm,.m4v,.mov,.mkv,.mp3,.m4a,.wav,.aac,.ogg,.flac,.opus"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null;
                      // Clearing the native input allows the same file to be selected again after failure.
                      e.currentTarget.value = '';
                      setPendingFile(file);
                      if (file && !customTitle) {
                        setCustomTitle(file.name.replace(/\.[^/.]+$/, ''));
                      }
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="w-full min-h-[112px] rounded-2xl border-2 border-dashed border-line hover:border-accent bg-surface-2/60 px-4 py-6 flex flex-col items-center justify-center gap-2 transition-colors"
                  >
                    <Upload className="w-6 h-6 text-accent-strong dark:text-accent" />
                    <span className="text-sm font-semibold text-text">
                      {pendingFile
                        ? pendingFile.name
                        : 'Choose MP4, WEBM, M4V, MOV, MKV, or Audio File'}
                    </span>
                    <span className="text-xs text-text-muted">
                      {pendingFile
                        ? `${formatBytes(pendingFile.size)} · Streams directly for FFmpeg extraction & chunked transcription`
                        : 'Supports large multi-hundred MB videos · Auto-extracts audio, chunks & translates to Burmese'}
                    </span>
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <label className="block space-y-1.5">
                    <span className="text-xs font-medium text-text">
                      {importMode !== 'tiktok' ? 'Paste YouTube URL' : 'Paste TikTok Video URL'}
                    </span>
                    <div className="relative">
                      <Link2 className="w-4 h-4 text-text-muted absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="url"
                        required
                        value={linkInput}
                        onChange={(e) => {
                          setLinkInput(e.target.value);
                          setYoutubeMetadata(null);
                          setSubtitleValidationError(null);
                        }}
                        placeholder={
                          importMode !== 'tiktok'
                            ? 'https://www.youtube.com/watch?v=...'
                            : 'https://www.tiktok.com/@creator/video/1234567890'
                        }
                        className="w-full h-11 pl-10 pr-4 rounded-xl bg-surface-2 border border-line text-sm focus:outline-none focus:ring-2 focus:ring-accent"
                      />
                    </div>
                  </label>
                  <p className="text-xs text-text-muted flex items-start gap-1.5">
                    <Info className="w-3.5 h-3.5 mt-0.5 shrink-0 text-accent-strong dark:text-accent" />
                    <span>
                      {importMode !== 'tiktok'
                        ? 'Supports youtube.com/watch?v=, youtu.be/, and youtube.com/shorts/. Uses the official YouTube Player API—upload .SRT, .VTT, or .TXT transcripts after importing.'
                        : 'Uses the official TikTok embed player. Audio files are never downloaded or extracted from external platforms.'}
                    </span>
                  </p>
                </div>
              )}

              {importMode === 'youtube-subtitle' && <div className="space-y-3 rounded-xl border-line p-3">
                <button type="button" disabled={!linkInput.trim() || isImporting} onClick={() => void handleCheckYoutubeMetadata()} className="rounded-lg bg-surface-2 px-3 py-2 text-xs font-semibold text-text hover:bg-line disabled:opacity-50">{isImporting ? 'Checking video…' : 'Check video metadata'}</button>
                {youtubeMetadata && <div className="flex flex-col gap-3 rounded-lg bg-accent/10 p-3 text-xs sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><p className="font-semibold">{youtubeMetadata.title || 'YouTube video'}</p><p className="break-all text-text-muted">{youtubeMetadata.canonicalUrl}</p><p className="text-text-muted">ID {youtubeMetadata.videoId}. Metadata does not confirm captions are available.</p></div><button type="button" disabled={isImporting} onClick={() => void handleImportYoutubeVideo()} className="min-h-11 shrink-0 rounded-lg bg-success px-4 py-2 text-sm font-semibold text-white dark:text-stone-950 disabled:opacity-50">{isImporting ? 'Working…' : 'Extract & Translate'}</button></div>}
                {subtitleValidationError && <p role="alert" className="text-xs text-danger">{subtitleValidationError}</p>}
                <div className="flex flex-wrap items-end gap-3">
                  <label className="min-w-40 flex-1 space-y-1 text-xs"><span>Subtitle source language</span><select aria-label="Subtitle source language" value={subtitleLanguage} onChange={(event) => handleSubtitleLanguageChange(event.target.value as SubtitleSourceLanguage)} className="w-full rounded-lg border-stone-600 bg-chrome px-3 py-2 text-stone-100"><option value="ja">Japanese</option><option value="en">English</option></select></label>
                  <button type="button" onClick={() => youtubeSubtitleInputRef.current?.click()} className="rounded-lg border-line px-3 py-2 text-xs">Upload SRT / VTT / timestamped TXT</button>
                  <input ref={youtubeSubtitleInputRef} type="file" accept=".srt,.vtt,.txt" className="hidden" onChange={async (event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (!file) return; setSubtitleValidationError(null); if (!/\.(srt|vtt|txt)$/i.test(file.name)) { setSubtitleValidationError('Unsupported format. Choose SRT, VTT, or timestamped TXT.'); return; } if (file.size > 2 * 1024 * 1024) { setSubtitleValidationError('Subtitle file exceeds the 2 MB limit.'); return; } try { const content = await file.text(); if (!content.trim()) throw new Error('Subtitle file is empty.'); setSubtitleText(content); setSubtitleFileName(file.name); loadSubtitlePreview(content, file.name, subtitleLanguage); } catch (error) { setSubtitleValidationError(error instanceof Error ? error.message : 'Could not read subtitle file.'); } }} />
                </div>
                <textarea aria-label="Paste timestamped subtitle text" value={subtitleText} onChange={(event) => { const content = event.target.value; setSubtitleText(content); setSubtitleFileName('pasted.txt'); setSubtitleValidationError(null); loadSubtitlePreview(content, 'pasted.txt', subtitleLanguage); }} placeholder="Paste timestamped SRT or VTT content…" className="min-h-28 w-full rounded-lg border-stone-700 bg-chrome p-3 font-mono text-xs text-stone-100" />
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs"><span>{subtitleCues.length} cues · {subtitleFileName} · edits are retained while exporting</span><button type="button" onClick={addSubtitleCue} className="rounded-lg border-accent/40 px-3 py-2 font-semibold text-accent-strong dark:text-accent">Add cue</button></div>
                <div className="max-h-[32rem] space-y-3 overflow-auto rounded-lg border-line p-3">
                  {subtitleCues.map((cue, index) => <div key={cue.id} className="space-y-2 rounded-lg border-line p-3">
                    <div className="flex items-center justify-between gap-2"><p className="text-xs font-semibold">Cue {index + 1}</p><button type="button" aria-label={`Delete cue ${index + 1}`} onClick={() => setSubtitleCues((current) => current.filter((item) => item.id !== cue.id))} className="rounded-md border-danger/40 px-2 py-1 text-xs text-danger">Delete cue</button></div>
                    <div className="grid grid-cols-2 gap-2"><label className="space-y-1 text-xs">Start (seconds)<input aria-label={`Cue ${index + 1} start time`} type="number" min="0" step="0.001" value={cue.startTime} onChange={(event) => updateSubtitleCue(cue.id, { startTime: event.target.value })} className="w-full rounded-md border-stone-700 bg-chrome p-2 text-stone-100" /></label><label className="space-y-1 text-xs">End (seconds)<input aria-label={`Cue ${index + 1} end time`} type="number" min="0" step="0.001" value={cue.endTime} onChange={(event) => updateSubtitleCue(cue.id, { endTime: event.target.value })} className="w-full rounded-md border-stone-700 bg-chrome p-2 text-stone-100" /></label></div>
                    <label className="block space-y-1 text-xs">{subtitleLanguage === 'ja' ? 'Japanese subtitle text' : 'English subtitle text'}<textarea aria-label={`Cue ${index + 1} subtitle text`} value={subtitleLanguage === 'ja' ? cue.japanese : cue.english} onChange={(event) => updateSubtitleCue(cue.id, subtitleLanguage === 'ja' ? { japanese: event.target.value } : { english: event.target.value })} className="min-h-16 w-full rounded-md border-stone-700 bg-chrome p-2 text-stone-100 text-sm" /></label>
                    {cue.hiragana && <p className="font-jp text-xs text-accent-strong dark:text-accent">Hiragana: {cue.hiragana}</p>}
                    <label className="block space-y-1 text-xs">Burmese (optional; no translation is generated)<textarea aria-label={`Cue ${index + 1} Burmese text`} value={cue.burmese} onChange={(event) => updateSubtitleCue(cue.id, { burmese: event.target.value })} className="min-h-14 w-full rounded-md border-stone-700 bg-chrome p-2 text-stone-100 text-sm" /></label>
                  </div>)}
                  {!subtitleCues.length && <p className="text-xs text-text-muted">No cues parsed yet. Paste or upload timestamped subtitles, or add a cue.</p>}
                </div>
                {subtitleValidationErrors.length > 0 && <ul role="alert" className="space-y-1 rounded-lg border border-danger/40 bg-danger-soft p-3 text-xs text-danger">{subtitleValidationErrors.map((error, index) => <li key={`${error.cueId ?? 'general'}-${index}`}>{error.cueId ? `${subtitleCues.findIndex((cue) => cue.id === error.cueId) + 1}. ` : ''}{error.message}</li>)}</ul>}
                <div className="space-y-2 rounded-lg border-line p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2"><label className="flex items-center gap-2 text-xs">Export preview<select aria-label="Subtitle export format" value={subtitleExportFormat} onChange={(event) => setSubtitleExportFormat(event.target.value as 'srt' | 'vtt')} className="rounded-md border-stone-600 bg-chrome px-2 py-1 text-stone-100"><option value="srt">SRT</option><option value="vtt">VTT</option></select></label><button type="button" disabled={!subtitleExportText} onClick={() => handleDownloadSubtitleExport(subtitleExportFormat)} className="rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-on-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent disabled:opacity-50">Download {subtitleExportFormat.toUpperCase()}</button></div>
                  <pre aria-label={`${subtitleExportFormat.toUpperCase()} subtitle export preview`} className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-chrome p-3 text-xs text-stone-100">{subtitleExportText || 'Fix cue validation errors to preview and export subtitles.'}</pre>
                </div>
              </div>}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <label className="sm:col-span-2 block space-y-1.5">
                  <span className="text-xs font-medium text-text">
                    Content Title
                  </span>
                  <input
                    type="text"
                    value={customTitle}
                    onChange={(e) => setCustomTitle(e.target.value)}
                    placeholder="e.g., NHK Easy News · Morning Commute"
                    className="w-full h-11 px-3.5 rounded-xl bg-surface-2 border border-line text-sm focus:outline-none focus:ring-2 focus:ring-accent"
                  />
                </label>

                <label className="block space-y-1.5">
                  <span className="text-xs font-medium text-text">
                    JLPT Level
                  </span>
                  <select
                    value={importLevel}
                    onChange={(e) => setImportLevel(e.target.value as JLPTLevel)}
                    className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm focus:outline-none focus:ring-2 focus:ring-accent"
                  >
                    {JLPT_LEVELS.map((lvl) => (
                      <option key={lvl} value={lvl}>
                        JLPT {lvl}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="flex items-center justify-end gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setPendingFile(null);
                    if (fileInputRef.current) fileInputRef.current.value = '';
                    setShowImport(false);
                  }}
                  className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium bg-surface-2 text-text"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isImporting || (importMode === 'youtube-subtitle' && (!youtubeMetadata || !subtitleCues.length || subtitleValidationErrors.length > 0))}
                  className="min-h-[44px] px-5 py-2 rounded-xl text-sm font-semibold bg-accent hover:bg-accent-strong disabled:opacity-60 text-on-accent hover:text-white dark:hover:text-on-accent"
                >
                  {isImporting ? 'Working…' : importMode === 'youtube-subtitle' ? 'Confirm & Import Transcript' : importMode === 'youtube' ? 'Extract & Translate' : 'Import & Transcribe'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}

      {/* Save Vocabulary Modal from Sentence */}
      {vocabModalSentence && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-chrome/50 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSaveVocabSubmit}
            className="w-full max-w-md rounded-2xl bg-surface border border-line p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-text">
                Save Word to Vocabulary Studio
              </h3>
              <button
                type="button"
                onClick={() => setVocabModalSentence(null)}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-text-muted"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-xl bg-surface-2 p-3 text-xs space-y-2">
              <div className="space-y-1">
                <p className="font-jp font-semibold text-text">
                  {vocabModalSentence.japanese}
                </p>
                <p className="font-mm text-text-muted">
                  {vocabModalSentence.burmese}
                </p>
              </div>
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-line">
                <span className="text-[11px] text-text-muted">
                  Auto-fill word details with AI
                </span>
                <button
                  type="button"
                  disabled={isExtractingVocab}
                  onClick={() => void handleExtractVocabSuggestions()}
                  className="min-h-[32px] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-accent/10 hover:bg-accent/20 text-accent-strong dark:text-accent text-xs font-semibold disabled:opacity-60 whitespace-nowrap"
                >
                  {isExtractingVocab ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  <span>{isExtractingVocab ? 'Extracting...' : 'AI Extract Words'}</span>
                </button>
              </div>

              {extractVocabError && (
                <p className="text-[11px] text-danger">{extractVocabError}</p>
              )}

              {extractedVocab.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {extractedVocab.map((item, idx) => (
                    <button
                      key={`${item.word}_${idx}`}
                      type="button"
                      onClick={() => {
                        setVocabWord(item.word);
                        setVocabHiragana(item.hiragana);
                        setVocabRomaji(item.romaji);
                        setVocabBurmese(item.burmeseMeaning);
                        setVocabLevel(item.jlptLevel);
                      }}
                      className={`min-h-[32px] px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors ${
                        vocabWord === item.word
                          ? 'bg-accent text-on-accent border-accent'
                          : 'bg-surface border-line text-text hover:border-accent'
                      }`}
                    >
                      <span className="font-jp">{item.word}</span>
                      {item.hiragana && item.hiragana !== item.word ? (
                        <span className="opacity-80 ml-1">({item.hiragana})</span>
                      ) : null}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-3">
                <label className="col-span-2 block space-y-1">
                  <span className="text-xs font-medium text-text-muted">
                    Japanese Word / Kanji *
                  </span>
                  <input
                    type="text"
                    required
                    value={vocabWord}
                    onChange={(e) => setVocabWord(e.target.value)}
                    placeholder="Enter word"
                    className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm font-jp"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-xs font-medium text-text-muted">
                    JLPT
                  </span>
                  <select
                    value={vocabLevel}
                    onChange={(e) => setVocabLevel(e.target.value as JLPTLevel)}
                    className="w-full h-11 px-2.5 rounded-xl bg-surface-2 border border-line text-sm"
                  >
                    {JLPT_LEVELS.map((lvl) => (
                      <option key={lvl} value={lvl}>
                        {lvl}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-text-muted">
                    Hiragana
                  </span>
                  <input
                    type="text"
                    value={vocabHiragana}
                    onChange={(e) => setVocabHiragana(e.target.value)}
                    placeholder="ひらがな"
                    className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm font-jp"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-text-muted">
                    Romaji
                  </span>
                  <input
                    type="text"
                    value={vocabRomaji}
                    onChange={(e) => setVocabRomaji(e.target.value)}
                    placeholder="romaji"
                    className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-text-muted">
                  Burmese Meaning *
                </span>
                <input
                  type="text"
                  required
                  value={vocabBurmese}
                  onChange={(e) => setVocabBurmese(e.target.value)}
                  className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm font-mm"
                />
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setVocabModalSentence(null)}
                className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium bg-surface-2"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="min-h-[44px] px-5 py-2 rounded-xl text-sm font-semibold bg-accent text-on-accent"
              >
                Save Word
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(materialToDelete)}
        title="Remove learning material?"
        description={`"${materialToDelete?.title ?? ''}" and any attached local audio file will be deleted from this device.`}
        confirmLabel="Remove"
        destructive
        onCancel={() => setMaterialToDelete(null)}
        onConfirm={() => {
          if (materialToDelete) {
            void deleteMaterial(materialToDelete.id);
          }
          setMaterialToDelete(null);
        }}
      />
      <ConfirmDialog
        open={showWhisperReplaceConfirm}
        title="Replace existing transcript?"
        description="A transcript is already saved for this material. Continuing will replace its Japanese cue text and timestamps with the locally generated SRT. Existing matching Burmese and Hiragana fields are retained where the importer can match the cues."
        confirmLabel="Replace transcript"
        onCancel={() => setShowWhisperReplaceConfirm(false)}
        onConfirm={() => void saveWhisperTranscript(true)}
      />
    </div>
  );
}
