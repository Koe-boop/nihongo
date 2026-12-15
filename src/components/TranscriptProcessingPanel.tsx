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
        <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-[#2563EB]/30 dark:border-[#38BDF8]/30 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <Loader2 className="w-5 h-5 text-[#2563EB] dark:text-[#38BDF8] animate-spin shrink-0" />
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[#172033] dark:text-slate-100">
                  {material.sourceType === 'youtube'
                    ? 'Translating Imported Transcript'
                    : isVideoPipeline
                      ? 'Video Audio Extraction & Chunked Transcription Pipeline'
                      : 'Generating Synchronized Transcript & Burmese Translation'}
                </p>
                <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                  {material.transcriptStatusMessage || 'Processing...'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {material.chunkProgress && material.chunkProgress.total > 0 && (
                <span className="text-xs font-mono-tabular font-semibold px-3 py-1 rounded-lg bg-[#2563EB]/10 dark:bg-[#38BDF8]/15 text-[#2563EB] dark:text-[#38BDF8]">
                  Chunk {material.chunkProgress.current}/{material.chunkProgress.total} ·{' '}
                  {material.chunkProgress.completed} done
                </span>
              )}
              <button
                type="button"
                onClick={onCancel}
                className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-red-50 dark:bg-red-950/40 hover:bg-red-100 dark:hover:bg-red-950/70 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-xs font-semibold transition-colors"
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
                <div className="h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                  <div
                    className="h-full bg-[#2563EB] dark:bg-[#38BDF8] transition-all duration-200"
                    style={{ width: `${Math.max(2, material.processingPercent)}%` }}
                  />
                </div>
                <p className="text-[11px] font-mono-tabular text-[#64748B] dark:text-slate-400 text-right">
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
                        ? 'bg-[#16A34A]'
                        : current
                          ? 'bg-[#2563EB] dark:bg-[#38BDF8]'
                          : 'bg-slate-200 dark:bg-slate-800'
                    }`}
                  />
                  <p
                    className={`text-[11px] truncate ${
                      current
                        ? 'font-semibold text-[#2563EB] dark:text-[#38BDF8]'
                        : done
                          ? 'font-medium text-[#16A34A] dark:text-emerald-400'
                          : 'text-[#64748B] dark:text-slate-500'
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
            <div className="flex flex-wrap gap-1.5 pt-2 border-t border-slate-100 dark:border-slate-800/80">
              {material.chunks.map((c) => (
                <span
                  key={c.index}
                  className={`text-[11px] font-mono-tabular px-2 py-0.5 rounded-md border ${
                    c.status === 'completed'
                      ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                      : c.status === 'processing'
                        ? 'bg-blue-50 dark:bg-blue-950/30 border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300'
                        : c.status === 'failed'
                          ? 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
                          : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-[#64748B] dark:text-slate-400'
                  }`}
                >
                  #{c.index + 1} {formatTime(c.startOffset)}–{formatTime(c.endOffset)} · {c.status}
                </span>
              ))}
            </div>
          )}

          {logs.length > 0 && (
            <div className="rounded-xl bg-slate-950 text-slate-200 border border-slate-800 p-3 space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-sky-400">
                <Terminal className="w-3.5 h-3.5" />
                <span>Processing Logs</span>
              </div>
              <div
                ref={logsContainerRef}
                className="max-h-36 overflow-y-auto space-y-1 font-mono-tabular text-[11px] leading-relaxed text-slate-300 pr-1"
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
              ? 'bg-amber-50/80 dark:bg-amber-950/30 border-amber-200 dark:border-amber-900'
              : 'bg-red-50/80 dark:bg-red-950/30 border-red-200 dark:border-red-900'
          }`}
        >
          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              {isCancelled ? (
                <CheckCircle2 className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
              )}
              <div className="space-y-1">
                <p
                  className={`text-sm font-semibold ${
                    isCancelled
                      ? 'text-amber-950 dark:text-amber-200'
                      : 'text-red-900 dark:text-red-200'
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
                      ? 'text-amber-800 dark:text-amber-300'
                      : 'text-red-700 dark:text-red-300'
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
                    className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-semibold whitespace-nowrap"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>{isCancelled ? 'Resume Remaining Chunks' : 'Retry Failed Chunks'}</span>
                  </button>
                )}

              {material.sourceType !== 'youtube' && (
                <button
                  type="button"
                  onClick={() => onRetry()}
                  className={`min-h-[42px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-white text-xs font-semibold whitespace-nowrap ${
                    isCancelled
                      ? 'bg-[#2563EB] hover:bg-[#1D4ED8]'
                      : 'bg-red-600 hover:bg-red-700'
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
                  className="min-h-[42px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-semibold text-[#172033] dark:text-slate-100 hover:border-[#2563EB] whitespace-nowrap"
                >
                  <FolderUp className="w-3.5 h-3.5 text-[#2563EB]" />
                  <span>Relink Original Video</span>
                </button>
              )}
            </div>
          </div>

          {material.chunks && material.chunks.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pt-2 border-t border-slate-200/70 dark:border-slate-800/70">
              {material.chunks.map((c) => (
                <span
                  key={c.index}
                  className={`text-[11px] font-mono-tabular px-2 py-0.5 rounded-md border ${
                    c.status === 'completed'
                      ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                      : c.status === 'failed'
                        ? 'bg-red-100/70 dark:bg-red-950/60 border-red-300 dark:border-red-800 text-red-800 dark:text-red-200'
                        : 'bg-white/70 dark:bg-slate-900/70 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  Chunk #{c.index + 1} ({formatTime(c.startOffset)}–{formatTime(c.endOffset)}):{' '}
                  {c.status}
                </span>
              ))}
            </div>
          )}

          {logs.length > 0 && (
            <div className="rounded-xl bg-slate-950 text-slate-200 border border-slate-800 p-3 space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-sky-400">
                <Terminal className="w-3.5 h-3.5" />
                <span>Execution Log</span>
              </div>
              <div className="max-h-32 overflow-y-auto space-y-1 font-mono-tabular text-[11px] leading-relaxed text-slate-300 pr-1">
                {logs.map((line, idx) => (
                  <div key={`${idx}_${line.slice(0, 12)}`}>{line}</div>
                ))}
              </div>
            </div>
          )}

          {material.sourceType === 'youtube' && onUploadSubtitle && (
            <div className="pt-3 border-t border-red-200/80 dark:border-red-900/60 flex flex-wrap items-center gap-2.5">
              <span className="text-xs font-medium text-red-900 dark:text-red-200 mr-1">
                Import transcript manually (YouTube player remains active):
              </span>
              <button
                type="button"
                onClick={onUploadSubtitle}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-red-300 dark:border-red-800 text-xs font-semibold text-[#172033] dark:text-slate-100 hover:border-[#2563EB]"
              >
                <FileText className="w-3.5 h-3.5 text-[#2563EB]" />
                <span>Upload .SRT / .VTT / .TXT</span>
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
