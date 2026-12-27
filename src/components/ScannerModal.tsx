"use client";

import {
  Fragment,
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  CaseSensitive,
  Check,
  Copy,
  CornerDownRight,
  FilePlus2,
  Loader2,
  Pencil,
  Save,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { NoteRecord, ScannerMatch } from "@/types/vault";
import { runBooleanScanner } from "@/lib/scanner";

interface ScannerModalProps {
  open: boolean;
  allNotes: NoteRecord[];
  openNoteIds: string[];
  activeNoteId: string | null;
  onJumpToMatch: (match: ScannerMatch) => void;
  onUpdateMatch?: (
    match: ScannerMatch,
    nextBlock: string | null
  ) => Promise<{ ok: boolean; error?: string }>;
  onExportMatchesToNote: (title: string, content: string) => void;
  onClose: () => void;
}

const URL_SPLIT_REGEX = /(https?:\/\/[^\s)<>"]+)/g;
const INITIAL_BATCH = 200;
const FRAME_BATCH = 300;
const AUTO_RENDER_CAP = 2500;

function compileHighlightRegex(terms: string[], caseSensitive: boolean): RegExp | null {
  const cleanedTerms = Array.from(new Set(terms.filter(Boolean)));
  if (cleanedTerms.length === 0) return null;
  return new RegExp(
    `(${cleanedTerms
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|")})`,
    caseSensitive ? "g" : "gi"
  );
}

function renderHighlightedText(text: string, termRegex: RegExp | null) {
  const highlightSegment = (segment: string, keyPrefix: string) => {
    if (!termRegex) return segment;
    const parts = segment.split(termRegex);
    return parts.map((part, i) =>
      i % 2 === 1 ? (
        <mark
          key={`${keyPrefix}-m-${i}`}
          className="bg-amber-500/80 text-[#0b0e14] px-1 rounded font-semibold"
        >
          {part}
        </mark>
      ) : (
        <Fragment key={`${keyPrefix}-t-${i}`}>{part}</Fragment>
      )
    );
  };

  const urlParts = text.split(URL_SPLIT_REGEX);
  return urlParts.map((chunk, idx) => {
    if (idx % 2 === 1) {
      return (
        <a
          key={`url-${idx}`}
          href={chunk}
          target="_blank"
          rel="noopener noreferrer"
          className="text-sky-400 hover:text-sky-300 underline break-all"
        >
          {highlightSegment(chunk, `u-${idx}`)}
        </a>
      );
    }
    return <Fragment key={`txt-${idx}`}>{highlightSegment(chunk, `p-${idx}`)}</Fragment>;
  });
}

interface ScannerMatchCardProps {
  match: ScannerMatch;
  index: number;
  cardKey: string;
  termRegex: RegExp | null;
  isCopied: boolean;
  isEditing: boolean;
  canEdit: boolean;
  busy: boolean;
  draftText: string;
  editError: string;
  confirmDelete: boolean;
  onDraftChange: (value: string) => void;
  onStartEdit: (cardKey: string, content: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (match: ScannerMatch) => void | Promise<void>;
  onRequestDelete: () => void;
  onConfirmDelete: (match: ScannerMatch) => void | Promise<void>;
  onCopy: (key: string, text: string) => void;
  onJump: (match: ScannerMatch) => void;
}

const ScannerMatchCard = memo(function ScannerMatchCard({
  match,
  index,
  cardKey,
  termRegex,
  isCopied,
  isEditing,
  canEdit,
  busy,
  draftText,
  editError,
  confirmDelete,
  onDraftChange,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onRequestDelete,
  onConfirmDelete,
  onCopy,
  onJump,
}: ScannerMatchCardProps) {
  const rowCount = isEditing ? Math.min(12, Math.max(2, draftText.split("\n").length + 1)) : 2;

  return (
    <div
      className={`rounded-lg bg-[#131820] border p-3.5 transition-colors ${
        isEditing ? "border-emerald-500/60" : "border-[#262e3a] hover:border-[#3c485a]"
      }`}
    >
      {isEditing ? (
        <div className="space-y-2.5">
          <textarea
            value={draftText}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent.stopImmediatePropagation();
                if (!busy) onCancelEdit();
              } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent.stopImmediatePropagation();
                if (!busy) onSaveEdit(match);
              } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                if (!busy) onSaveEdit(match);
              }
            }}
            rows={rowCount}
            autoFocus
            disabled={busy}
            className="w-full px-3 py-2 rounded-lg bg-[#0b0e14] border border-[#30363d] focus:border-emerald-500 font-mono text-[13px] leading-relaxed text-[#e6edf3] outline-none resize-y disabled:opacity-60"
          />

          {editError ? (
            <p className="text-[11px] text-rose-400">{editError}</p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[11px] font-mono text-[#8b949e]">
              <span className="text-[#6e7681]">#{index + 1}</span>
              <span className="px-1.5 py-0.5 rounded bg-[#1b222c] text-[#c9d1d9]">
                {match.noteFolder ? `${match.noteFolder} / ` : ""}
                {match.noteTitle}
              </span>
              <span>Ln {match.lineNumber}</span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {confirmDelete ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onConfirmDelete(match)}
                  className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Confirm Delete</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={onRequestDelete}
                  className="px-2 py-1 rounded bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/25 text-[11px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Delete</span>
                </button>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={onCancelEdit}
                className="px-2 py-1 rounded bg-[#1b222c] hover:bg-[#262f3f] text-[#c9d1d9] text-[11px] cursor-pointer disabled:opacity-40"
              >
                Cancel
              </button>

              <button
                type="button"
                disabled={busy}
                onClick={() => onSaveEdit(match)}
                title="Save change (Cmd/Ctrl+Enter)"
                className="px-2.5 py-1 rounded bg-emerald-500 hover:bg-emerald-400 text-[#0b0e14] font-semibold text-[11px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
              >
                {busy ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Save className="w-3 h-3" />
                )}
                <span>{busy ? "Saving..." : "Save"}</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="font-mono text-[13px] leading-relaxed text-[#e6edf3] whitespace-pre-wrap break-words">
            {renderHighlightedText(match.content, termRegex)}
          </div>

          <div className="mt-3 pt-2.5 border-t border-[#1e2530] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[11px] font-mono text-[#8b949e]">
              <span className="text-[#6e7681]">#{index + 1}</span>
              <span className="px-1.5 py-0.5 rounded bg-[#1b222c] text-[#c9d1d9]">
                {match.noteFolder ? `${match.noteFolder} / ` : ""}
                {match.noteTitle}
              </span>
              <span>Ln {match.lineNumber}</span>
            </div>

            <div className="flex items-center gap-1.5">
              {canEdit ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onStartEdit(cardKey, match.content)}
                  className="px-2 py-1 rounded bg-[#1b222c] hover:bg-[#262f3f] text-[#c9d1d9] text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-40"
                >
                  <Pencil className="w-3 h-3" />
                  <span>Edit</span>
                </button>
              ) : null}

              <button
                type="button"
                onClick={() => onCopy(cardKey, match.content)}
                className="px-2 py-1 rounded bg-[#1b222c] hover:bg-[#262f3f] text-[#c9d1d9] text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors"
              >
                {isCopied ? (
                  <>
                    <Check className="w-3 h-3 text-emerald-400" />
                    <span className="text-emerald-400">Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    <span>Copy</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => onJump(match)}
                className="px-2 py-1 rounded bg-[#1f6feb]/20 hover:bg-[#1f6feb]/35 text-sky-300 border border-[#1f6feb]/30 text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors"
              >
                <CornerDownRight className="w-3 h-3" />
                <span>Jump to</span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
});

export default function ScannerModal({
  open,
  allNotes,
  openNoteIds,
  activeNoteId,
  onJumpToMatch,
  onUpdateMatch,
  onExportMatchesToNote,
  onClose,
}: ScannerModalProps) {
  const [allInput, setAllInput] = useState("");
  const [anyInput, setAnyInput] = useState("");
  const [excludeInput, setExcludeInput] = useState("");
  const [scope, setScope] = useState<"current" | "open" | "all">("current");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftText, setDraftText] = useState("");
  const [editError, setEditError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const allInputRef = useRef<HTMLInputElement | null>(null);
  const resultsRef = useRef<HTMLDivElement | null>(null);

  const deferredAll = useDeferredValue(allInput);
  const deferredAny = useDeferredValue(anyInput);
  const deferredExclude = useDeferredValue(excludeInput);

  useEffect(() => {
    if (open) {
      setEditingKey(null);
      setEditError("");
      setConfirmDelete(false);
      requestAnimationFrame(() => allInputRef.current?.focus());
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !editingKey && !savingEdit) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, editingKey, savingEdit, onClose]);

  const { matches, totalBlocks, highlightTerms } = useMemo(() => {
    if (!open) {
      return { matches: [], totalBlocks: 0, highlightTerms: [] };
    }
    return runBooleanScanner(allNotes, openNoteIds, activeNoteId, {
      all: deferredAll,
      any: deferredAny,
      exclude: deferredExclude,
      scope,
      caseSensitive,
    });
  }, [
    open,
    allNotes,
    openNoteIds,
    activeNoteId,
    deferredAll,
    deferredAny,
    deferredExclude,
    scope,
    caseSensitive,
  ]);

  const termRegex = useMemo(
    () => compileHighlightRegex(highlightTerms, caseSensitive),
    [highlightTerms, caseSensitive]
  );

  const queryKey = `${scope}\0${caseSensitive}\0${deferredAll}\0${deferredAny}\0${deferredExclude}`;
  const prevQueryKeyRef = useRef(queryKey);
  const savedScrollTopRef = useRef(0);

  const [renderState, setRenderState] = useState<{
    source: ScannerMatch[];
    limit: number;
    showAll: boolean;
  }>({ source: matches, limit: INITIAL_BATCH, showAll: false });

  useEffect(() => {
    if (!open) return;
    if (renderState.source !== matches) {
      const queryChanged = prevQueryKeyRef.current !== queryKey;
      prevQueryKeyRef.current = queryKey;

      if (queryChanged) {
        savedScrollTopRef.current = 0;
        if (resultsRef.current) {
          resultsRef.current.scrollTop = 0;
        }
        setRenderState({ source: matches, limit: INITIAL_BATCH, showAll: false });
      } else {
        setRenderState((prev) => ({
          source: matches,
          limit: Math.max(INITIAL_BATCH, Math.min(prev.limit, matches.length)),
          showAll: prev.showAll,
        }));
        const targetScroll = savedScrollTopRef.current;
        if (targetScroll > 0) {
          requestAnimationFrame(() => {
            if (resultsRef.current && resultsRef.current.scrollTop === 0) {
              resultsRef.current.scrollTop = targetScroll;
            }
          });
        }
      }
      return;
    }
    const target = renderState.showAll
      ? matches.length
      : Math.min(matches.length, AUTO_RENDER_CAP);
    if (renderState.limit >= target) return;

    const frameId = requestAnimationFrame(() => {
      setRenderState((prev) =>
        prev.source === matches
          ? { ...prev, limit: Math.min(prev.limit + FRAME_BATCH, target) }
          : prev
      );
    });
    return () => cancelAnimationFrame(frameId);
  }, [open, matches, queryKey, renderState]);

  const handleCopy = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // Ignore clipboard failures
    }
  }, []);

  const handleJump = useCallback(
    (match: ScannerMatch) => {
      onJumpToMatch(match);
      onClose();
    },
    [onJumpToMatch, onClose]
  );

  const handleCopyAll = useCallback(async () => {
    if (matches.length === 0) return;
    try {
      await navigator.clipboard.writeText(matches.map((m) => m.content).join("\n\n"));
      setCopiedAll(true);
      setTimeout(() => setCopiedAll(false), 1500);
    } catch {
      // Ignore clipboard failures
    }
  }, [matches]);

  const handleStartEdit = useCallback((cardKey: string, content: string) => {
    setEditingKey(cardKey);
    setDraftText(content);
    setEditError("");
    setConfirmDelete(false);
  }, []);

  const handleCancelEdit = useCallback(() => {
    setEditingKey(null);
    setEditError("");
    setConfirmDelete(false);
  }, []);

  const handleRequestDelete = useCallback(() => {
    setConfirmDelete(true);
  }, []);

  const handleSaveEdit = useCallback(
    async (match: ScannerMatch) => {
      if (!onUpdateMatch || savingEdit) return;
      const trimmed = draftText.replace(/\r\n/g, "\n").trim();
      if (trimmed === match.content) {
        setEditingKey(null);
        setEditError("");
        return;
      }
      setSavingEdit(true);
      setEditError("");
      const res = await onUpdateMatch(match, trimmed.length > 0 ? trimmed : null);
      setSavingEdit(false);
      if (res.ok) {
        setEditingKey(null);
        setConfirmDelete(false);
      } else {
        setEditError(res.error || "Could not update block.");
      }
    },
    [onUpdateMatch, savingEdit, draftText]
  );

  const handleConfirmDelete = useCallback(
    async (match: ScannerMatch) => {
      if (!onUpdateMatch || savingEdit) return;
      setSavingEdit(true);
      setEditError("");
      const res = await onUpdateMatch(match, null);
      setSavingEdit(false);
      if (res.ok) {
        setEditingKey(null);
        setConfirmDelete(false);
      } else {
        setEditError(res.error || "Could not delete block.");
      }
    },
    [onUpdateMatch, savingEdit]
  );

  if (!open) return null;

  const hasCriteria = Boolean(allInput.trim() || anyInput.trim() || excludeInput.trim());
  const effectiveLimit = renderState.source === matches ? renderState.limit : INITIAL_BATCH;
  const effectiveShowAll = renderState.source === matches ? renderState.showAll : false;
  const visibleMatches = matches.slice(0, effectiveLimit);
  const autoTarget = effectiveShowAll
    ? matches.length
    : Math.min(matches.length, AUTO_RENDER_CAP);

  const handleExport = () => {
    if (matches.length === 0) return;
    const summaryLabel = [allInput.trim(), anyInput.trim()].filter(Boolean).join(" ") || "scan";
    const tabTitle = `scan-${summaryLabel.slice(0, 18).replace(/[^a-zA-Z0-9_-]+/g, "-")}.txt`;
    const body = matches.map((m) => m.content).join("\n\n");
    onExportMatchesToNote(tabTitle, body);
    onClose();
  };

  return (
    <div
      data-testid="scanner-backdrop"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !editingKey && !savingEdit) {
          onClose();
        }
      }}
    >
      <div
        className="w-full max-w-3xl h-[85vh] max-h-[760px] rounded-xl bg-[#131820] border border-[#30363d] shadow-2xl shadow-black/70 flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-b border-[#262e3a] bg-[#161b22]">
          <div className="flex items-center gap-2.5">
            <Search className="w-4 h-4 text-amber-400" />
            <h2 className="text-sm font-semibold text-white">Boolean Block Scanner</h2>
          </div>

          <div className="flex items-center gap-2">
            {/* Scope Toggle: Current / Open Tabs / All Account Notes */}
            <div className="flex items-center p-0.5 rounded-lg bg-[#0d1117] border border-[#2b323d] text-xs">
              <button
                type="button"
                onClick={() => setScope("current")}
                className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                  scope === "current"
                    ? "bg-[#21262d] text-white font-medium"
                    : "text-[#8b949e] hover:text-white"
                }`}
              >
                Current
              </button>
              <button
                type="button"
                onClick={() => setScope("open")}
                className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                  scope === "open"
                    ? "bg-[#21262d] text-white font-medium"
                    : "text-[#8b949e] hover:text-white"
                }`}
              >
                Open ({openNoteIds.length})
              </button>
              <button
                type="button"
                onClick={() => setScope("all")}
                className={`px-2 py-1 rounded-md transition-colors cursor-pointer ${
                  scope === "all"
                    ? "bg-[#21262d] text-white font-medium"
                    : "text-[#8b949e] hover:text-white"
                }`}
              >
                All Notes ({allNotes.length})
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              title="Close (Esc)"
              className="p-1.5 rounded-lg text-[#8b949e] hover:bg-[#21262d] hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Criteria Form */}
        <div className="p-4 bg-[#0f131a] border-b border-[#262e3a] space-y-3">
          <div className="grid grid-cols-1 gap-2.5">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-semibold uppercase tracking-wider text-[#8b949e]">
                  Must contain ALL criteria
                </label>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400">
                  AND
                </span>
              </div>
              <input
                ref={allInputRef}
                type="text"
                value={allInput}
                onChange={(e) => setAllInput(e.target.value)}
                placeholder="Comma-separated terms, e.g. alpha, beta"
                className="w-full px-3 py-2 rounded-lg bg-[#0b0e14] border border-[#2b323d] focus:border-emerald-500/70 text-xs font-mono text-white placeholder-[#484f58] outline-none"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-semibold uppercase tracking-wider text-[#8b949e]">
                    Can contain ANY criteria
                  </label>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-400">
                    OR
                  </span>
                </div>
                <input
                  type="text"
                  value={anyInput}
                  onChange={(e) => setAnyInput(e.target.value)}
                  placeholder="Comma-separated, e.g. idea, todo"
                  className="w-full px-3 py-2 rounded-lg bg-[#0b0e14] border border-[#2b323d] focus:border-sky-500/70 text-xs font-mono text-white placeholder-[#484f58] outline-none"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-semibold uppercase tracking-wider text-[#8b949e]">
                    Must EXCLUDE criteria
                  </label>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-400">
                    NOT
                  </span>
                </div>
                <input
                  type="text"
                  value={excludeInput}
                  onChange={(e) => setExcludeInput(e.target.value)}
                  placeholder="Comma-separated, e.g. archived, draft"
                  className="w-full px-3 py-2 rounded-lg bg-[#0b0e14] border border-[#2b323d] focus:border-rose-500/70 text-xs font-mono text-white placeholder-[#484f58] outline-none"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="text-xs text-[#8b949e]">
              {hasCriteria ? (
                <span>
                  Found{" "}
                  <strong className="text-white font-mono">
                    {matches.length.toLocaleString()}
                  </strong>{" "}
                  matching {matches.length === 1 ? "entry" : "entries"} out of{" "}
                  {totalBlocks.toLocaleString()} blocks
                </span>
              ) : (
                <span>{totalBlocks.toLocaleString()} paragraph blocks indexed</span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setCaseSensitive((v) => !v)}
                className={`px-2 py-1 rounded-md text-xs inline-flex items-center gap-1 border transition-colors cursor-pointer ${
                  caseSensitive
                    ? "bg-[#1f6feb]/20 border-[#1f6feb] text-sky-300"
                    : "bg-[#161b22] border-[#2b323d] text-[#8b949e] hover:text-white"
                }`}
              >
                <CaseSensitive className="w-3.5 h-3.5" />
                <span>Case</span>
              </button>

              {matches.length > 0 ? (
                <>
                  <button
                    type="button"
                    onClick={() => void handleCopyAll()}
                    className="px-2.5 py-1 rounded-md text-xs inline-flex items-center gap-1.5 bg-[#1b222c] hover:bg-[#262f3f] text-[#c9d1d9] border border-[#2b323d] cursor-pointer transition-colors"
                  >
                    {copiedAll ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                        <span className="text-emerald-400">Copied All</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Copy All</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={handleExport}
                    className="px-2.5 py-1 rounded-md text-xs inline-flex items-center gap-1.5 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 cursor-pointer transition-colors"
                  >
                    <FilePlus2 className="w-3.5 h-3.5" />
                    <span>Save Matches to New Note</span>
                  </button>
                </>
              ) : null}

              {hasCriteria ? (
                <button
                  type="button"
                  onClick={() => {
                    setAllInput("");
                    setAnyInput("");
                    setExcludeInput("");
                    allInputRef.current?.focus();
                  }}
                  className="px-2.5 py-1 rounded-md text-xs inline-flex items-center gap-1 bg-[#161b22] hover:bg-[#21262d] text-[#8b949e] hover:text-white border border-[#2b323d] cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Clear</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>

        {/* Results */}
        <div
          ref={resultsRef}
          data-testid="scanner-results"
          onScroll={(e) => {
            savedScrollTopRef.current = e.currentTarget.scrollTop;
          }}
          className="flex-1 overflow-y-auto p-4 space-y-3 bg-[#0b0e14]"
        >
          {!hasCriteria ? (
            <div className="h-full flex flex-col items-center justify-center text-center text-[#6e7681] space-y-2 py-12">
              <Search className="w-8 h-8 opacity-30" />
              <p className="text-sm text-[#8b949e]">
                Enter comma-separated keywords in AND, OR, or NOT above.
              </p>
              <p className="text-xs max-w-md">
                Switch scope to All Notes to search across every encrypted note in your account instantly.
              </p>
            </div>
          ) : matches.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center text-[#6e7681] py-12">
              <p className="text-sm text-[#8b949e]">No matching entries found.</p>
            </div>
          ) : (
            visibleMatches.map((match, idx) => {
              const cardKey = `${match.noteId}-${match.startOffset}`;
              const isEditingThis = editingKey === cardKey;
              return (
                <ScannerMatchCard
                  key={cardKey}
                  match={match}
                  index={idx}
                  cardKey={cardKey}
                  termRegex={termRegex}
                  isCopied={copiedKey === cardKey}
                  isEditing={isEditingThis}
                  canEdit={Boolean(onUpdateMatch)}
                  busy={savingEdit}
                  draftText={isEditingThis ? draftText : ""}
                  editError={isEditingThis ? editError : ""}
                  confirmDelete={isEditingThis ? confirmDelete : false}
                  onDraftChange={setDraftText}
                  onStartEdit={handleStartEdit}
                  onCancelEdit={handleCancelEdit}
                  onSaveEdit={handleSaveEdit}
                  onRequestDelete={handleRequestDelete}
                  onConfirmDelete={handleConfirmDelete}
                  onCopy={handleCopy}
                  onJump={handleJump}
                />
              );
            })
          )}
          {visibleMatches.length < autoTarget ? (
            <p className="text-center text-xs text-[#6e7681] py-2 font-mono">
              Loading matches ({visibleMatches.length.toLocaleString()} /{" "}
              {matches.length.toLocaleString()})...
            </p>
          ) : matches.length > visibleMatches.length ? (
            <div className="flex items-center justify-center gap-3 py-2">
              <span className="text-xs text-[#6e7681]">
                Showing {visibleMatches.length.toLocaleString()} of{" "}
                {matches.length.toLocaleString()} matches.
              </span>
              <button
                type="button"
                onClick={() =>
                  setRenderState((prev) =>
                    prev.source === matches ? { ...prev, showAll: true } : prev
                  )
                }
                className="px-2.5 py-1 rounded-md text-xs bg-[#1b222c] hover:bg-[#262f3f] text-sky-300 border border-[#30363d] cursor-pointer transition-colors"
              >
                Show all {matches.length.toLocaleString()} matches
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
