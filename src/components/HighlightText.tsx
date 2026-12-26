import { splitHighlightSegments } from '../utils/searchQuery';

interface HighlightTextProps {
  text: string;
  terms: string[];
}

export function HighlightText({ text, terms }: HighlightTextProps) {
  if (!terms || terms.length === 0) return <>{text}</>;
  const segments = splitHighlightSegments(text, terms);
  if (segments.length <= 1 && !segments[0]?.hit) return <>{text}</>;
  return (
    <>
      {segments.map((seg, i) =>
        seg.hit ? (
          <mark
            key={i}
            className="bg-amber-200/80 dark:bg-amber-500/35 text-slate-950 dark:text-amber-100 rounded-[2px] px-0.5"
          >
            {seg.text}
          </mark>
        ) : (
          <span key={i}>{seg.text}</span>
        )
      )}
    </>
  );
}
