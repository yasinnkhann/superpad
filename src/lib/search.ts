export interface SearchOptions {
  query: string;
  replaceText?: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  useRegex: boolean;
}

export interface SearchMatchSummary {
  total: number;
  currentIndex: number; // 1-based, 0 when none
  error?: string;
}

export interface MatchRange {
  from: number;
  to: number;
}

const MAX_MATCHES = 20_000;

export function compileSearchRegex(opts: SearchOptions): { regex: RegExp | null; error?: string } {
  if (!opts.query) return { regex: null };
  try {
    let source = opts.useRegex
      ? opts.query
      : opts.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (opts.wholeWord) {
      source = `\\b(?:${source})\\b`;
    }
    const flags = opts.caseSensitive ? "g" : "gi";
    return { regex: new RegExp(source, flags) };
  } catch (err) {
    return {
      regex: null,
      error: err instanceof Error ? err.message : "Invalid regex",
    };
  }
}

export function collectMatches(
  text: string,
  opts: SearchOptions
): { matches: MatchRange[]; error?: string } {
  if (!opts.query) return { matches: [] };

  // Fast indexOf path for plain substring queries (avoids RegExp overhead on large notes)
  if (!opts.useRegex && !opts.wholeWord) {
    const haystack = opts.caseSensitive ? text : text.toLowerCase();
    const needle = opts.caseSensitive ? opts.query : opts.query.toLowerCase();
    if (needle.length > 0 && haystack.length === text.length) {
      const matches: MatchRange[] = [];
      let fromIndex = 0;
      while (fromIndex <= haystack.length - needle.length) {
        const idx = haystack.indexOf(needle, fromIndex);
        if (idx === -1) break;
        matches.push({ from: idx, to: idx + needle.length });
        fromIndex = idx + needle.length;
        if (matches.length > MAX_MATCHES) break;
      }
      return { matches };
    }
  }

  const { regex, error } = compileSearchRegex(opts);
  if (error) return { matches: [], error };
  if (!regex) return { matches: [] };

  const matches: MatchRange[] = [];
  let m: RegExpExecArray | null;
  let guard = 0;
  while ((m = regex.exec(text)) !== null) {
    if (m[0].length === 0) {
      regex.lastIndex++;
      if (regex.lastIndex > text.length) break;
      continue;
    }
    matches.push({ from: m.index, to: m.index + m[0].length });
    if (++guard > MAX_MATCHES) break;
  }
  return { matches };
}
