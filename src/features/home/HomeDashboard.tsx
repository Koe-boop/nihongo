import {
  ArrowRight,
  BookOpen,
  Captions,
  Flame,
  Headphones,
  MessageSquare,
  Mic,
  Play,
  Repeat,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { useState } from 'react';
import { ProgressRing } from '../../components/ui/ProgressRing';
import { SectionHeader } from '../../components/ui/SectionHeader';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useToast } from '../../hooks/useToast';
import { DailyGoals } from '../../types';
import { formatMinutesLabel } from '../../utils/format';

const DAILY_MOTIVATIONS = [
  {
    jp: '毎日少しずつ、確実に前へ。',
    hira: 'まいにちすこしずつ、かくじつにまえへ。',
    mm: 'နေ့စဉ် နည်းနည်းချင်း မှန်မှန်လေး ရှေ့ဆက်ကြပါစို့။',
  },
  {
    jp: '声に出して読むと、日本語が自然になります。',
    hira: 'こえにだしてよむと、にほんごがしぜんになります。',
    mm: 'အသံထွက်ပြီး ဖတ်လေ့ကျင့်ရင် ဂျပန်စကား ပိုပြီး သဘာဝကျလာပါလိမ့်မယ်။',
  },
];

export function HomeDashboard() {
  const {
    settings,
    progress,
    materials,
    vocabulary,
    setActiveTab,
    setPracticeMode,
    setShadowingMaterialSelected,
    openMaterialInStudio,
    updateSettings,
  } = useNihongoStore();
  const { pushToast } = useToast();

  const [editingGoals, setEditingGoals] = useState(false);
  const [goalDraft, setGoalDraft] = useState<DailyGoals>(settings.dailyGoals);

  const motivation = DAILY_MOTIVATIONS[new Date().getDate() % DAILY_MOTIVATIONS.length];

  const todayListenMinutes = Math.floor(progress.todayListeningSeconds / 60);
  const goalRatios = [
    Math.min(1, todayListenMinutes / Math.max(1, settings.dailyGoals.listeningMinutes)),
    Math.min(1, progress.todaySpeakingCount / Math.max(1, settings.dailyGoals.speakingCount)),
    Math.min(1, progress.todayShadowingCount / Math.max(1, settings.dailyGoals.shadowingCount)),
    Math.min(1, progress.todayVocabularyCount / Math.max(1, settings.dailyGoals.vocabularyCount)),
  ];
  const overallTodayPct = Math.round(
    (goalRatios.reduce((a, b) => a + b, 0) / goalRatios.length) * 100
  );

  const learnedVocabCount = vocabulary.filter((v) => v.learned).length;
  const recentMaterials = materials.slice(0, 4);

  const handleSaveGoals = async (e: React.FormEvent) => {
    e.preventDefault();
    await updateSettings({
      dailyGoals: {
        listeningMinutes: Math.max(1, Math.min(300, Number(goalDraft.listeningMinutes) || 20)),
        speakingCount: Math.max(1, Math.min(200, Number(goalDraft.speakingCount) || 10)),
        shadowingCount: Math.max(1, Math.min(200, Number(goalDraft.shadowingCount) || 8)),
        vocabularyCount: Math.max(1, Math.min(200, Number(goalDraft.vocabularyCount) || 12)),
      },
    });
    setEditingGoals(false);
    pushToast({ type: 'success', title: 'Daily learning goals updated' });
  };

  return (
    <div className="space-y-8">
      {/* Welcome Hero Banner */}
      <section className="relative overflow-hidden rounded-3xl bg-[#172033] text-white shadow-lg shadow-blue-950/10">
        <img
          src="/src/assets/images/hero_kyoto_study_1797070437312.jpg"
          alt="Japanese study desk overlooking Mount Fuji"
          referrerPolicy="no-referrer"
          className="absolute inset-0 w-full h-full object-cover object-center"
        />
        <div className="absolute inset-0 bg-gradient-to-r from-[#0F172A]/90 via-[#172033]/75 to-[#1E3A8A]/55" />

        <div className="relative z-10 p-4 sm:p-8 lg:p-10 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 sm:gap-6">
          <div className="max-w-2xl space-y-3">
            <p className="text-xs font-medium text-sky-200 tracking-wide">
              {settings.japaneseLevel} · {settings.preferredTranslationLanguage} Support · {progress.streakDays}-Day Streak
            </p>
            <h1 className="text-2xl sm:text-3xl lg:text-4xl font-bold tracking-tight text-white text-balance">
              Welcome to Nihongo Studio, {settings.learnerName}
            </h1>
            <div className="pt-1 space-y-1">
              <p className="font-jp text-base sm:text-lg font-medium text-white/95">
                {motivation.jp}
              </p>
              <p className="font-jp text-xs text-sky-200/90">{motivation.hira}</p>
              <p className="font-mm text-xs sm:text-sm text-slate-200/90 leading-relaxed">
                {motivation.mm}
              </p>
            </div>

            <div className="pt-2 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => setActiveTab('listening')}
                className="min-h-[44px] inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-sm font-semibold shadow-sm transition-colors whitespace-nowrap"
              >
                <Play className="w-4 h-4 fill-current" />
                <span>Start Listening</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShadowingMaterialSelected(false);
                  setPracticeMode('shadowing');
                  setActiveTab('practice');
                }}
                className="min-h-[44px] inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white/15 hover:bg-white/25 backdrop-blur-sm text-white text-sm font-medium transition-colors whitespace-nowrap"
              >
                <Repeat className="w-4 h-4" />
                <span>Shadowing Studio</span>
              </button>
            </div>
          </div>

          {/* Today's Progress Summary Card */}
          <div className="bg-white/12 backdrop-blur-md border border-white/20 rounded-2xl p-5 flex items-center gap-4 self-start lg:self-center shrink-0">
            <ProgressRing
              value={overallTodayPct}
              max={100}
              size={64}
              strokeWidth={6}
              colorClass="stroke-sky-300"
              trackClassName="stroke-white/25"
              labelClassName="text-white"
              label={`${overallTodayPct}%`}
            />
            <div>
              <p className="text-xs font-medium text-sky-200">Today&apos;s Progress</p>
              <p className="text-xl font-bold tabular-nums text-white mt-0.5">
                {todayListenMinutes}m listened
              </p>
              <p className="text-xs text-slate-200/90 tabular-nums mt-0.5">
                {progress.todaySpeakingCount + progress.todayShadowingCount} voice drills ·{' '}
                {progress.todayVocabularyCount} vocab
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Learning Progress Metrics */}
      <section className="space-y-4">
        <SectionHeader
          title="Learning Progress"
          subtitle="Cumulative practice recorded locally on this device"
        />

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-4">
          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 sm:p-5">
            <div className="flex items-center justify-between text-[#64748B] dark:text-slate-400">
              <span className="text-xs font-medium">Total Listening</span>
              <Headphones className="w-4 h-4 text-[#2563EB] dark:text-[#38BDF8]" />
            </div>
            <p className="mt-2.5 text-2xl font-bold tabular-nums text-[#172033] dark:text-slate-100">
              {formatMinutesLabel(progress.totalListeningSeconds)}
            </p>
            <p className="mt-1 text-xs text-[#64748B] dark:text-slate-400 tabular-nums">
              {todayListenMinutes}m today
            </p>
          </div>

          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 sm:p-5">
            <div className="flex items-center justify-between text-[#64748B] dark:text-slate-400">
              <span className="text-xs font-medium">Speaking Drills</span>
              <Mic className="w-4 h-4 text-[#0EA5E9]" />
            </div>
            <p className="mt-2.5 text-2xl font-bold tabular-nums text-[#172033] dark:text-slate-100">
              {progress.speakingPracticeCount}
            </p>
            <p className="mt-1 text-xs text-[#64748B] dark:text-slate-400 tabular-nums">
              {progress.todaySpeakingCount} today
            </p>
          </div>

          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 sm:p-5">
            <div className="flex items-center justify-between text-[#64748B] dark:text-slate-400">
              <span className="text-xs font-medium">Shadowing Runs</span>
              <Repeat className="w-4 h-4 text-[#8B5CF6]" />
            </div>
            <p className="mt-2.5 text-2xl font-bold tabular-nums text-[#172033] dark:text-slate-100">
              {progress.shadowingPracticeCount}
            </p>
            <p className="mt-1 text-xs text-[#64748B] dark:text-slate-400 tabular-nums">
              {progress.todayShadowingCount} today
            </p>
          </div>

          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 sm:p-5">
            <div className="flex items-center justify-between text-[#64748B] dark:text-slate-400">
              <span className="text-xs font-medium">Vocab Learned</span>
              <BookOpen className="w-4 h-4 text-[#16A34A]" />
            </div>
            <p className="mt-2.5 text-2xl font-bold tabular-nums text-[#172033] dark:text-slate-100">
              {learnedVocabCount}
              <span className="text-sm font-normal text-[#64748B] dark:text-slate-400">
                {' '}
                / {vocabulary.length}
              </span>
            </p>
            <p className="mt-1 text-xs text-[#64748B] dark:text-slate-400 tabular-nums">
              {progress.todayVocabularyCount} reviewed today
            </p>
          </div>

          <div className="col-span-2 sm:col-span-1 rounded-2xl bg-gradient-to-br from-[#2563EB] to-[#0EA5E9] text-white p-4 sm:p-5 shadow-sm shadow-blue-600/15">
            <div className="flex items-center justify-between text-sky-100">
              <span className="text-xs font-medium">Daily Streak</span>
              <Flame className="w-4 h-4 text-white" />
            </div>
            <p className="mt-2.5 text-2xl font-bold tabular-nums">
              {progress.streakDays} {progress.streakDays === 1 ? 'Day' : 'Days'}
            </p>
            <p className="mt-1 text-xs text-sky-100">Keep consistency alive</p>
          </div>
        </div>
      </section>

      {/* Home sections below are intentionally hidden by the compact mobile layout. */}
      {false && (
      <section className="space-y-4">
        <SectionHeader
          title="Quick Access Studios"
          subtitle="Jump straight into your six core Japanese training environments"
        />

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
          {[
            {
              title: 'Listening Studio',
              desc: 'Audio import, speed control & multi-script transcripts',
              icon: Headphones,
              accent: 'bg-[#2563EB]/10 text-[#2563EB] dark:bg-[#3B82F6]/15 dark:text-[#60A5FA]',
              onClick: () => setActiveTab('listening'),
            },
            {
              title: 'Speaking Studio',
              desc: 'Record voice, compare phrasing & speech check',
              icon: Mic,
              accent: 'bg-[#0EA5E9]/10 text-[#0EA5E9] dark:bg-[#0EA5E9]/15 dark:text-[#38BDF8]',
              onClick: () => {
                setPracticeMode('speaking');
                setActiveTab('practice');
              },
            },
            {
              title: 'Shadowing Studio',
              desc: 'Sentence loop, speed shift & voice comparison',
              icon: Repeat,
              accent: 'bg-[#8B5CF6]/10 text-[#8B5CF6] dark:bg-[#8B5CF6]/15 dark:text-[#A78BFA]',
              onClick: () => {
                setShadowingMaterialSelected(false);
                setPracticeMode('shadowing');
                setActiveTab('practice');
              },
            },
            {
              title: 'Vocabulary Studio',
              desc: 'JLPT filters, Burmese meanings & flashcards',
              icon: BookOpen,
              accent: 'bg-[#16A34A]/10 text-[#16A34A] dark:bg-emerald-500/15 dark:text-emerald-400',
              onClick: () => setActiveTab('vocabulary'),
            },
            {
              title: 'Subtitle Studio',
              desc: 'Offline 3-layer SRT/VTT merge, Kuromoji Hiragana & Burmese sync',
              icon: Captions,
              accent: 'bg-[#0EA5E9]/10 text-[#0EA5E9] dark:bg-[#38BDF8]/15 dark:text-[#38BDF8]',
              onClick: () => setActiveTab('subtitles'),
            },
            {
              title: 'Live AI Kaiwa',
              desc: 'Real-time Japanese voice conversation with AI Sensei',
              icon: MessageSquare,
              accent: 'bg-[#2563EB]/10 text-[#2563EB] dark:bg-[#3B82F6]/15 dark:text-[#60A5FA]',
              onClick: () => setActiveTab('kaiwa'),
            },
          ].map((studio) => {
            const Icon = studio.icon;
            return (
              <button
                key={studio.title}
                type="button"
                onClick={studio.onClick}
                className="group text-left rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 hover:border-[#2563EB]/50 dark:hover:border-[#38BDF8]/50 transition-all duration-150 flex flex-col justify-between min-h-[144px]"
              >
                <div>
                  <div
                    className={`w-10 h-10 rounded-xl flex items-center justify-center ${studio.accent}`}
                  >
                    <Icon className="w-5 h-5" />
                  </div>
                  <h3 className="mt-4 text-sm font-semibold text-[#172033] dark:text-slate-100">
                    {studio.title}
                  </h3>
                  <p className="mt-1 text-xs text-[#64748B] dark:text-slate-400 leading-relaxed">
                    {studio.desc}
                  </p>
                </div>
                <span className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-[#2563EB] dark:text-[#38BDF8] group-hover:translate-x-0.5 transition-transform">
                  <span>Open studio</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </span>
              </button>
            );
          })}
        </div>
      </section>
      )}

      <div className="grid grid-cols-1 gap-6 items-start">
        {false && (
        <section className="lg:col-span-7 space-y-4">
          <SectionHeader
            title="Continue Learning"
            subtitle="Recently accessed audio and study clips"
            action={
              <button
                type="button"
                onClick={() => setActiveTab('listening')}
                className="text-xs font-semibold text-[#2563EB] dark:text-[#38BDF8] hover:underline whitespace-nowrap"
              >
                Import or view all
              </button>
            }
          />

          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 divide-y divide-slate-100 dark:divide-slate-800/80 overflow-hidden">
            {recentMaterials.length === 0 ? (
              <div className="p-6 text-center text-sm text-[#64748B] dark:text-slate-400">
                No study materials yet. Open Listening Studio to upload audio or add a link.
              </div>
            ) : (
              recentMaterials.map((mat) => (
                <div
                  key={mat.id}
                  className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-[#F5F8FF]/60 dark:hover:bg-slate-800/40 transition-colors"
                >
                  <div className="min-w-0 space-y-1">
                    <h3 className="text-sm font-semibold text-[#172033] dark:text-slate-100 truncate">
                      {mat.title}
                    </h3>
                    <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                      {mat.sourceLabel} · JLPT {mat.level}
                      {mat.isSample ? ' · Sample Preview' : ' · Your Library'}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => openMaterialInStudio(mat.id, 'listening')}
                      className="min-h-[40px] px-3.5 py-2 rounded-xl bg-[#2563EB]/10 hover:bg-[#2563EB]/15 dark:bg-[#3B82F6]/15 dark:hover:bg-[#3B82F6]/25 text-[#2563EB] dark:text-[#60A5FA] text-xs font-semibold transition-colors whitespace-nowrap"
                    >
                      Listen
                    </button>
                    <button
                      type="button"
                      onClick={() => openMaterialInStudio(mat.id, 'shadowing')}
                      className="min-h-[40px] px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-[#172033] dark:text-slate-200 text-xs font-semibold transition-colors whitespace-nowrap"
                    >
                      Shadow
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
        )}

        {/* Daily Goals */}
        <section className="lg:col-span-5 space-y-4">
          <SectionHeader
            title="Daily Goals"
            subtitle="Personal daily targets"
            action={
              <button
                type="button"
                onClick={() => {
                  setGoalDraft(settings.dailyGoals);
                  setEditingGoals(true);
                }}
                className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-[#0F172A] border border-slate-200/90 dark:border-slate-800 text-xs font-medium text-[#172033] dark:text-slate-200 hover:border-[#2563EB]/50 transition-colors whitespace-nowrap"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>Customize</span>
              </button>
            }
          />

          <div className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 space-y-4">
            {[
              {
                label: 'Listening Goal',
                current: todayListenMinutes,
                target: settings.dailyGoals.listeningMinutes,
                unit: 'min',
                barClass: 'bg-[#2563EB]',
              },
              {
                label: 'Speaking Goal',
                current: progress.todaySpeakingCount,
                target: settings.dailyGoals.speakingCount,
                unit: 'drills',
                barClass: 'bg-[#0EA5E9]',
              },
              {
                label: 'Shadowing Goal',
                current: progress.todayShadowingCount,
                target: settings.dailyGoals.shadowingCount,
                unit: 'loops',
                barClass: 'bg-[#8B5CF6]',
              },
              {
                label: 'Vocabulary Goal',
                current: progress.todayVocabularyCount,
                target: settings.dailyGoals.vocabularyCount,
                unit: 'words',
                barClass: 'bg-[#16A34A]',
              },
            ].map((goal) => {
              const pct = Math.min(100, Math.round((goal.current / Math.max(1, goal.target)) * 100));
              return (
                <div key={goal.label} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-[#172033] dark:text-slate-200">
                      {goal.label}
                    </span>
                    <span className="font-mono-tabular text-[#64748B] dark:text-slate-400">
                      {goal.current} / {goal.target} {goal.unit}
                    </span>
                  </div>
                  <div className="h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full rounded-full ${goal.barClass} transition-all duration-300`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Customize Daily Goals Modal */}
      {editingGoals && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#080E1E]/50 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSaveGoals}
            className="w-full max-w-md rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                Customize Daily Goals
              </h3>
              <button
                type="button"
                onClick={() => setEditingGoals(false)}
                aria-label="Close modal"
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Listening (minutes)
                </span>
                <input
                  type="number"
                  min={1}
                  max={300}
                  value={goalDraft.listeningMinutes}
                  onChange={(e) =>
                    setGoalDraft({ ...goalDraft, listeningMinutes: Number(e.target.value) })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Speaking (drills)
                </span>
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={goalDraft.speakingCount}
                  onChange={(e) =>
                    setGoalDraft({ ...goalDraft, speakingCount: Number(e.target.value) })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Shadowing (loops)
                </span>
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={goalDraft.shadowingCount}
                  onChange={(e) =>
                    setGoalDraft({ ...goalDraft, shadowingCount: Number(e.target.value) })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Vocabulary (words)
                </span>
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={goalDraft.vocabularyCount}
                  onChange={(e) =>
                    setGoalDraft({ ...goalDraft, vocabularyCount: Number(e.target.value) })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
                />
              </label>
            </div>

            <div className="pt-2 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingGoals(false)}
                className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium bg-slate-100 dark:bg-slate-800 text-[#172033] dark:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="min-h-[44px] px-5 py-2 rounded-xl text-sm font-semibold bg-[#2563EB] hover:bg-[#1D4ED8] text-white"
              >
                Save Goals
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
