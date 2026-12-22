import { Mic, Repeat } from 'lucide-react';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { ShadowingStudio } from '../shadowing/ShadowingStudio';
import { SpeakingStudio } from '../speaking/SpeakingStudio';

export function PracticeHub() {
  const { practiceMode, setPracticeMode } = useNihongoStore();

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-text">
            {practiceMode === 'speaking' ? 'Speaking Studio' : 'Shadowing Studio'}
          </h1>
          <p className="mt-1 text-sm text-text-muted">
            {practiceMode === 'speaking'
              ? 'Record your Japanese pronunciation, review speech recognition, and save takes.'
              : 'Shadow native phrasing with sentence loops, speed shifts, and voice comparison.'}
          </p>
        </div>

        {/* Segmented Practice Mode Switcher */}
        <div className="inline-flex items-center gap-1 p-1 rounded-2xl bg-surface border border-line self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setPracticeMode('speaking')}
            className={`min-h-[40px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-colors whitespace-nowrap ${
              practiceMode === 'speaking'
                ? 'bg-accent text-on-accent shadow-sm'
                : 'text-text-muted hover:text-text'
            }`}
          >
            <Mic className="w-4 h-4" />
            <span>Speaking</span>
          </button>
          <button
            type="button"
            onClick={() => setPracticeMode('shadowing')}
            className={`min-h-[40px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-colors whitespace-nowrap ${
              practiceMode === 'shadowing'
                ? 'bg-accent text-on-accent shadow-sm'
                : 'text-text-muted hover:text-text'
            }`}
          >
            <Repeat className="w-4 h-4" />
            <span>Shadowing</span>
          </button>
        </div>
      </div>

      {practiceMode === 'speaking' ? <SpeakingStudio /> : <ShadowingStudio />}
    </div>
  );
}
