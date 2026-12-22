/** Closed interval of completed steps with the same active player actions. */
export interface InputSpan {
  readonly first: number;
  readonly end: number;
  readonly label: string;
}

/** Spans are sorted and disjoint, so both endpoints increase together. */
function lowerBound(
  spans: readonly InputSpan[],
  matches: (span: InputSpan) => boolean,
  low = 0,
  high = spans.length,
) {
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (matches(spans[middle]!)) high = middle;
    else low = middle + 1;
  }
  return low;
}

export function inputAtStep(spans: readonly InputSpan[], step: number): InputSpan | undefined {
  const span = spans[lowerBound(spans, (item) => item.end >= step)];
  return span && span.first <= step ? span : undefined;
}

/** Drawing only. A pixel covering several inputs has no single action label. */
export function visibleInputs(
  spans: readonly InputSpan[],
  from: number,
  to: number,
  pixelsPerStep: number,
): readonly InputSpan[] {
  if (pixelsPerStep <= 0 || to < from) return [];
  const start = lowerBound(spans, (item) => item.end >= from);
  const stop = lowerBound(spans, (item) => item.first > to, start);
  if (pixelsPerStep >= 1 || stop - start <= 1) return spans.slice(start, stop);

  // Step N occupies (N - 1, N]. Group by midpoint so long holds keep their own clips.
  const lastPixel = Math.max(0, Math.ceil((to - from) * pixelsPerStep) - 1);
  const pixel = ({ first, end }: InputSpan) => {
    const middle = (first - 1 + end) / 2 - from;
    return Math.max(0, Math.min(lastPixel, Math.floor(middle * pixelsPerStep)));
  };
  const clips: InputSpan[] = [];
  let index = start;
  while (index < stop) {
    const span = spans[index++]!;
    const column = pixel(span);
    if (index === stop || pixel(spans[index]!) !== column) {
      clips.push(span);
      continue;
    }
    // Jump over dense runs instead of walking every step at overview zoom.
    index = lowerBound(spans, (item) => pixel(item) > column, index + 1, stop);
    clips.push({ first: span.first, end: spans[index - 1]!.end, label: "" });
  }
  return clips;
}
