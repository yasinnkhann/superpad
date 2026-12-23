"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Clock,
  FileCode2,
  FilePlus2,
  FileText,
  Folder,
  FolderInput,
  GitCompareArrows,
  History,
  Loader2,
  Pencil,
  PlusCircle,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type {
  ActivityEntry,
  EncryptedActivityDTO,
  EncryptedRevisionDTO,
  NoteMetadata,
  NoteRecord,
  NoteRevisionSummary,
} from "@/types/vault";
import { normalizeNoteMetadata } from "@/types/vault";
import { decryptWithKey } from "@/lib/crypto";
import {
  type LineDiffResult,
  collapseDiffContext,
  computeLineDiff,
  formatRelativeTime,
  normalizeActivityPayload,
} from "@/lib/diff";
import { formatBytes } from "@/lib/scanner";

export type HistoryDrawerTab = "activity" | "note";
type ActivityFilter = "all" | "created" | "edited" | "trash" | "recent";
type RecentSort = "created" | "updated";

interface HistoryDrawerProps {
  open: boolean;
  initialTab?: HistoryDrawerTab;
  noteId: string | null;
  noteTitle: string;
  notes: NoteRecord[];
  trashedNoteIds: Set<string>;
  encryptionKey: CryptoKey | null;
  onSelectNote: (noteId: string) => void;
  onRestoreIntoActive: (content: string) => void;
  onCreateCopyFromRevision: (meta: NoteMetadata, content: string, version: number) => void;
  onClose: () => void;
}

interface DecryptedRevision {
  version: number;
  createdAt: number;
  meta: NoteMetadata;
  content: string;
  prevVersion: number | null;
  diff: LineDiffResult | null;
}

function getDayLabel(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfEntry = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfEntry) / 86_400_000);
  if (dayDiff === 0) return "Today";
  if (dayDiff === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

function ActionBadge({ action }: { action: ActivityEntry["action"] }) {
  switch (action) {
    case "created":
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-500/25 shrink-0">
          <PlusCircle className="w-2.5 h-2.5" />
          Created
        </span>
      );
    case "edited":
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-sky-500/15 text-sky-300 border border-sky-500/25 shrink-0">
          <GitCompareArrows className="w-2.5 h-2.5" />
          Edited
        </span>
      );
    case "renamed":
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-500/15 text-amber-300 border border-amber-500/25 shrink-0">
          <Pencil className="w-2.5 h-2.5" />
          Renamed
        </span>
      );
    case "moved":
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-cyan-500/15 text-cyan-300 border border-cyan-500/25 shrink-0">
          <FolderInput className="w-2.5 h-2.5" />
          Moved
        </span>
      );
    case "trashed":
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-rose-500/15 text-rose-300 border border-rose-500/25 shrink-0">
          <Trash2 className="w-2.5 h-2.5" />
          Trashed
        </span>
      );
    case "restored":
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-violet-500/15 text-violet-300 border border-violet-500/25 shrink-0">
          <RotateCcw className="w-2.5 h-2.5" />
          Restored
        </span>
      );
    case "deleted":
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium bg-rose-950/60 text-rose-400 border border-rose-500/30 shrink-0">
          <Trash2 className="w-2.5 h-2.5" />
          Deleted
        </span>
      );
  }
}

export default function HistoryDrawer({
  open,
  initialTab = "activity",
  noteId,
  noteTitle,
  notes,
  trashedNoteIds,
  encryptionKey,
  onSelectNote,
  onRestoreIntoActive,
  onCreateCopyFromRevision,
  onClose,
}: HistoryDrawerProps) {
  const [activeTab, setActiveTab] = useState<HistoryDrawerTab>(initialTab);

  // Activity Feed State
  const [activities, setActivities] = useState<ActivityEntry[]>([]);
  const [loadingActivity, setLoadingActivity] = useState(false);
  const [activityError, setActivityError] = useState("");
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>("all");
  const [activityQuery, setActivityQuery] = useState("");
  const [recentSort, setRecentSort] = useState<RecentSort>("created");
  const [undecryptableCount, setUndecryptableCount] = useState(0);

  // Per-Note Revision (Time Machine) State
  const [revisions, setRevisions] = useState<NoteRevisionSummary[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loadingRev, setLoadingRev] = useState(false);
  const [preview, setPreview] = useState<DecryptedRevision | null>(null);
  const [revViewMode, setRevViewMode] = useState<"diff" | "full">("diff");
  const [revError, setRevError] = useState("");

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab === "note" && noteId ? "note" : "activity");
    }
  }, [open, initialTab, noteId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const loadActivities = useCallback(async () => {
    if (!encryptionKey) return;
    setLoadingActivity(true);
    setActivityError("");
    setUndecryptableCount(0);
    try {
      const res = await fetch("/api/activity", { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to load activity");
      const data = (await res.json()) as { entries?: EncryptedActivityDTO[] };
      const rawEntries = Array.isArray(data.entries) ? data.entries : [];

      let failed = 0;
      const decrypted = await Promise.all(
        rawEntries.map(async (dto): Promise<ActivityEntry | null> => {
          try {
            const json = await decryptWithKey(dto.encryptedPayload, encryptionKey);
            const payload = normalizeActivityPayload(JSON.parse(json));
            if (!payload) {
              failed++;
              return null;
            }
            return {
              id: dto.id,
              createdAt: dto.createdAt,
              ...payload,
            };
          } catch {
            failed++;
            return null;
          }
        })
      );

      setActivities(decrypted.filter((e): e is ActivityEntry => e !== null));
      setUndecryptableCount(failed);
    } catch {
      setActivityError("Could not load activity history.");
    } finally {
      setLoadingActivity(false);
    }
  }, [encryptionKey]);

  useEffect(() => {
    if (!open || activeTab !== "activity") return;
    void loadActivities();
  }, [open, activeTab, loadActivities]);

  useEffect(() => {
    if (!open || activeTab !== "note" || !noteId) return;
    let cancelled = false;
    setLoadingList(true);
    setRevError("");
    setSelectedId(null);
    setPreview(null);

    fetch(`/api/notes/${encodeURIComponent(noteId)}/revisions`, { cache: "no-store" })
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        setRevisions(Array.isArray(data.revisions) ? data.revisions : []);
      })
      .catch(() => {
        if (!cancelled) setRevError("Could not load revision history.");
      })
      .finally(() => {
        if (!cancelled) setLoadingList(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, activeTab, noteId]);

  const fetchDecryptedRevision = async (
    targetNoteId: string,
    revId: string
  ): Promise<{ rev: EncryptedRevisionDTO; meta: NoteMetadata; content: string }> => {
    if (!encryptionKey) throw new Error("Missing encryption key");
    const res = await fetch(
      `/api/notes/${encodeURIComponent(targetNoteId)}/revisions/${encodeURIComponent(revId)}`,
      { cache: "no-store" }
    );
    if (!res.ok) throw new Error("Failed to fetch snapshot");
    const data = (await res.json()) as { revision: EncryptedRevisionDTO };
    const [metaJson, content] = await Promise.all([
      decryptWithKey(data.revision.encryptedMeta, encryptionKey),
      decryptWithKey(data.revision.encryptedContent, encryptionKey),
    ]);
    const meta = normalizeNoteMetadata(JSON.parse(metaJson), noteTitle);
    return { rev: data.revision, meta, content };
  };

  const handleSelectRevision = async (rev: NoteRevisionSummary, index: number) => {
    if (!noteId || !encryptionKey) return;
    setSelectedId(rev.id);
    setLoadingRev(true);
    setRevError("");
    setPreview(null);

    const prevRev = index + 1 < revisions.length ? revisions[index + 1] : null;

    try {
      const [current, previous] = await Promise.all([
        fetchDecryptedRevision(noteId, rev.id),
        prevRev
          ? fetchDecryptedRevision(noteId, prevRev.id).catch(() => null)
          : Promise.resolve(null),
      ]);

      const diff = previous ? computeLineDiff(previous.content, current.content) : null;
      setPreview({
        version: current.rev.version,
        createdAt: current.rev.createdAt,
        meta: current.meta,
        content: current.content,
        prevVersion: previous ? previous.rev.version : null,
        diff,
      });
      setRevViewMode(diff ? "diff" : "full");
    } catch {
      setRevError("Could not decrypt this revision snapshot with your active encryption key.");
    } finally {
      setLoadingRev(false);
    }
  };

  const liveNotesById = useMemo(() => {
    const map = new Map<string, NoteRecord>();
    for (const n of notes) map.set(n.id, n);
    return map;
  }, [notes]);

  const filteredActivities = useMemo(() => {
    const q = activityQuery.trim().toLowerCase();
    return activities.filter((entry) => {
      if (activityFilter === "created" && entry.action !== "created") return false;
      if (
        activityFilter === "edited" &&
        entry.action !== "edited" &&
        entry.action !== "renamed" &&
        entry.action !== "moved"
      ) {
        return false;
      }
      if (
        activityFilter === "trash" &&
        entry.action !== "trashed" &&
        entry.action !== "restored" &&
        entry.action !== "deleted"
      ) {
        return false;
      }
      if (!q) return true;
      const inTitle = entry.noteTitle.toLowerCase().includes(q);
      const inPrevTitle = entry.previousTitle?.toLowerCase().includes(q) ?? false;
      const inFolder = entry.noteFolder.toLowerCase().includes(q);
      const inLines = entry.addedLines?.some((l) => l.toLowerCase().includes(q)) ?? false;
      return inTitle || inPrevTitle || inFolder || inLines;
    });
  }, [activities, activityFilter, activityQuery]);

  const groupedActivities = useMemo(() => {
    const groups: { label: string; items: ActivityEntry[] }[] = [];
    for (const entry of filteredActivities) {
      const label = getDayLabel(entry.createdAt);
      const last = groups[groups.length - 1];
      if (!last || last.label !== label) {
        groups.push({ label, items: [entry] });
      } else {
        last.items.push(entry);
      }
    }
    return groups;
  }, [filteredActivities]);

  const recentNotes = useMemo(() => {
    const q = activityQuery.trim().toLowerCase();
    const list = notes.filter(
      (n) =>
        !q ||
        n.title.toLowerCase().includes(q) ||
        n.folder.toLowerCase().includes(q)
    );
    return [...list].sort((a, b) =>
      recentSort === "created" ? b.createdAt - a.createdAt : b.updatedAt - a.updatedAt
    );
  }, [notes, recentSort, activityQuery]);

  const collapsedDiff = useMemo(() => {
    if (!preview?.diff) return [];
    return collapseDiffContext(preview.diff.lines, 3);
  }, [preview?.diff]);

  if (!open) return null;

  const renderRecentNotesList = () => (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 pb-1">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[#8b949e]">
          {recentSort === "created" ? "Recently Created Notes" : "Recently Updated Notes"}
        </span>
        <div className="inline-flex items-center rounded-md bg-[#0b0e14] border border-[#262e3a] p-0.5 text-[10px]">
          <button
            type="button"
            onClick={() => setRecentSort("created")}
            className={`px-2 py-0.5 rounded cursor-pointer transition-colors ${
              recentSort === "created"
                ? "bg-[#21262d] text-white font-medium"
                : "text-[#8b949e] hover:text-white"
            }`}
          >
            Created
          </button>
          <button
            type="button"
            onClick={() => setRecentSort("updated")}
            className={`px-2 py-0.5 rounded cursor-pointer transition-colors ${
              recentSort === "updated"
                ? "bg-[#21262d] text-white font-medium"
                : "text-[#8b949e] hover:text-white"
            }`}
          >
            Updated
          </button>
        </div>
      </div>

      {recentNotes.length === 0 ? (
        <div className="py-8 text-center text-xs text-[#6e7681]">No matching notes found.</div>
      ) : (
        recentNotes.map((n) => {
          const ts = recentSort === "created" ? n.createdAt : n.updatedAt;
          return (
            <button
              key={`recent-${n.id}`}
              type="button"
              onClick={() => {
                onSelectNote(n.id);
                onClose();
              }}
              className="w-full text-left px-3 py-2.5 rounded-lg bg-[#131820] hover:bg-[#19202b] border border-[#21262d] hover:border-[#30363d] flex items-center justify-between gap-3 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-2 min-w-0">
                {n.language === "plain" ? (
                  <FileText className="w-3.5 h-3.5 text-[#6e7681] shrink-0" />
                ) : (
                  <FileCode2 className="w-3.5 h-3.5 text-emerald-400/80 shrink-0" />
                )}
                <span className="text-xs font-mono text-[#e6edf3] truncate">{n.title}</span>
                {n.folder ? (
                  <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-[#0b0e14] text-sky-300/90 border border-[#262e3a] shrink-0">
                    <Folder className="w-2.5 h-2.5" />
                    {n.folder}
                  </span>
                ) : null}
              </div>
              <span
                className="text-[11px] font-mono text-[#8b949e] shrink-0"
                title={new Date(ts).toLocaleString()}
              >
                {formatRelativeTime(ts)}
              </span>
            </button>
          );
        })
      )}
    </div>
  );

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex justify-end"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl h-full bg-[#11161e] border-l border-[#2b323d] shadow-2xl flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header with Mode Switcher */}
        <div className="px-4 py-3 border-b border-[#262e3a] bg-[#161b22] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="inline-flex items-center gap-1 rounded-lg bg-[#0e1218] border border-[#262e3a] p-0.5">
              <button
                type="button"
                onClick={() => setActiveTab("activity")}
                className={`px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                  activeTab === "activity"
                    ? "bg-[#21262d] text-white shadow-xs"
                    : "text-[#8b949e] hover:text-white"
                }`}
              >
                <Clock className="w-3.5 h-3.5 text-emerald-400" />
                <span>Recent Activity</span>
              </button>
              <button
                type="button"
                disabled={!noteId}
                onClick={() => setActiveTab("note")}
                title={
                  noteId
                    ? `Revision history for ${noteTitle}`
                    : "Open a note to view its revision history"
                }
                className={`px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors ${
                  !noteId
                    ? "opacity-40 cursor-not-allowed text-[#6e7681]"
                    : activeTab === "note"
                      ? "bg-[#21262d] text-white shadow-xs cursor-pointer"
                      : "text-[#8b949e] hover:text-white cursor-pointer"
                }`}
              >
                <History className="w-3.5 h-3.5 text-violet-400" />
                <span>This Note</span>
              </button>
            </div>

            {activeTab === "note" && noteId ? (
              <span className="text-xs font-mono text-violet-300 truncate hidden sm:inline">
                {noteTitle}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {activeTab === "activity" ? (
              <button
                type="button"
                onClick={() => void loadActivities()}
                disabled={loadingActivity}
                title="Refresh activity feed"
                className="p-1.5 rounded-lg text-[#8b949e] hover:bg-[#21262d] hover:text-white cursor-pointer disabled:opacity-40"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingActivity ? "animate-spin" : ""}`} />
              </button>
            ) : null}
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

        {/* TAB 1: Vault-Wide Recent Activity Feed */}
        {activeTab === "activity" ? (
          <div className="flex-1 flex flex-col min-h-0 bg-[#0b0e14]">
            {/* Filter & Search Bar */}
            <div className="px-4 py-2.5 border-b border-[#21262d] bg-[#0e1218] flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex flex-wrap items-center gap-1">
                {(
                  [
                    { id: "all", label: "All" },
                    { id: "created", label: "Created" },
                    { id: "edited", label: "Edited" },
                    { id: "trash", label: "Trash" },
                    { id: "recent", label: "Recent Notes" },
                  ] as { id: ActivityFilter; label: string }[]
                ).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() => setActivityFilter(pill.id)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                      activityFilter === pill.id
                        ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/35"
                        : "text-[#8b949e] hover:bg-[#1b222c] hover:text-white border border-transparent"
                    }`}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[#0b0e14] border border-[#262e3a] focus-within:border-[#3c485a] w-full sm:w-56">
                <Search className="w-3 h-3 text-[#6e7681] shrink-0" />
                <input
                  type="text"
                  value={activityQuery}
                  onChange={(e) => setActivityQuery(e.target.value)}
                  placeholder="Filter notes or added lines..."
                  className="flex-1 bg-transparent text-xs text-white placeholder-[#484f58] outline-none min-w-0"
                />
                {activityQuery ? (
                  <button
                    type="button"
                    onClick={() => setActivityQuery("")}
                    className="text-[#6e7681] hover:text-white cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                ) : null}
              </div>
            </div>

            {/* Feed Body */}
            <div className="flex-1 overflow-y-auto p-4 space-y-4">
              {activityFilter === "recent" ? (
                renderRecentNotesList()
              ) : loadingActivity && activities.length === 0 ? (
                <div className="flex items-center justify-center py-16 text-xs text-[#8b949e] gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
                  <span>Decrypting activity history locally...</span>
                </div>
              ) : activityError ? (
                <div className="flex flex-col items-center justify-center py-16 text-center space-y-2">
                  <AlertTriangle className="w-6 h-6 text-amber-400" />
                  <p className="text-xs text-[#c9d1d9]">{activityError}</p>
                </div>
              ) : activities.length === 0 ? (
                <div className="space-y-5">
                  <div className="rounded-xl bg-[#131820] border border-[#262e3a] p-4 flex items-start gap-3">
                    <Clock className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-white">
                        Activity tracking is ready
                      </p>
                      <p className="text-[11px] text-[#8b949e] leading-relaxed">
                        Every new note, save (with the exact lines added), rename, move, or delete
                        will be logged here end-to-end encrypted (latest 200 events). Below are
                        your existing notes by timestamp in the meantime.
                      </p>
                    </div>
                  </div>
                  {renderRecentNotesList()}
                </div>
              ) : filteredActivities.length === 0 ? (
                <div className="py-12 text-center text-xs text-[#6e7681]">
                  No activity entries match your filter.
                </div>
              ) : (
                <>
                  {undecryptableCount > 0 ? (
                    <div className="rounded-lg bg-amber-950/30 border border-amber-500/30 px-3 py-2 text-[11px] text-amber-300 flex items-center gap-2">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {undecryptableCount} older entr{undecryptableCount === 1 ? "y" : "ies"}{" "}
                        could not be decrypted with your active key.
                      </span>
                    </div>
                  ) : null}

                  {groupedActivities.map((group) => (
                    <div key={group.label} className="space-y-2">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-[#6e7681] px-1">
                        {group.label}
                      </div>
                      <div className="space-y-2">
                        {group.items.map((entry) => {
                          const liveNote = liveNotesById.get(entry.noteId);
                          const isInTrash = !liveNote && trashedNoteIds.has(entry.noteId);
                          const isOpenable = Boolean(liveNote);
                          const displayTitle = liveNote?.title ?? entry.noteTitle;
                          const displayFolder = liveNote ? liveNote.folder : entry.noteFolder;

                          return (
                            <div
                              key={entry.id}
                              onClick={() => {
                                if (isOpenable) {
                                  onSelectNote(entry.noteId);
                                  onClose();
                                }
                              }}
                              className={`rounded-lg border p-3 transition-colors space-y-2 ${
                                isOpenable
                                  ? "bg-[#131820] border-[#21262d] hover:border-[#3c485a] hover:bg-[#171d27] cursor-pointer"
                                  : "bg-[#11161d] border-[#1c222b] opacity-80"
                              }`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                  <ActionBadge action={entry.action} />
                                  <span className="text-xs font-mono font-medium text-white truncate max-w-[240px]">
                                    {displayTitle}
                                  </span>
                                  {displayFolder ? (
                                    <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-[#0b0e14] text-sky-300/90 border border-[#262e3a] shrink-0">
                                      <Folder className="w-2.5 h-2.5" />
                                      {displayFolder}
                                    </span>
                                  ) : null}
                                  {isInTrash ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-950/50 text-rose-300 border border-rose-500/25">
                                      In Trash
                                    </span>
                                  ) : !liveNote ? (
                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-[#1c222b] text-[#6e7681]">
                                      Deleted
                                    </span>
                                  ) : null}
                                </div>

                                <div className="flex items-center gap-2 shrink-0">
                                  {typeof entry.addedCount === "number" && entry.addedCount > 0 ? (
                                    <span className="text-[10px] font-mono text-emerald-400">
                                      +{entry.addedCount}
                                    </span>
                                  ) : null}
                                  {typeof entry.removedCount === "number" &&
                                  entry.removedCount > 0 ? (
                                    <span className="text-[10px] font-mono text-rose-400">
                                      -{entry.removedCount}
                                    </span>
                                  ) : null}
                                  <span
                                    className="text-[11px] font-mono text-[#6e7681]"
                                    title={new Date(entry.createdAt).toLocaleString()}
                                  >
                                    {formatRelativeTime(entry.createdAt)}
                                  </span>
                                </div>
                              </div>

                              {/* Rename / Move Details */}
                              {entry.previousTitle && entry.previousTitle !== entry.noteTitle ? (
                                <div className="text-[11px] font-mono text-[#8b949e] flex items-center gap-1.5 flex-wrap">
                                  <span className="line-through text-[#6e7681]">
                                    {entry.previousTitle}
                                  </span>
                                  <ArrowRight className="w-3 h-3 text-[#6e7681]" />
                                  <span className="text-amber-300">{entry.noteTitle}</span>
                                </div>
                              ) : null}

                              {typeof entry.previousFolder === "string" &&
                              entry.previousFolder !== entry.noteFolder ? (
                                <div className="text-[11px] font-mono text-[#8b949e] flex items-center gap-1.5 flex-wrap">
                                  <span className="text-[#6e7681]">
                                    {entry.previousFolder || "Root"}
                                  </span>
                                  <ArrowRight className="w-3 h-3 text-[#6e7681]" />
                                  <span className="text-cyan-300">
                                    {entry.noteFolder || "Root"}
                                  </span>
                                </div>
                              ) : null}

                              {/* Added Lines Preview */}
                              {entry.addedLines && entry.addedLines.length > 0 ? (
                                <div className="rounded-md bg-[#0b0e14] border border-[#1f2630] px-2.5 py-1.5 font-mono text-[11px] space-y-0.5 overflow-x-auto">
                                  {entry.addedLines.map((line, i) => (
                                    <div
                                      key={i}
                                      className="text-emerald-300/90 whitespace-pre truncate"
                                    >
                                      <span className="text-emerald-500/70 select-none mr-1.5">
                                        +
                                      </span>
                                      {line || " "}
                                    </div>
                                  ))}
                                  {entry.truncated ? (
                                    <div className="text-[10px] text-[#6e7681] pt-0.5">
                                      + more lines added…
                                    </div>
                                  ) : null}
                                </div>
                              ) : null}

                              {/* Footer Actions */}
                              {isOpenable && entry.action === "edited" ? (
                                <div className="flex items-center justify-between pt-0.5">
                                  <span className="text-[10px] font-mono text-[#6e7681]">
                                    {entry.version ? `Saved as v${entry.version}` : "Saved"}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onSelectNote(entry.noteId);
                                      setActiveTab("note");
                                    }}
                                    className="text-[10px] font-medium text-violet-300 hover:text-violet-200 inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <History className="w-3 h-3" />
                                    Inspect diff
                                  </button>
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>

            {/* Footer */}
            <div className="px-4 py-2 border-t border-[#21262d] bg-[#0e1218] flex items-center justify-between text-[10px] font-mono text-[#6e7681] shrink-0">
              <span>End-to-end encrypted locally</span>
              <span>
                {activities.length} / 200 events stored
              </span>
            </div>
          </div>
        ) : (
          /* TAB 2: Per-Note Time Machine with Diff / Full Toggle */
          <div className="flex-1 flex flex-col sm:flex-row min-h-0">
            {/* Revision List */}
            <div className="w-full sm:w-64 border-b sm:border-b-0 sm:border-r border-[#262e3a] overflow-y-auto p-3 space-y-1.5 bg-[#0e1218] shrink-0">
              {loadingList ? (
                <div className="flex items-center justify-center py-10 text-xs text-[#8b949e] gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Loading snapshots...</span>
                </div>
              ) : revisions.length === 0 ? (
                <div className="text-center py-10 text-xs text-[#6e7681]">
                  No saved revisions for this note yet.
                </div>
              ) : (
                revisions.map((rev, index) => {
                  const date = new Date(rev.createdAt);
                  const isSelected = selectedId === rev.id;
                  return (
                    <button
                      key={rev.id}
                      type="button"
                      onClick={() => void handleSelectRevision(rev, index)}
                      className={`w-full text-left p-2.5 rounded-lg border transition-all cursor-pointer ${
                        isSelected
                          ? "bg-violet-500/15 border-violet-500/50 text-white"
                          : "bg-[#131820] border-[#21262d] hover:border-[#30363d] text-[#c9d1d9]"
                      }`}
                    >
                      <div className="flex items-center justify-between text-xs font-medium">
                        <span className="inline-flex items-center gap-1.5 font-mono">
                          <Clock className="w-3 h-3 text-violet-400" />
                          v{rev.version} {index === 0 ? "(Latest)" : ""}
                        </span>
                        <span className="text-[10px] font-mono text-[#6e7681]">
                          {formatBytes(rev.sizeBytes)}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-[#8b949e] mt-1">
                        {date.toLocaleDateString()} • {date.toLocaleTimeString()}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Decrypted Snapshot / Diff Preview */}
            <div className="flex-1 flex flex-col min-w-0 bg-[#0b0e14]">
              {loadingRev ? (
                <div className="flex-1 flex items-center justify-center text-xs text-[#8b949e] gap-2">
                  <Loader2 className="w-4 h-4 animate-spin text-violet-400" />
                  <span>Decrypting snapshot locally...</span>
                </div>
              ) : revError ? (
                <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-2">
                  <AlertTriangle className="w-6 h-6 text-amber-400" />
                  <p className="text-xs text-[#c9d1d9] max-w-sm">{revError}</p>
                </div>
              ) : !preview ? (
                <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-[#6e7681] space-y-2">
                  <History className="w-8 h-8 opacity-25" />
                  <p className="text-xs">Select a revision on the left to inspect its diff or full text.</p>
                </div>
              ) : (
                <>
                  <div className="px-4 py-2.5 border-b border-[#21262d] bg-[#131820] flex flex-wrap items-center justify-between gap-2 shrink-0">
                    <div className="flex items-center gap-2 text-xs font-mono text-[#c9d1d9]">
                      <span className="text-violet-300 font-semibold">v{preview.version}</span>
                      {preview.prevVersion !== null ? (
                        <span className="text-[#6e7681]">vs v{preview.prevVersion}</span>
                      ) : null}
                      {preview.diff ? (
                        <div className="inline-flex items-center rounded-md bg-[#0b0e14] border border-[#262e3a] p-0.5 text-[10px]">
                          <button
                            type="button"
                            onClick={() => setRevViewMode("diff")}
                            className={`px-2 py-0.5 rounded inline-flex items-center gap-1 cursor-pointer transition-colors ${
                              revViewMode === "diff"
                                ? "bg-[#21262d] text-white font-medium"
                                : "text-[#8b949e] hover:text-white"
                            }`}
                          >
                            <span>Diff</span>
                            <span className="text-emerald-400">+{preview.diff.addedCount}</span>
                            <span className="text-rose-400">-{preview.diff.removedCount}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setRevViewMode("full")}
                            className={`px-2 py-0.5 rounded cursor-pointer transition-colors ${
                              revViewMode === "full"
                                ? "bg-[#21262d] text-white font-medium"
                                : "text-[#8b949e] hover:text-white"
                            }`}
                          >
                            Full
                          </button>
                        </div>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          onCreateCopyFromRevision(preview.meta, preview.content, preview.version);
                          onClose();
                        }}
                        className="px-2.5 py-1 rounded-md bg-[#21262d] hover:bg-[#30363d] text-xs text-[#e6edf3] inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <FilePlus2 className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Open as New Note</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          onRestoreIntoActive(preview.content);
                          onClose();
                        }}
                        className="px-2.5 py-1 rounded-md bg-violet-600 hover:bg-violet-500 text-xs font-medium text-white inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Restore into Editor</span>
                      </button>
                    </div>
                  </div>

                  <div className="flex-1 overflow-auto p-4">
                    {revViewMode === "diff" && preview.diff ? (
                      preview.diff.addedCount === 0 && preview.diff.removedCount === 0 ? (
                        <div className="py-10 text-center space-y-2">
                          <p className="text-xs text-[#8b949e]">
                            No text changes from v{preview.prevVersion} (metadata-only save).
                          </p>
                          <button
                            type="button"
                            onClick={() => setRevViewMode("full")}
                            className="text-xs text-violet-300 hover:text-violet-200 underline cursor-pointer"
                          >
                            View full snapshot
                          </button>
                        </div>
                      ) : (
                        <div className="font-mono text-xs rounded-lg border border-[#21262d] overflow-hidden">
                          {preview.diff.approximate ? (
                            <div className="px-3 py-1.5 bg-amber-950/30 border-b border-[#21262d] text-[10px] text-amber-300">
                              Large rewrite detected — showing summarized added/removed lines.
                            </div>
                          ) : null}
                          {collapsedDiff.map((item, idx) => {
                            if (item.kind === "gap") {
                              return (
                                <div
                                  key={`gap-${idx}`}
                                  className="px-3 py-1 bg-[#11161e] text-[#6e7681] text-[10px] border-y border-[#1c222b] select-none"
                                >
                                  ··· {item.count} unchanged {item.count === 1 ? "line" : "lines"}{" "}
                                  ···
                                </div>
                              );
                            }
                            const { line } = item;
                            return (
                              <div
                                key={`line-${idx}`}
                                className={`px-3 py-0.5 flex items-start gap-2 whitespace-pre-wrap break-words leading-relaxed ${
                                  line.type === "added"
                                    ? "bg-emerald-500/12 text-emerald-200"
                                    : line.type === "removed"
                                      ? "bg-rose-500/12 text-rose-200"
                                      : "text-[#9ca3af]"
                                }`}
                              >
                                <span
                                  className={`w-3 shrink-0 select-none ${
                                    line.type === "added"
                                      ? "text-emerald-400"
                                      : line.type === "removed"
                                        ? "text-rose-400"
                                        : "text-[#484f58]"
                                  }`}
                                >
                                  {line.type === "added"
                                    ? "+"
                                    : line.type === "removed"
                                      ? "-"
                                      : " "}
                                </span>
                                <span className="flex-1 min-w-0">{line.text || " "}</span>
                              </div>
                            );
                          })}
                        </div>
                      )
                    ) : (
                      <div className="space-y-2">
                        {preview.prevVersion === null ? (
                          <div className="text-[11px] font-mono text-[#6e7681]">
                            Oldest stored snapshot — no earlier version to diff against.
                          </div>
                        ) : null}
                        <pre className="font-mono text-xs text-[#c9d1d9] whitespace-pre-wrap break-words leading-relaxed">
                          {preview.content || "(Empty note)"}
                        </pre>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
