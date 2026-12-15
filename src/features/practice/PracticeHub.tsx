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
          <h1 className="text-2xl font-bold tracking-tight text-[#172033] dark:text-slate-100">
            {practiceMode === 'speaking' ? 'Speaking Studio' : 'Shadowing Studio'}
          </h1>
          <p className="mt-1 text-sm text-[#64748B] dark:text-slate-400">
            {practiceMode === 'speaking'
              ? 'Record your Japanese pronunciation, review speech recognition, and save takes.'
              : 'Shadow native phrasing with sentence loops, speed shifts, and voice comparison.'}
          </p>
        </div>

        {/* Segmented Practice Mode Switcher */}
        <div className="inline-flex items-center gap-1 p-1 rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800 self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setPracticeMode('speaking')}
            className={`min-h-[40px] inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold transition-colors whitespace-nowrap ${
              practiceMode === 'speaking'
                ? 'bg-[#2563EB] text-white shadow-sm'
                : 'text-[#64748B] dark:text-slate-400 hover:text-[#172033] dark:hover:text-slate-100'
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
                ? 'bg-[#2563EB] text-white shadow-sm'
                : 'text-[#64748B] dark:text-slate-400 hover:text-[#172033] dark:hover:text-slate-100'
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
