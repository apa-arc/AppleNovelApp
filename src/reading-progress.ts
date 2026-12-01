/** Helpers for stable, paragraph-level reader position persistence. */
export function splitReadingText(value: string): string[] {
  return value.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
}

export function getReadingParagraphIndex(
  scrollOffset: number,
  maxScrollOffset: number,
  paragraphCount: number
): number {
  const count = Math.max(1, Math.floor(paragraphCount));
  if (count === 1 || maxScrollOffset <= 0) return 0;
  const ratio = Math.min(1, Math.max(0, scrollOffset / maxScrollOffset));
  return Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
}

export function getReadingScrollOffset(
  paragraphIndex: number,
  paragraphCount: number,
  maxScrollOffset: number
): number {
  const count = Math.max(1, Math.floor(paragraphCount));
  if (count === 1 || maxScrollOffset <= 0) return 0;
  const safeIndex = Math.min(count - 1, Math.max(0, Math.floor(paragraphIndex)));
  return (safeIndex / (count - 1)) * maxScrollOffset;
}

/** Keep the closest matching paragraph when switching a book to another source. */
export function getMatchingReadingParagraphIndex(
  previousContent: string,
  previousParagraphIndex: number,
  nextContent: string,
): number {
  const previous = splitReadingText(previousContent);
  const next = splitReadingText(nextContent);
  if (next.length === 0) return 0;
  if (previous.length === 0) return Math.min(next.length - 1, Math.max(0, Math.floor(previousParagraphIndex)));
  const fallback = Math.min(
    next.length - 1,
    Math.max(0, Math.round((Math.max(0, previousParagraphIndex) / Math.max(1, previous.length - 1)) * (next.length - 1))),
  );
  const anchor = previous[Math.min(previous.length - 1, Math.max(0, Math.floor(previousParagraphIndex)))];
  if (!anchor) return fallback;
  const normalize = (value: string) => value.replace(/\\s+/g, "").replace(/[，。！？、；：,.!?;:'\"“”‘’（）()【】\[\]《》<>…—-]/g, "");
  const normalizedAnchor = normalize(anchor);
  if (!normalizedAnchor) return fallback;
  const exact = next
    .map((paragraph, index) => ({ index, value: normalize(paragraph) }))
    .filter((item) => item.value === normalizedAnchor)
    .map((item) => item.index);
  if (exact.length) return exact.reduce((best, index) => Math.abs(index - fallback) < Math.abs(best - fallback) ? index : best, exact[0]);
  const prefix = normalizedAnchor.slice(0, Math.min(48, normalizedAnchor.length));
  if (prefix.length >= 24) {
    const partial = next.findIndex((paragraph) => normalize(paragraph).includes(prefix));
    if (partial >= 0) return partial;
  }
  return fallback;
}
