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
          <h1 className="text-2xl font-bold tracking-tight text-text">
            Vocabulary Studio
          </h1>
          <p className="mt-1 text-sm text-text-muted">
            Personal Japanese lexicon with Burmese meanings, JLPT levels, and flashcard review.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 p-1 rounded-xl bg-surface border border-line">
            <button
              type="button"
              onClick={() => setViewMode('list')}
              className={`min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
                viewMode === 'list'
                  ? 'bg-accent text-on-accent'
                  : 'text-text-muted'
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
                  ? 'bg-accent text-on-accent'
                  : 'text-text-muted'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              <span>Flashcards</span>
            </button>
          </div>

          <button
            type="button"
            onClick={openAddForm}
            className="min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-accent text-on-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent text-sm font-semibold shadow-sm transition-colors whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            <span>Add Word</span>
          </button>
        </div>
      </div>

      {/* Search & Filters */}
      <section className="rounded-2xl bg-surface border border-line p-4 space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-5 relative">
            <Search className="w-4 h-4 text-text-muted absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search Japanese, Hiragana, Romaji, or Burmese..."
              className="w-full h-11 pl-10 pr-4 rounded-xl bg-surface-2 border border-line text-sm focus:outline-none focus:ring-2 focus:ring-accent"
            />
          </div>

          <div className="md:col-span-4 flex items-center gap-1 overflow-x-auto p-1 rounded-xl bg-surface-2">
            {JLPT_FILTERS.map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setJlptFilter(lvl)}
                className={`min-h-[34px] px-2.5 py-1 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                  jlptFilter === lvl
                    ? 'bg-surface text-accent-strong dark:text-accent shadow-sm'
                    : 'text-text-muted'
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
              className="flex-1 h-11 px-3 rounded-xl bg-surface-2 border border-line text-xs font-medium"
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
              className="flex-1 h-11 px-3 rounded-xl bg-surface-2 border border-line text-xs font-medium"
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
              className="min-h-[44px] px-4 py-2 rounded-xl bg-accent text-on-accent text-sm font-semibold"
            >
              Add Word
            </button>
          }
        />
      ) : viewMode === 'flashcards' && activeFlashcard ? (
        <section className="max-w-2xl mx-auto space-y-5">
          <div className="flex items-center justify-between text-xs text-text-muted">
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
            className="w-full min-h-[300px] rounded-3xl bg-surface border border-line shadow-sm p-8 flex flex-col items-center justify-center text-center space-y-4 transition-transform active:scale-[0.99]"
          >
            {!isFlipped ? (
              <>
                <p className="text-xs font-medium text-text-muted">
                  Tap card to reveal Burmese meaning
                </p>
                <p className="font-jp text-3xl sm:text-4xl font-bold text-text">
                  {activeFlashcard.word}
                </p>
                <p className="font-jp text-base text-accent-strong dark:text-accent">
                  {activeFlashcard.hiragana}
                </p>
                {activeFlashcard.romaji && (
                  <p className="text-sm text-text-muted">
                    {activeFlashcard.romaji}
                  </p>
                )}
              </>
            ) : (
              <>
                <p className="text-xs font-medium text-accent-strong dark:text-accent">
                  Meaning &amp; Example
                </p>
                <p className="font-mm text-xl sm:text-2xl font-bold text-text leading-relaxed">
                  {activeFlashcard.burmeseMeaning}
                </p>
                {activeFlashcard.englishMeaning && (
                  <p className="text-sm text-text-muted">
                    {activeFlashcard.englishMeaning}
                  </p>
                )}
                {activeFlashcard.exampleSentence && (
                  <div className="pt-3 border-t border-line w-full max-w-md space-y-1">
                    <p className="font-jp text-sm font-medium text-text">
                      {activeFlashcard.exampleSentence}
                    </p>
                    <p className="font-mm text-xs text-text-muted">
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
                className="min-h-[44px] px-4 py-2 rounded-xl bg-surface border border-line text-sm font-medium inline-flex items-center gap-1"
              >
                <ChevronLeft className="w-4 h-4" />
                <span>Previous</span>
              </button>
              <button
                type="button"
                onClick={() => goCard(1)}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-surface border border-line text-sm font-medium inline-flex items-center gap-1"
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
                  className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-surface border border-line text-accent-strong dark:text-accent"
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
                className="min-h-[44px] px-4 py-2 rounded-xl bg-accent text-on-accent hover:bg-accent-strong hover:text-white dark:hover:text-on-accent text-sm font-semibold inline-flex items-center gap-1.5"
              >
                <RotateCw className="w-4 h-4" />
                <span>Mark Reviewed</span>
              </button>

              <button
                type="button"
                onClick={() => void toggleVocabLearned(activeFlashcard.id)}
                className={`min-h-[44px] px-4 py-2 rounded-xl text-sm font-semibold inline-flex items-center gap-1.5 ${
                  activeFlashcard.learned
                    ? 'bg-success text-white dark:text-base'
                    : 'bg-success-soft text-success'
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
              className="rounded-2xl bg-surface border border-line p-5 flex flex-col justify-between gap-4"
            >
              <div className="space-y-2.5">
                {/* Unboxed metadata line per zero-pill discipline */}
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-text-muted truncate">
                    JLPT {entry.jlptLevel} · {entry.tags.join(' / ')} · Added {entry.dateAdded}
                    {entry.isSample ? ' · Sample' : ''}
                  </p>
                  <span
                    className={`text-xs font-semibold whitespace-nowrap ${
                      entry.learned
                        ? 'text-success'
                        : 'text-accent-strong dark:text-accent'
                    }`}
                  >
                    {entry.learned ? 'Learned' : 'Studying'}
                  </span>
                </div>

                <div>
                  <div className="flex items-baseline gap-2.5 flex-wrap">
                    <h3 className="font-jp text-xl font-bold text-text">
                      {entry.word}
                    </h3>
                    <span className="font-jp text-sm text-accent-strong dark:text-accent">
                      {entry.hiragana}
                    </span>
                    {entry.romaji && (
                      <span className="text-xs text-text-muted">
                        ({entry.romaji})
                      </span>
                    )}
                  </div>
                  <p className="mt-1.5 font-mm text-sm font-medium text-text leading-relaxed">
                    {entry.burmeseMeaning}
                  </p>
                  {entry.englishMeaning && (
                    <p className="mt-0.5 text-xs text-text-muted">
                      {entry.englishMeaning}
                    </p>
                  )}
                </div>

                {entry.exampleSentence && (
                  <div className="pt-2.5 border-t border-line space-y-1">
                    <p className="font-jp text-xs sm:text-sm text-text">
                      {entry.exampleSentence}
                    </p>
                    {entry.exampleTranslation && (
                      <p className="font-mm text-xs text-text-muted">
                        {entry.exampleTranslation}
                      </p>
                    )}
                  </div>
                )}

                {entry.sourceMaterialTitle && (
                  <p className="text-[11px] text-text-muted truncate">
                    Source: {entry.sourceMaterialTitle}
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 pt-2 border-t border-line">
                <button
                  type="button"
                  onClick={() => void toggleVocabLearned(entry.id)}
                  className={`min-h-[38px] px-3 py-1.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                    entry.learned
                      ? 'bg-success-soft text-success'
                      : 'bg-surface-2 text-text hover:bg-line'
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
                      className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-accent-strong dark:text-accent hover:bg-accent/10"
                    >
                      <Volume2 className="w-4 h-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openEditForm(entry)}
                    aria-label={`Edit ${entry.word}`}
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-text-muted hover:text-text hover:bg-surface-2"
                  >
                    <Edit3 className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setEntryToDelete(entry)}
                    aria-label={`Delete ${entry.word}`}
                    className="min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl text-text-muted hover:text-danger hover:bg-danger-soft"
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
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-chrome/50 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSubmitForm}
            className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl bg-surface border border-line p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-text">
                {form.id ? 'Edit Vocabulary Entry' : 'Add Vocabulary Entry'}
              </h3>
              <button
                type="button"
                onClick={() => setShowForm(false)}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-text-muted"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-text-muted">
                  Japanese Word *
                </span>
                <input
                  type="text"
                  required
                  value={form.word}
                  onChange={(e) => setForm({ ...form, word: e.target.value })}
                  placeholder="図書館"
                  className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm font-jp"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-text-muted">
                  Hiragana
                </span>
                <input
                  type="text"
                  value={form.hiragana}
                  onChange={(e) => setForm({ ...form, hiragana: e.target.value })}
                  placeholder="としょかん"
                  className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm font-jp"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-text-muted">
                  Kanji
                </span>
                <input
                  type="text"
                  value={form.kanji}
                  onChange={(e) => setForm({ ...form, kanji: e.target.value })}
                  placeholder="図書館"
                  className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm font-jp"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-text-muted">
                  Romaji
                </span>
                <input
                  type="text"
                  value={form.romaji}
                  onChange={(e) => setForm({ ...form, romaji: e.target.value })}
                  placeholder="toshokan"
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
                value={form.burmeseMeaning}
                onChange={(e) => setForm({ ...form, burmeseMeaning: e.target.value })}
                placeholder="စာကြည့်တိုက်"
                className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm font-mm"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-text-muted">
                English Meaning (Optional)
              </span>
              <input
                type="text"
                value={form.englishMeaning}
                onChange={(e) => setForm({ ...form, englishMeaning: e.target.value })}
                placeholder="library"
                className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm"
              />
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-text-muted">
                  JLPT Level
                </span>
                <select
                  value={form.jlptLevel}
                  onChange={(e) => setForm({ ...form, jlptLevel: e.target.value as JLPTLevel })}
                  className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm"
                >
                  {(['N5', 'N4', 'N3', 'N2', 'N1'] as JLPTLevel[]).map((lvl) => (
                    <option key={lvl} value={lvl}>
                      JLPT {lvl}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-text-muted">
                  Tags (comma separated)
                </span>
                <input
                  type="text"
                  value={form.tagsText}
                  onChange={(e) => setForm({ ...form, tagsText: e.target.value })}
                  placeholder="Daily, Travel"
                  className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm"
                />
              </label>
            </div>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-text-muted">
                Example Sentence (Japanese)
              </span>
              <input
                type="text"
                value={form.exampleSentence}
                onChange={(e) => setForm({ ...form, exampleSentence: e.target.value })}
                placeholder="毎日図書館で日本語を勉強します。"
                className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm font-jp"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-text-muted">
                Example Translation (Burmese)
              </span>
              <input
                type="text"
                value={form.exampleTranslation}
                onChange={(e) => setForm({ ...form, exampleTranslation: e.target.value })}
                placeholder="နေ့တိုင်း စာကြည့်တိုက်မှာ ဂျပန်စာ လေ့လာပါတယ်။"
                className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm font-mm"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-xs font-medium text-text-muted">
                Source Material (Optional)
              </span>
              <select
                value={form.sourceMaterialTitle}
                onChange={(e) => setForm({ ...form, sourceMaterialTitle: e.target.value })}
                className="w-full h-11 px-3 rounded-xl bg-surface-2 border border-line text-sm"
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
                className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium bg-surface-2"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="min-h-[44px] px-5 py-2 rounded-xl text-sm font-semibold bg-accent text-on-accent"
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
