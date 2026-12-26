import { Loader2 } from 'lucide-react';

interface GeminiProcessButtonProps {
  disabled: boolean;
  isProcessing: boolean;
  onClick: () => void;
}

export function GeminiProcessButton({
  disabled,
  isProcessing,
  onClick,
}: GeminiProcessButtonProps) {
  return (
    <button
      type="button"
      data-testid="process-with-gemini"
      disabled={disabled}
      aria-busy={isProcessing}
      onClick={onClick}
      className={`rounded-lg border-stone-700 px-3 py-1 text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed ${isProcessing ? 'bg-chrome-2 text-text-muted' : 'bg-accent hover:bg-accent-strong text-on-accent'}`}
    >
      {isProcessing ? (
        <>
          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          <span>Processing with Gemini...</span>
        </>
      ) : (
        <span>Process with Gemini</span>
      )}
    </button>
  );
}
