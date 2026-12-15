import {
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Layers,
  Plus,
  RotateCw,
  Search,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import { EmptyState } from '../../components/ui/EmptyState';
import { useNihongoStore } from '../../hooks/useNihongoStore';
import { useToast } from '../../hooks/useToast';
import { isSpeechSynthesisAvailable, speakJapaneseText } from '../../services/audioEngine';
import { JLPTLevel, VocabularyEntry } from '../../types';

const JLPT_FILTERS: ('ALL' | JLPTLevel)[] = ['ALL', 'N5', 'N4', 'N3', 'N2', 'N1'];

interface VocabFormState {
  id?: string;
  word: string;
  hiragana: string;
  kanji: string;
  romaji: string;
  burmeseMeaning: string;
  englishMeaning: string;
  exampleSentence: string;
  exampleTranslation: string;
  jlptLevel: JLPTLevel;
  tagsText: string;
  sourceMaterialTitle: string;
  learned: boolean;
  reviewCount?: number;
  isSample?: boolean;
  dateAdded?: string;
}

const EMPTY_FORM: VocabFormState = {
  word: '',
  hiragana: '',
  kanji: '',
  romaji: '',
  burmeseMeaning: '',
  englishMeaning: '',
  exampleSentence: '',
  exampleTranslation: '',
  jlptLevel: 'N4',
  tagsText: 'Daily',
  sourceMaterialTitle: '',
  learned: false,
};

export function VocabularyStudio() {
  const {
    vocabulary,
    materials,
    saveVocabulary,
    toggleVocabLearned,
    markVocabReviewed,
    deleteVocabulary,
  } = useNihongoStore();
  const { pushToast } = useToast();

  const [viewMode, setViewMode] = useState<'list' | 'flashcards'>('list');
  const [searchQuery, setSearchQuery] = useState('');
  const [jlptFilter, setJlptFilter] = useState<'ALL' | JLPTLevel>('ALL');
  const [tagFilter, setTagFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<'all' | 'learning' | 'learned'>('all');

  // Form modal
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<VocabFormState>(EMPTY_FORM);

  // Delete dialog
  const [entryToDelete, setEntryToDelete] = useState<VocabularyEntry | null>(null);

  // Flashcard state
  const [cardIndex, setCardIndex] = useState(0);
  const [isFlipped, setIsFlipped] = useState(false);

  const allTags = useMemo(() => {
    const set = new Set<string>();
    vocabulary.forEach((v) => v.tags.forEach((t) => set.add(t)));
    return ['ALL', ...Array.from(set).sort()];
  }, [vocabulary]);

  const filteredVocab = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return vocabulary.filter((item) => {
      if (jlptFilter !== 'ALL' && item.jlptLevel !== jlptFilter) return false;
      if (tagFilter !== 'ALL' && !item.tags.includes(tagFilter)) return false;
      if (statusFilter === 'learned' && !item.learned) return false;
      if (statusFilter === 'learning' && item.learned) return false;

      if (!q) return true;
      return (
        item.word.toLowerCase().includes(q) ||
        item.hiragana.toLowerCase().includes(q) ||
        item.kanji.toLowerCase().includes(q) ||
        item.romaji.toLowerCase().includes(q) ||
        item.burmeseMeaning.toLowerCase().includes(q) ||
        (item.englishMeaning ?? '').toLowerCase().includes(q) ||
        item.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [vocabulary, searchQuery, jlptFilter, tagFilter, statusFilter]);

  const activeFlashcard = filteredVocab[cardIndex] ?? filteredVocab[0] ?? null;

  const openAddForm = () => {
    setForm(EMPTY_FORM);
    setShowForm(true);
  };

  const openEditForm = (entry: VocabularyEntry) => {
    setForm({
      id: entry.id,
      word: entry.word,
      hiragana: entry.hiragana,
      kanji: entry.kanji,
      romaji: entry.romaji,
      burmeseMeaning: entry.burmeseMeaning,
      englishMeaning: entry.englishMeaning ?? '',
      exampleSentence: entry.exampleSentence,
      exampleTranslation: entry.exampleTranslation,
      jlptLevel: entry.jlptLevel,
      tagsText: entry.tags.join(', '),
      sourceMaterialTitle: entry.sourceMaterialTitle ?? '',
      learned: entry.learned,
      reviewCount: entry.reviewCount,
      isSample: entry.isSample,
      dateAdded: entry.dateAdded,
    });
    setShowForm(true);
  };

  const handleSubmitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.word.trim() || !form.burmeseMeaning.trim()) {
      pushToast({
        type: 'warning',
        title: 'Required fields missing',
        description: 'Please enter at least the Japanese word and Burmese meaning.',
      });
      return;
    }

    const tags = form.tagsText
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    await saveVocabulary({
      id: form.id,
      word: form.word.trim(),
      hiragana: form.hiragana.trim() || form.word.trim(),
      kanji: form.kanji.trim() || form.word.trim(),
      romaji: form.romaji.trim(),
      burmeseMeaning: form.burmeseMeaning.trim(),
      englishMeaning: form.englishMeaning.trim() || undefined,
      exampleSentence: form.exampleSentence.trim(),
      exampleTranslation: form.exampleTranslation.trim(),
      jlptLevel: form.jlptLevel,
      tags: tags.length > 0 ? tags : ['General'],
      sourceMaterialTitle: form.sourceMaterialTitle.trim() || undefined,
      learned: form.learned,
      reviewCount: form.reviewCount,
      isSample: form.isSample ?? false,
      dateAdded: form.dateAdded,
    });

    setShowForm(false);
  };

  const goCard = (delta: number) => {
    if (filteredVocab.length === 0) return;
    setIsFlipped(false);
    setCardIndex((prev) => (prev + delta + filteredVocab.length) % filteredVocab.length);
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-[#172033] dark:text-slate-100">
            Vocabulary Studio
          </h1>
          <p className="mt-1 text-sm text-[#64748B] dark:text-slate-400">
            Personal Japanese lexicon with Burmese meanings, JLPT levels, and flashcard review.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800">
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                viewMode === 'list'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#64748B] dark:text-slate-400'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>Word List</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setCardIndex(0);
                setIsFlipped(false);
                setViewMode('flashcards');
              }}
              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                viewMode === 'flashcards'
                  ? 'bg-[#2563EB] text-white'
                  : 'text-[#64748B] dark:text-slate-400'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              <span>Flashcards</span>
            </button>
          </div>

          <button
            type="button"
            onClick={openAddForm}
            className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-sm font-semibold shadow-sm transition-colors whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            <span>Add Word</span>
          </button>
        </div>
      </div>

      {/* Search & Filters */}
      <section className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-4 space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-5 relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search Japanese, Hiragana, Romaji, or Burmese..."
              className="w-full h-11 pl-10 pr-4 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm focus:outline-none focus:ring-2 focus:ring-[#2563EB]"
            />
          </div>

          <div className="md:col-span-4 flex items-center gap-1 overflow-x-auto p-1 rounded-xl bg-[#F5F8FF] dark:bg-slate-800/80">
            {JLPT_FILTERS.map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setJlptFilter(lvl)}
                className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                  jlptFilter === lvl
                    ? 'bg-white dark:bg-[#0F172A] text-[#2563EB] dark:text-[#38BDF8] shadow-sm'
                    : 'text-[#64748B] dark:text-slate-400'
                }`}
              >
                {lvl === 'ALL' ? 'All Levels' : lvl}
              </button>
            ))}
          </div>

          <div className="md:col-span-3 flex items-center gap-2">
            <select
              aria-label="Filter by tag"
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
              className="flex-1 h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-medium"
            >
              {allTags.map((tag) => (
                <option key={tag} value={tag}>
                  {tag === 'ALL' ? 'All Tags' : `Tag: ${tag}`}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by learning status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'learning' | 'learned')}
              className="flex-1 h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-medium"
            >
              <option value="all">All Status</option>
              <option value="learning">In Progress</option>
              <option value="learned">Learned</option>
            </select>
          </div>
        </div>
      </section>

      {/* Main View: Word List vs Flashcards */}
      {filteredVocab.length === 0 ? (
        <EmptyState
          icon={<BookOpen className="w-6 h-6" />}
          title={
            vocabulary.length === 0
              ? 'Your vocabulary collection is empty. Start adding words you want to learn.'
              : 'No vocabulary entries match your filters'
          }
          description={
            vocabulary.length === 0
              ? 'Add words manually with Burmese meanings, or save words directly from any Listening Studio transcript sentence.'
              : 'Try clearing your search or JLPT filter, or add a new Japanese vocabulary word.'
          }
          action={
            <button
              type="button"
              onClick={openAddForm}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-[#2563EB] text-white text-sm font-semibold"
            >
              Add Word
            </button>
          }
        />
      ) : viewMode === 'flashcards' && activeFlashcard ? (
        <section className="max-w-2xl mx-auto space-y-5">
          <div className="flex items-center justify-between text-xs text-[#64748B] dark:text-slate-400">
            <span className="font-mono-tabular">
              Card {Math.min(cardIndex + 1, filteredVocab.length)} of {filteredVocab.length}
            </span>
            <span>
              JLPT {activeFlashcard.jlptLevel} · Reviewed {activeFlashcard.reviewCount}x ·{' '}
              {activeFlashcard.learned ? 'Learned' : 'Studying'}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setIsFlipped((f) => !f)}
            className="w-full min-h-[300px] rounded-3xl bg-white dark:bg-[#0F172A] border border-slate-200/90 dark:border-slate-800 shadow-sm p-8 flex flex-col items-center justify-center text-center space-y-4 transition-transform active:scale-[0.99]"
          >
            {!isFlipped ? (
              <>
                <p className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Tap card to reveal Burmese meaning
                </p>
                <p className="font-jp text-3xl sm:text-4xl font-bold text-[#172033] dark:text-slate-100">
                  {activeFlashcard.word}
                </p>
                <p className="font-jp text-base text-[#2563EB] dark:text-[#38BDF8]">
                  {activeFlashcard.hiragana}
                </p>
                {activeFlashcard.romaji && (
                  <p className="text-sm text-[#64748B] dark:text-slate-400">
                    {activeFlashcard.romaji}
                  </p>
                )}
              </>
            ) : (
              <>
                <p className="text-xs font-medium text-[#2563EB] dark:text-[#38BDF8]">
                  Meaning &amp; Example
                </p>
                <p className="font-mm text-xl sm:text-2xl font-bold text-[#172033] dark:text-slate-100 leading-relaxed">
                  {activeFlashcard.burmeseMeaning}
                </p>
                {activeFlashcard.englishMeaning && (
                  <p className="text-sm text-[#64748B] dark:text-slate-300">
                    {activeFlashcard.englishMeaning}
                  </p>
                )}
                {activeFlashcard.exampleSentence && (
                  <div className="pt-3 border-t border-slate-100 dark:border-slate-800 w-full max-w-md space-y-1">
                    <p className="font-jp text-sm font-medium text-[#172033] dark:text-slate-200">
                      {activeFlashcard.exampleSentence}
                    </p>
                    <p className="font-mm text-xs text-[#64748B] dark:text-slate-400">
                      {activeFlashcard.exampleTranslation}
                    </p>
                  </div>
                )}
              </>
            )}
          </button>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => goCard(-1)}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 text-sm font-medium inline-flex items-center gap-1"
              >
                <ChevronLeft className="w-4 h-4" />
                <span>Previous</span>
              </button>
              <button
                type="button"
                onClick={() => goCard(1)}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 text-sm font-medium inline-flex items-center gap-1"
              >
                <span>Next</span>
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-2">
              {isSpeechSynthesisAvailable() && (
                <button
                  type="button"
                  onClick={() => speakJapaneseText(activeFlashcard.word, 0.95)}
                  aria-label="Pronounce word"
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 text-[#2563EB] dark:text-[#38BDF8]"
                >
                  <Volume2 className="w-4 h-4" />
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  void markVocabReviewed(activeFlashcard.id);
                  goCard(1);
                }}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-sm font-semibold inline-flex items-center gap-1.5"
              >
                <RotateCw className="w-4 h-4" />
                <span>Mark Reviewed</span>
              </button>

              <button
                type="button"
                onClick={() => void toggleVocabLearned(activeFlashcard.id)}
                className={`min-h-[44px] px-4 py-2 rounded-xl text-sm font-semibold inline-flex items-center gap-1.5 ${
                  activeFlashcard.learned
                    ? 'bg-[#16A34A] text-white'
                    : 'bg-[#16A34A]/10 text-[#16A34A] dark:bg-emerald-500/15 dark:text-emerald-400'
                }`}
              >
                <Check className="w-4 h-4" />
                <span>{activeFlashcard.learned ? 'Learned' : 'Mark Learned'}</span>
              </button>
            </div>
          </div>
        </section>
      ) : (
        <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredVocab.map((entry) => (
            <article
              key={entry.id}
              className="rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200/80 dark:border-slate-800/90 p-5 flex flex-col justify-between gap-4"
            >
              <div className="space-y-2.5">
                {/* Unboxed metadata line per zero-pill discipline */}
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                    JLPT {entry.jlptLevel} · {entry.tags.join(' / ')} · Added {entry.dateAdded}
                    {entry.isSample ? ' · Sample' : ''}
                  </p>
                  <span
                    className={`text-xs font-semibold whitespace-nowrap ${
                      entry.learned
                        ? 'text-[#16A34A] dark:text-emerald-400'
                        : 'text-[#0EA5E9] dark:text-[#38BDF8]'
                    }`}
                  >
                    {entry.learned ? 'Learned' : 'Studying'}
                  </span>
                </div>

                <div>
                  <div className="flex items-baseline gap-2.5 flex-wrap">
                    <h3 className="font-jp text-xl font-bold text-[#172033] dark:text-slate-100">
                      {entry.word}
                    </h3>
                    <span className="font-jp text-sm text-[#2563EB] dark:text-[#38BDF8]">
                      {entry.hiragana}
                    </span>
                    {entry.romaji && (
                      <span className="text-xs text-[#64748B] dark:text-slate-400">
                        ({entry.romaji})
                      </span>
                    )}
                  </div>
                  <p className="mt-1.5 font-mm text-sm font-medium text-[#172033] dark:text-slate-200 leading-relaxed">
                    {entry.burmeseMeaning}
                  </p>
                  {entry.englishMeaning && (
                    <p className="mt-0.5 text-xs text-[#64748B] dark:text-slate-400">
                      {entry.englishMeaning}
                    </p>
                  )}
                </div>

                {entry.exampleSentence && (
                  <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800/80 space-y-1">
                    <p className="font-jp text-xs sm:text-sm text-[#172033] dark:text-slate-200">
                      {entry.exampleSentence}
                    </p>
                    {entry.exampleTranslation && (
                      <p className="font-mm text-xs text-[#64748B] dark:text-slate-400">
                        {entry.exampleTranslation}
                      </p>
                    )}
                  </div>
                )}

                {entry.sourceMaterialTitle && (
                  <p className="text-[11px] text-[#64748B] dark:text-slate-500 truncate">
                    Source: {entry.sourceMaterialTitle}
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800/80">
                <button
                  type="button"
                  onClick={() => void toggleVocabLearned(entry.id)}
                  className={`min-h-[38px] px-3 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                    entry.learned
                      ? 'bg-[#16A34A]/12 text-[#16A34A] dark:bg-emerald-500/15 dark:text-emerald-400'
                      : 'bg-slate-100 dark:bg-slate-800 text-[#172033] dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
                  }`}
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{entry.learned ? 'Learned' : 'Mark Learned'}</span>
                </button>

                <div className="flex items-center gap-1">
                  {isSpeechSynthesisAvailable() && (
                    <button
                      type="button"
                      onClick={() => speakJapaneseText(entry.word, 0.95)}
                      aria-label={`Pronounce ${entry.word}`}
                      className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-[#2563EB] dark:text-[#38BDF8] hover:bg-[#2563EB]/10"
                    >
                      <Volume2 className="w-4 h-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openEditForm(entry)}
                    aria-label={`Edit ${entry.word}`}
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-[#64748B] hover:text-[#172033] dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <Edit3 className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setEntryToDelete(entry)}
                    aria-label={`Delete ${entry.word}`}
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </article>
          ))}
        </section>
      )}

      {/* Add / Edit Vocabulary Modal */}
      {showForm && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#080E1E]/50 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSubmitForm}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-[#172033] dark:text-slate-100">
                {form.id ? 'Edit Vocabulary Entry' : 'Add Vocabulary Entry'}
              </h3>
              <button
                type="button"
                onClick={() => setShowForm(false)}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-slate-400"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Japanese Word *
                </span>
                <input
                  type="text"
                  required
                  value={form.word}
                  onChange={(e) => setForm({ ...form, word: e.target.value })}
                  placeholder="図書館"
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm font-jp"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Hiragana
                </span>
                <input
                  type="text"
                  value={form.hiragana}
                  onChange={(e) => setForm({ ...form, hiragana: e.target.value })}
                  placeholder="としょかん"
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm font-jp"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Kanji
                </span>
                <input
                  type="text"
                  value={form.kanji}
                  onChange={(e) => setForm({ ...form, kanji: e.target.value })}
                  placeholder="図書館"
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm font-jp"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Romaji
                </span>
                <input
                  type="text"
                  value={form.romaji}
                  onChange={(e) => setForm({ ...form, romaji: e.target.value })}
                  placeholder="toshokan"
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
                />
              </label>
            </div>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                Burmese Meaning *
              </span>
              <input
                type="text"
                required
                value={form.burmeseMeaning}
                onChange={(e) => setForm({ ...form, burmeseMeaning: e.target.value })}
                placeholder="စာကြည့်တိုက်"
                className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm font-mm"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                English Meaning (Optional)
              </span>
              <input
                type="text"
                value={form.englishMeaning}
                onChange={(e) => setForm({ ...form, englishMeaning: e.target.value })}
                placeholder="library"
                className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
              />
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  JLPT Level
                </span>
                <select
                  value={form.jlptLevel}
                  onChange={(e) => setForm({ ...form, jlptLevel: e.target.value as JLPTLevel })}
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
                >
                  {(['N5', 'N4', 'N3', 'N2', 'N1'] as JLPTLevel[]).map((lvl) => (
                    <option key={lvl} value={lvl}>
                      JLPT {lvl}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                  Tags (comma separated)
                </span>
                <input
                  type="text"
                  value={form.tagsText}
                  onChange={(e) => setForm({ ...form, tagsText: e.target.value })}
                  placeholder="Daily, Travel"
                  className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
                />
              </label>
            </div>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                Example Sentence (Japanese)
              </span>
              <input
                type="text"
                value={form.exampleSentence}
                onChange={(e) => setForm({ ...form, exampleSentence: e.target.value })}
                placeholder="毎日図書館で日本語を勉強します。"
                className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm font-jp"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                Example Translation (Burmese)
              </span>
              <input
                type="text"
                value={form.exampleTranslation}
                onChange={(e) => setForm({ ...form, exampleTranslation: e.target.value })}
                placeholder="နေ့တိုင်း စာကြည့်တိုက်မှာ ဂျပန်စာ လေ့လာပါတယ်။"
                className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm font-mm"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-[#64748B] dark:text-slate-400">
                Source Material (Optional)
              </span>
              <select
                value={form.sourceMaterialTitle}
                onChange={(e) => setForm({ ...form, sourceMaterialTitle: e.target.value })}
                className="w-full h-11 px-3 rounded-xl bg-[#F5F8FF] dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm"
              >
                <option value="">Manual Entry</option>
                {materials.map((m) => (
                  <option key={m.id} value={m.title}>
                    {m.title}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowForm(false)}
                className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium bg-slate-100 dark:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="min-h-[44px] px-5 py-2 rounded-xl text-sm font-semibold bg-[#2563EB] text-white"
              >
                {form.id ? 'Update Word' : 'Save Word'}
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(entryToDelete)}
        title="Delete vocabulary entry?"
        description={`"${entryToDelete?.word ?? ''}" will be removed from your local vocabulary studio.`}
        confirmLabel="Delete"
        destructive
        onCancel={() => setEntryToDelete(null)}
        onConfirm={() => {
          if (entryToDelete) {
            void deleteVocabulary(entryToDelete.id);
          }
          setEntryToDelete(null);
        }}
      />
    </div>
  );
}
