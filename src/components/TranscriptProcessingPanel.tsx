import {
  AlertCircle,
  CheckCircle2,
  FileText,
  FolderUp,
  Loader2,
  RefreshCw,
  Square,
  Terminal,
} from 'lucide-react';
import { useEffect, useRef } from 'react';
import { LearningMaterial, TranscriptProcessingStage } from '../types';
import { formatTime } from '../utils/format';

export function isMaterialProcessing(status?: TranscriptProcessingStage): boolean {
  return (
    status === 'initializing' ||
    status === 'loading_video' ||
    status === 'validating' ||
    status === 'connecting' ||
    status === 'analyzing' ||
    status === 'importing_video' ||
    status === 'extracting_audio' ||
    status === 'processing_audio' ||
    status === 'splitting_audio' ||
    status === 'transcribing_japanese' ||
    status === 'translating_burmese' ||
    status === 'merging_transcript' ||
    status === 'synchronizing_timestamps' ||
    status === 'saving_transcript' ||
    status === 'saving_material' ||
    status === 'uploading' ||
    status === 'extracting' ||
    status === 'transcribing' ||
    status === 'romanizing' ||
    status === 'translating' ||
    status === 'saving' ||
    status === 'synchronizing'
  );
}

interface StageDef {
  id: string;
  label: string;
  matches: TranscriptProcessingStage[];
}

const VIDEO_PIPELINE_STAGES: StageDef[] = [
  { id: 'init', label: 'Initializing', matches: ['initializing'] },
  { id: 'load', label: 'Loading Video', matches: ['loading_video', 'importing_video'] },
  { id: 'extract', label: 'Extracting Audio', matches: ['extracting_audio'] },
  { id: 'process', label: 'Processing Audio', matches: ['processing_audio', 'splitting_audio'] },
  { id: 'transcribe', label: 'Transcribing Chunk', matches: ['transcribing_japanese'] },
  { id: 'translate', label: 'Translating', matches: ['translating_burmese'] },
  {
    id: 'sync',
    label: 'Synchronizing Timestamps',
    matches: ['synchronizing_timestamps', 'merging_transcript'],
  },
  { id: 'save', label: 'Saving Transcript', matches: ['saving_transcript', 'saving_material'] },
  { id: 'done', label: 'Completed', matches: ['completed'] },
];

const SHORT_AUDIO_STAGES: StageDef[] = [
  { id: 'init', label: 'Initializing', matches: ['initializing'] },
  { id: 'upload', label: 'Loading Audio', matches: ['uploading', 'loading_video'] },
  { id: 'extract', label: 'Extracting Audio', matches: ['extracting'] },
  { id: 'transcribe', label: 'Transcribing', matches: ['transcribing'] },
  { id: 'translate', label: 'Translating', matches: ['translating'] },
  { id: 'sync', label: 'Synchronizing Timestamps', matches: ['synchronizing'] },
  { id: 'save', label: 'Saving Transcript', matches: ['saving_transcript'] },
  { id: 'done', label: 'Completed', matches: ['completed'] },
];

interface TranscriptProcessingPanelProps {
  material: LearningMaterial;
  hasTranscript: boolean;
  onRetry: (options?: { retryFailedOnly?: boolean }) => void;
  onCancel: () => void;
  onRelinkFile?: (file: File) => void;
  onUploadSubtitle?: () => void;
}

export function TranscriptProcessingPanel({
  material,
  hasTranscript,
  onRetry,
  onCancel,
  onRelinkFile,
  onUploadSubtitle,
}: TranscriptProcessingPanelProps) {
  const relinkInputRef = useRef<HTMLInputElement | null>(null);
  const logsContainerRef = useRef<HTMLDivElement | null>(null);

  const isProcessing = isMaterialProcessing(material.transcriptStatus);
  const isFailed = material.transcriptStatus === 'failed';
  const isCancelled = material.transcriptStatus === 'cancelled';

  const isVideoPipeline = Boolean(
    material.sourceType === 'video-file' ||
      (material.fileSizeBytes ?? 0) > 10 * 1024 * 1024 ||
      material.transcriptionJobId ||
      material.chunks?.length ||
      material.transcriptStatus === 'loading_video' ||
      material.transcriptStatus === 'importing_video' ||
      material.transcriptStatus === 'extracting_audio' ||
      material.transcriptStatus === 'processing_audio' ||
      material.transcriptStatus === 'splitting_audio' ||
      material.transcriptStatus === 'transcribing_japanese' ||
      material.transcriptStatus === 'translating_burmese' ||
      material.transcriptStatus === 'merging_transcript' ||
      material.transcriptStatus === 'synchronizing_timestamps' ||
      material.transcriptStatus === 'saving_material'
  );

  const steps = isVideoPipeline ? VIDEO_PIPELINE_STAGES : SHORT_AUDIO_STAGES;

  const currentIdx = steps.findIndex(
    (step) => material.transcriptStatus && step.matches.includes(material.transcriptStatus)
  );

  const logs = material.processingLogs ?? [];
  useEffect(() => {
    const box = logsContainerRef.current;
    if (isProcessing && box) {
      box.scrollTop = box.scrollHeight;
    }
  }, [logs.length, isProcessing]);

  const hasCompletedChunks = Boolean(material.chunks?.some((c) => c.status === 'completed'));
  const hasIncompleteChunks = Boolean(
    material.chunks?.some((c) => c.status !== 'completed')
  );

  if (!isProcessing && !isFailed && !isCancelled) {
    return null;
  }

  return (
    <div className="space-y-3">
      {onRelinkFile && (
        <input
          ref={relinkInputRef}
          type="file"
          accept="audio/*,video/mp4,video/webm,video/quicktime,video/x-m4v,video/x-matroska,.mp4,.webm,.m4v,.mov,.mkv,.mp3,.m4a,.wav,.aac,.ogg,.flac,.opus"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              onRelinkFile(file);
            }
            e.currentTarget.value = '';
          }}
        />
      )}

      {isProcessing && (
        <section className="rounded-2xl bg-surface border border-accent/30 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <Loader2 className="w-5 h-5 text-accent-strong dark:text-accent animate-spin shrink-0" />
              <div className="min-w-0">
                <p className="text-sm font-semibold text-text">
                  {material.sourceType === 'youtube'
                    ? 'Translating Imported Transcript'
                    : isVideoPipeline
                      ? 'Video Audio Extraction & Chunked Transcription Pipeline'
                      : 'Generating Synchronized Transcript & Burmese Translation'}
                </p>
                <p className="text-xs text-text-muted mt-0.5">
                  {material.transcriptStatusMessage || 'Processing...'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {material.chunkProgress && material.chunkProgress.total > 0 && (
                <span className="text-xs font-mono-tabular font-semibold px-3 py-1 rounded-lg bg-accent/10 text-accent-strong dark:text-accent">
                  Chunk {material.chunkProgress.current}/{material.chunkProgress.total} ·{' '}
                  {material.chunkProgress.completed} done
                </span>
              )}
              <button
                type="button"
                onClick={onCancel}
                className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-danger-soft hover:bg-danger/10 border border-danger/40 text-danger text-xs font-semibold transition-colors"
              >
                <Square className="w-3 h-3 fill-current" />
                <span>Cancel</span>
              </button>
            </div>
          </div>

          {typeof material.processingPercent === 'number' &&
            (material.transcriptStatus === 'loading_video' ||
              material.transcriptStatus === 'importing_video' ||
              material.transcriptStatus === 'extracting_audio') && (
              <div className="space-y-1">
                <div className="h-2 rounded-full bg-surface-2 overflow-hidden">
                  <div
                    className="h-full bg-accent transition-all duration-200"
                    style={{ width: `${Math.max(2, material.processingPercent)}%` }}
                  />
                </div>
                <p className="text-[11px] font-mono-tabular text-text-muted text-right">
                  {material.processingPercent}%
                </p>
              </div>
            )}

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-9 gap-2">
            {steps.map((step, idx) => {
              const done = currentIdx > idx;
              const current = currentIdx === idx;
              const dynamicLabel =
                step.id === 'transcribe' &&
                material.chunkProgress &&
                material.chunkProgress.total > 0
                  ? `Transcribing Chunk ${material.chunkProgress.current}/${material.chunkProgress.total}`
                  : step.label;
              return (
                <div key={step.id} className="space-y-1.5">
                  <div
                    className={`h-1.5 rounded-full transition-colors ${
                      done
                        ? 'bg-success'
                        : current
                          ? 'bg-accent'
                          : 'bg-surface-2'
                    }`}
                  />
                  <p
                    className={`text-[11px] truncate ${
                      current
                        ? 'font-semibold text-accent-strong dark:text-accent'
                        : done
                          ? 'font-medium text-success'
                          : 'text-text-muted'
                    }`}
                    title={dynamicLabel}
                  >
                    {dynamicLabel}
                  </p>
                </div>
              );
            })}
          </div>

          {material.chunks && material.chunks.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-2 border-t border-line">
              {material.chunks.map((c) => (
                <span
                  key={c.index}
                  className={`text-[11px] font-mono-tabular px-2 py-0.5 rounded-md border ${
                    c.status === 'completed'
                      ? 'bg-success-soft border-success/40 text-success'
                      : c.status === 'processing'
                        ? 'bg-accent/10 border-accent/40 text-accent-strong dark:text-accent'
                        : c.status === 'failed'
                          ? 'bg-danger-soft border-danger/40 text-danger'
                          : 'bg-surface-2 border-line text-text-muted'
                  }`}
                >
                  #{c.index + 1} {formatTime(c.startOffset)}–{formatTime(c.endOffset)} · {c.status}
                </span>
              ))}
            </div>
          )}

          {logs.length > 0 && (
            <div className="rounded-xl bg-chrome text-stone-200 border border-stone-800 p-3 space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-accent">
                <Terminal className="w-3.5 h-3.5" />
                <span>Processing Logs</span>
              </div>
              <div
                ref={logsContainerRef}
                className="max-h-36 overflow-y-auto space-y-1 font-mono-tabular text-[11px] leading-relaxed text-stone-300 pr-1"
              >
                {logs.map((line, idx) => (
                  <div key={`${idx}_${line.slice(0, 12)}`}>{line}</div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {(isFailed || isCancelled) && !hasTranscript && (
        <section
          className={`rounded-2xl border p-5 space-y-4 ${
            isCancelled
              ? 'bg-warning-soft/80 border-warning/40'
              : 'bg-danger-soft/80 border-danger/40'
          }`}
        >
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              {isCancelled ? (
                <CheckCircle2 className="w-5 h-5 text-warning shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-5 h-5 text-danger shrink-0 mt-0.5" />
              )}
              <div className="space-y-1">
                <p
                  className={`text-sm font-semibold ${
                    isCancelled
                      ? 'text-warning'
                      : 'text-danger'
                  }`}
                >
                  {isCancelled
                    ? 'Transcription cancelled'
                    : material.sourceType === 'youtube'
                      ? 'Transcript import failed'
                      : 'Automatic transcription paused or failed'}
                </p>
                <p
                  className={`text-xs leading-relaxed ${
                    isCancelled
                      ? 'text-warning'
                      : 'text-danger'
                  }`}
                >
                  {isCancelled
                    ? 'You can resume from completed chunks or run a full retry anytime.'
                    : material.transcriptError || 'An error occurred while processing this media.'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0 self-start">
              {material.sourceType !== 'youtube' &&
                hasCompletedChunks &&
                hasIncompleteChunks && (
                  <button
                    type="button"
                    onClick={() => onRetry({ retryFailedOnly: true })}
                    className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent text-on-accent text-xs font-semibold whitespace-nowrap"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{isCancelled ? 'Resume Remaining Chunks' : 'Retry Failed Chunks'}</span>
                  </button>
                )}

              {material.sourceType !== 'youtube' && (
                <button
                  type="button"
                  onClick={() => onRetry()}
                  className={`min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold whitespace-nowrap ${
                    isCancelled
                      ? 'bg-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent text-on-accent'
                      : 'bg-danger text-white dark:text-base hover:opacity-90'
                  }`}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{hasCompletedChunks ? 'Full Retry' : 'Retry'}</span>
                </button>
              )}

              {material.sourceType !== 'youtube' && onRelinkFile && (
                <button
                  type="button"
                  onClick={() => relinkInputRef.current?.click()}
                  className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-surface border border-line text-xs font-semibold text-text hover:border-accent whitespace-nowrap"
                >
                  <FolderUp className="w-3.5 h-3.5 text-accent-strong" />
                  <span>Relink Original Video</span>
                </button>
              )}
            </div>
          </div>

          {material.chunks && material.chunks.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-2 border-t border-line">
              {material.chunks.map((c) => (
                <span
                  key={c.index}
                  className={`text-[11px] font-mono-tabular px-2 py-0.5 rounded-md border ${
                    c.status === 'completed'
                      ? 'bg-success-soft border-success/40 text-success'
                      : c.status === 'failed'
                        ? 'bg-danger-soft border-danger/40 text-danger'
                        : 'bg-surface/70 border-line text-text-muted'
                  }`}
                >
                  Chunk #{c.index + 1} ({formatTime(c.startOffset)}–{formatTime(c.endOffset)}):{' '}
                  {c.status}
                </span>
              ))}
            </div>
          )}

          {logs.length > 0 && (
            <div className="rounded-xl bg-chrome text-stone-200 border border-stone-800 p-3 space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-accent">
                <Terminal className="w-3.5 h-3.5" />
                <span>Execution Log</span>
              </div>
              <div className="max-h-32 overflow-y-auto space-y-1 font-mono-tabular text-[11px] leading-relaxed text-stone-300 pr-1">
                {logs.map((line, idx) => (
                  <div key={`${idx}_${line.slice(0, 12)}`}>{line}</div>
                ))}
              </div>
            </div>
          )}

          {material.sourceType === 'youtube' && onUploadSubtitle && (
            <div className="pt-3 border-t border-danger/40 flex flex-wrap items-center gap-2.5">
              <span className="text-xs font-medium text-danger mr-1">
                Import transcript manually (YouTube player remains active):
              </span>
              <button
                type="button"
                onClick={onUploadSubtitle}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-surface border border-danger/40 text-xs font-semibold text-text hover:border-accent"
              >
                <FileText className="w-3.5 h-3.5 text-accent-strong" />
                <span>Upload .SRT / .VTT / .TXT</span>
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
