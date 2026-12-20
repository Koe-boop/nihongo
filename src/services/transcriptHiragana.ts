import { batchConvertJapaneseToHiragana } from './japaneseMorphology';
import type { ParsedTranscriptImportItem } from '../utils/subtitleParser';

export interface TranscriptHiraganaResult {
  items: ParsedTranscriptImportItem[];
  unresolvedCount: number;
}

const JAPANESE_SCRIPT = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/u;
const UNRESOLVED_KANJI = /[\u3400-\u9fff\uf900-\ufaff]/u;
const CONVERSION_BATCH_SIZE = 64;

/** Fill only missing readings. Existing manual readings and all source fields remain intact. */
export async function addMissingTranscriptHiragana(
  input: readonly ParsedTranscriptImportItem[],
): Promise<TranscriptHiraganaResult> {
  const items = input.map((item) => ({ ...item }));
  const pending = items.flatMap((item, index) => {
    const japanese = item.japanese ?? item.text;
    return !item.hiragana?.trim() && JAPANESE_SCRIPT.test(japanese)
      ? [{ index, japanese }]
      : [];
  });

  let unresolvedCount = 0;
  for (let offset = 0; offset < pending.length; offset += CONVERSION_BATCH_SIZE) {
    const batch = pending.slice(offset, offset + CONVERSION_BATCH_SIZE);
    const results = await batchConvertJapaneseToHiragana(
      batch.map(({ japanese }) => japanese),
      { preserveKatakana: false },
    );

    results.forEach((result, batchIndex) => {
      if (UNRESOLVED_KANJI.test(result.hiragana)) {
        unresolvedCount += 1;
        return;
      }
      items[batch[batchIndex].index].hiragana = result.hiragana;
    });

    if (offset + batch.length < pending.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  return { items, unresolvedCount };
}
