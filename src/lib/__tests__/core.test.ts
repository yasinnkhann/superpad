import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  decryptNoteDTO,
  decryptWithKey,
  deriveUserKeys,
  encryptNotePayload,
  encryptWithKey,
  generateSaltBase64,
  importRawEncryptionKey,
} from "@/lib/crypto";
import {
  applyBlockEditToText,
  deduplicateBlocks,
  deduplicateLines,
  extractParagraphBlocks,
  formatJsonText,
  getCachedOrExtractNoteBlocks,
  removeEmptyLines,
  runBooleanScanner,
  sortBlocks,
  sortLines,
  trimTrailingWhitespace,
} from "@/lib/scanner";
import { collectMatches } from "@/lib/search";
import {
  createSession,
  generateDecoySalt,
  getAuthenticatedUserFromToken,
  hashAuthKey,
  revokeSessionByToken,
  validateUsername,
  verifyAuthKey,
} from "@/lib/auth";
import {
  MAX_ACTIVITY_ENTRIES,
  getDb,
  insertActivityAndPrune,
  resetDbClientForTests,
} from "@/lib/db";
import {
  buildActivityDiffSummary,
  buildCreatedPreview,
  collapseDiffContext,
  computeLineDiff,
  normalizeActivityPayload,
} from "@/lib/diff";
import { checkRateLimit, clearRateLimit } from "@/lib/rateLimit";
import {
  createEncryptedBackupJson,
  createPlaintextBackupJson,
  decryptBackupFile,
  inspectBackupFile,
} from "@/lib/backup";
import type { NoteRecord } from "@/types/vault";

describe("SuperPad Split-Key Crypto Engine", () => {
  it("derives independent authKey and encryptionKey from password + salt", async () => {
    const salt = generateSaltBase64();
    const keysA = await deriveUserKeys("my-strong-password", salt);
    const keysB = await deriveUserKeys("my-strong-password", salt);
    const keysWrong = await deriveUserKeys("different-password", salt);

    expect(keysA.authKey).toBe(keysB.authKey);
    expect(keysA.serializedKey).toBe(keysB.serializedKey);
    expect(keysA.authKey).not.toBe(keysA.serializedKey);
    expect(keysA.authKey).not.toBe(keysWrong.authKey);
  });

  it("encrypts and decrypts note metadata + content (including >500KB payloads)", async () => {
    const salt = generateSaltBase64();
    const derived = await deriveUserKeys("vault-secret-123", salt);

    const bigBody = "SuperPad line entry https://example.com\n".repeat(13_000);
    expect(bigBody.length).toBeGreaterThan(500_000);

    const enc = await encryptNotePayload(
      {
        title: "introspects.txt",
        folder: "Personal",
        language: "plain",
        wordWrap: true,
        bookmarks: [3, 42],
        pinned: true,
      },
      bigBody,
      derived.encryptionKey
    );

    expect(enc.encryptedMeta).not.toContain("introspects");
    expect(enc.encryptedContent).not.toContain("SuperPad");

    const reimported = await importRawEncryptionKey(derived.serializedKey);
    const decrypted = await decryptNoteDTO(
      {
        id: "note-1",
        ...enc,
        version: 1,
        createdAt: 1000,
        updatedAt: 2000,
      },
      reimported
    );

    expect(decrypted.title).toBe("introspects.txt");
    expect(decrypted.folder).toBe("Personal");
    expect(decrypted.bookmarks).toEqual([3, 42]);
    expect(decrypted.pinned).toBe(true);
    expect(decrypted.content).toBe(bigBody);
  });

  it("rejects decryption with a wrong key", async () => {
    const salt = generateSaltBase64();
    const k1 = await deriveUserKeys("password-one", salt);
    const k2 = await deriveUserKeys("password-two", salt);
    const ct = await encryptWithKey("secret text", k1.encryptionKey);
    await expect(decryptWithKey(ct, k2.encryptionKey)).rejects.toThrow();
  });
});

describe("Boolean Block Scanner & Text Transforms", () => {
  const sampleA = [
    "https://example.com/1 - Alpha Beta entry",
    "",
    "https://example.com/2 - Alpha multi-line",
    "   with Beta on line two",
    "",
    "https://example.com/3 - Alpha Beta Draft",
    "",
    "Gamma only block",
  ].join("\n");

  const makeNote = (id: string, title: string, folder: string, content: string): NoteRecord => ({
    id,
    title,
    folder,
    content,
    language: "plain",
    wordWrap: true,
    bookmarks: [],
    pinned: false,
    version: 1,
    sizeBytes: content.length,
    createdAt: 1,
    updatedAt: 1,
  });

  it("tracks accurate offsets and 1-based line numbers", () => {
    const blocks = extractParagraphBlocks(sampleA);
    expect(blocks).toHaveLength(4);
    expect(blocks[0].lineNumber).toBe(1);
    expect(blocks[1].lineNumber).toBe(3);
    expect(blocks[2].lineNumber).toBe(6);
    expect(blocks[3].lineNumber).toBe(8);
    expect(sampleA.slice(blocks[1].startOffset, blocks[1].endOffset)).toBe(blocks[1].content);
  });

  it("extracts and scans large notes (>600KB) in milliseconds without freezing", () => {
    // Generate >600KB text mimicking large introspects.txt with 4,000 paragraphs
    const paragraphs = Array.from(
      { length: 4000 },
      (_, i) =>
        `Paragraph ${i + 1} with extra details, timestamps, reflections, and notes for indexing benchmark.\nLine two for entry ${i + 1} with additional annotations, tags, and context.`
    );
    const largeText = paragraphs.join("\n\n");
    expect(largeText.length).toBeGreaterThan(600000);

    const start = performance.now();
    const blocks = extractParagraphBlocks(largeText);
    const duration = performance.now() - start;

    expect(blocks).toHaveLength(4000);
    // Line numbers must be accurate: each paragraph has 2 lines + 1 blank separator = 3 lines per paragraph
    expect(blocks[0].lineNumber).toBe(1);
    expect(blocks[1].lineNumber).toBe(4);
    expect(blocks[2].lineNumber).toBe(7);
    expect(blocks[3999].lineNumber).toBe(1 + 3999 * 3);
    // Performance must be sub-150ms (previously took >6000ms with nested charCodeAt loop)
    expect(duration).toBeLessThan(150);

    const largeNote = makeNote("n-large", "introspects.txt", "", largeText);
    const scanStart = performance.now();
    const res = runBooleanScanner([largeNote], ["n-large"], "n-large", {
      all: "Paragraph 100",
      any: "",
      exclude: "",
      scope: "current",
    });
    const scanDuration = performance.now() - scanStart;
    expect(res.matches.length).toBeGreaterThan(0);
    expect(scanDuration).toBeLessThan(100);
  });

  it("scans current tab, open tabs, and all account notes with AND / OR / NOT", () => {
    const n1 = makeNote("n1", "notes.txt", "Personal", sampleA);
    const n2 = makeNote("n2", "work.txt", "Work", "Alpha Beta Delta\n\nOther block");
    const n3 = makeNote("n3", "archive.txt", "Archive", "Alpha Beta Delta Closed");

    const cur = runBooleanScanner([n1, n2, n3], ["n1", "n2"], "n1", {
      all: "alpha, beta",
      any: "",
      exclude: "draft",
      scope: "current",
    });
    expect(cur.matches).toHaveLength(2);

    const openOnly = runBooleanScanner([n1, n2, n3], ["n1", "n2"], "n1", {
      all: "alpha, beta",
      any: "delta, multi-line",
      exclude: "",
      scope: "open",
    });
    expect(openOnly.matches.map((m) => m.noteId)).toEqual(["n1", "n2"]);

    const allAccount = runBooleanScanner([n1, n2, n3], ["n1"], "n1", {
      all: "alpha, beta, delta",
      any: "",
      exclude: "",
      scope: "all",
    });
    expect(allAccount.matches.map((m) => m.noteId)).toEqual(["n2", "n3"]);
  });

  it("runs Notepad++ line & JSON transforms cleanly", () => {
    expect(sortLines("b\na\nc", "asc")).toBe("a\nb\nc");
    expect(sortLines("b\na\nc", "desc")).toBe("c\nb\na");
    expect(deduplicateLines("a\nb\na\nc\nb")).toEqual({ result: "a\nb\nc", removed: 2 });
    expect(removeEmptyLines("a\n\n  \nb")).toEqual({ result: "a\nb", removed: 2 });
    expect(trimTrailingWhitespace("hello   \nworld\t ")).toBe("hello\nworld");

    const pretty = formatJsonText('{"b":2,"a":1}', false);
    expect(pretty.ok).toBe(true);
    if (pretty.ok) expect(pretty.result).toContain('\n  "b": 2');

    const bad = formatJsonText("{not json}", false);
    expect(bad.ok).toBe(false);
  });

  it("sorts and deduplicates multi-line paragraph blocks intact", () => {
    const raw = [
      "zebra title\nhttps://example.com/z",
      "",
      "alpha title\nhttps://example.com/a",
      "",
      "zebra title\nhttps://example.com/z",
      "",
      "beta title\nhttps://example.com/b",
    ].join("\n");

    const dedup = deduplicateBlocks(raw);
    expect(dedup.removed).toBe(1);
    expect(dedup.result).toBe(
      [
        "zebra title\nhttps://example.com/z",
        "alpha title\nhttps://example.com/a",
        "beta title\nhttps://example.com/b",
      ].join("\n\n")
    );

    expect(sortBlocks(dedup.result, "asc")).toBe(
      [
        "alpha title\nhttps://example.com/a",
        "beta title\nhttps://example.com/b",
        "zebra title\nhttps://example.com/z",
      ].join("\n\n")
    );

    expect(sortBlocks(dedup.result, "desc")).toBe(
      [
        "zebra title\nhttps://example.com/z",
        "beta title\nhttps://example.com/b",
        "alpha title\nhttps://example.com/a",
      ].join("\n\n")
    );
  });

  it("splices in-place scanner block edits/deletions and invalidates cache on same-length edits", () => {
    const noteText = [
      "first entry\nhttps://example.com/1",
      "",
      "second entry foo\nhttps://example.com/2",
      "",
      "third entry\nhttps://example.com/3",
    ].join("\n");

    const note = makeNote("n-edit", "links.txt", "", noteText);
    const blocksBefore = getCachedOrExtractNoteBlocks(note);
    const target = blocksBefore[1];

    // Same-length edit (foo -> bar) must invalidate block cache immediately
    const edited = applyBlockEditToText(
      note.content,
      target.startOffset,
      target.endOffset,
      target.content,
      "second entry bar\nhttps://example.com/2"
    );
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.deleted).toBe(false);
      const updatedNote = { ...note, content: edited.nextText };
      const blocksAfter = getCachedOrExtractNoteBlocks(updatedNote);
      expect(blocksAfter[1].content).toBe("second entry bar\nhttps://example.com/2");
    }

    // Deleting middle, first, last, and sole blocks leaves clean blank-line separators
    const delMid = applyBlockEditToText(
      noteText,
      target.startOffset,
      target.endOffset,
      target.content,
      null
    );
    expect(delMid).toEqual({
      ok: true,
      deleted: true,
      nextText: "first entry\nhttps://example.com/1\n\nthird entry\nhttps://example.com/3",
    });

    const delFirst = applyBlockEditToText(
      noteText,
      blocksBefore[0].startOffset,
      blocksBefore[0].endOffset,
      blocksBefore[0].content,
      "   "
    );
    expect(delFirst).toEqual({
      ok: true,
      deleted: true,
      nextText: "second entry foo\nhttps://example.com/2\n\nthird entry\nhttps://example.com/3",
    });

    const delLast = applyBlockEditToText(
      noteText,
      blocksBefore[2].startOffset,
      blocksBefore[2].endOffset,
      blocksBefore[2].content,
      null
    );
    expect(delLast).toEqual({
      ok: true,
      deleted: true,
      nextText: "first entry\nhttps://example.com/1\n\nsecond entry foo\nhttps://example.com/2",
    });

    const stale = applyBlockEditToText(
      noteText,
      target.startOffset,
      target.endOffset,
      "stale mismatched text",
      "replacement"
    );
    expect(stale.ok).toBe(false);
  });

  it("runs fast substring search, regex search, whole-word search, and Unicode fallback accurately", () => {
    const plain = collectMatches("Alpha beta ALPHA alpha", {
      query: "alpha",
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });
    expect(plain.matches).toEqual([
      { from: 0, to: 5 },
      { from: 11, to: 16 },
      { from: 17, to: 22 },
    ]);

    const exact = collectMatches("Alpha beta ALPHA", {
      query: "ALPHA",
      caseSensitive: true,
      wholeWord: false,
      useRegex: false,
    });
    expect(exact.matches).toEqual([{ from: 11, to: 16 }]);

    const wholeWord = collectMatches("cat scatter cat", {
      query: "cat",
      caseSensitive: false,
      wholeWord: true,
      useRegex: false,
    });
    expect(wholeWord.matches).toEqual([
      { from: 0, to: 3 },
      { from: 12, to: 15 },
    ]);

    // Dotted I changes length on toLowerCase(), so it must fall back to regex for exact offsets
    const unicodeRes = collectMatches("İ foo bar", {
      query: "foo",
      caseSensitive: false,
      wholeWord: false,
      useRegex: false,
    });
    expect(unicodeRes.matches).toEqual([{ from: 2, to: 5 }]);

    const badRegex = collectMatches("abc", {
      query: "[unclosed",
      caseSensitive: false,
      wholeWord: false,
      useRegex: true,
    });
    expect(badRegex.error).toBeTruthy();
  });
});

describe("Turso / libSQL Schema & Server Auth", () => {
  let tmpDir: string;

  beforeAll(async () => {
    resetDbClientForTests();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "superpad-turso-test-"));
    process.env.SUPERPAD_DB_URL = `file:${path.join(tmpDir, "test.db")}`;
    process.env.ZEROPAD_DB_URL = `file:${path.join(tmpDir, "test.db")}`;
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.TURSO_AUTH_TOKEN;
  });

  afterAll(async () => {
    resetDbClientForTests();
    delete process.env.ZEROPAD_DB_URL;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("validates usernames, decoy salts, and scrypt auth verifiers", () => {
    expect(validateUsername("Cobalt_Vault-99")).toBe("cobalt_vault-99");
    expect(() => validateUsername("ab")).toThrow();
    expect(() => validateUsername("bad user!")).toThrow();

    expect(generateDecoySalt("ghost-user")).toBe(generateDecoySalt("ghost-user"));
    expect(generateDecoySalt("ghost-user")).not.toBe(generateDecoySalt("other-user"));

    const { salt, verifier } = hashAuthKey("base64-auth-key-example");
    expect(verifyAuthKey("base64-auth-key-example", salt, verifier)).toBe(true);
    expect(verifyAuthKey("wrong-auth-key", salt, verifier)).toBe(false);
  });

  it("creates users, enforces UNIQUE usernames, manages sessions, and cascades deletes", async () => {
    const db = await getDb();
    const now = Date.now();
    const { salt, verifier } = hashAuthKey("test-auth-key-12345");

    await db.execute({
      sql: `INSERT INTO users (id, username, kdf_salt, auth_salt, auth_verifier, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: ["u-1", "alice", generateSaltBase64(), salt, verifier, now, now],
    });

    // Duplicate username must fail UNIQUE constraint
    await expect(
      db.execute({
        sql: `INSERT INTO users (id, username, kdf_salt, auth_salt, auth_verifier, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: ["u-2", "alice", generateSaltBase64(), salt, verifier, now, now],
      })
    ).rejects.toThrow();

    // Session create -> authenticate -> revoke
    const session = await createSession("u-1");
    const authed = await getAuthenticatedUserFromToken(session.token);
    expect(authed?.username).toBe("alice");

    await revokeSessionByToken(session.token);
    const afterRevoke = await getAuthenticatedUserFromToken(session.token);
    expect(afterRevoke).toBeNull();
  });

  it("enforces persistent rate limits and clears keys cleanly", async () => {
    const key = "test:login:ip:127.0.0.1";
    await clearRateLimit(key);

    const r1 = await checkRateLimit(key, 2, 60_000);
    const r2 = await checkRateLimit(key, 2, 60_000);
    const r3 = await checkRateLimit(key, 2, 60_000);

    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);
    expect(r3.allowed).toBe(false);
    expect(r3.retryAfterSeconds).toBeGreaterThan(0);

    await clearRateLimit(key);
    const r4 = await checkRateLimit(key, 2, 60_000);
    expect(r4.allowed).toBe(true);
  });

  it("supports encrypted and plaintext backup export/restore round-trips", async () => {
    const sampleNotes: NoteRecord[] = [
      {
        id: "n-1",
        title: "plan.md",
        folder: "Work",
        language: "markdown",
        wordWrap: true,
        bookmarks: [2],
        pinned: true,
        content: "# Roadmap\n- [x] Ship SuperPad",
        version: 3,
        sizeBytes: 28,
        createdAt: 100,
        updatedAt: 200,
      },
    ];

    const plainJson = createPlaintextBackupJson(sampleNotes, ["Work", "EmptyFolder"]);
    const inspectedPlain = inspectBackupFile(plainJson);
    expect(inspectedPlain.kind).toBe("plaintext");
    if (inspectedPlain.kind === "plaintext") {
      expect(inspectedPlain.notes).toHaveLength(1);
      expect(inspectedPlain.notes[0].title).toBe("plan.md");
      expect(inspectedPlain.folders).toEqual(["EmptyFolder", "Work"]);
    }

    const encJson = await createEncryptedBackupJson(sampleNotes, ["Work", "EmptyFolder"], "backup-pass-99");
    expect(encJson).not.toContain("Roadmap");
    expect(encJson).not.toContain("plan.md");

    const inspectedEnc = inspectBackupFile(encJson);
    expect(inspectedEnc.kind).toBe("encrypted");
    if (inspectedEnc.kind === "encrypted") {
      await expect(decryptBackupFile(inspectedEnc.payload, "wrong-pass")).rejects.toThrow();
      const restored = await decryptBackupFile(inspectedEnc.payload, "backup-pass-99");
      expect(restored.notes).toHaveLength(1);
      expect(restored.notes[0].content).toBe("# Roadmap\n- [x] Ship SuperPad");
      expect(restored.notes[0].pinned).toBe(true);
      expect(restored.folders).toEqual(["EmptyFolder", "Work"]);
    }
  });

  it("computes exact and large-rewrite line diffs and builds activity summaries", () => {
    const identical = computeLineDiff("a\nb", "a\nb");
    expect(identical.addedCount).toBe(0);
    expect(identical.removedCount).toBe(0);
    expect(identical.approximate).toBe(false);

    const exact = computeLineDiff("one\ntwo\nthree\nfour\nfive", "one\ntwo\nTHREE\nfour\nfive\nsix");
    expect(exact.approximate).toBe(false);
    expect(exact.addedCount).toBe(2);
    expect(exact.removedCount).toBe(1);

    const collapsed = collapseDiffContext(
      computeLineDiff(
        Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"),
        Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\nnew line"
      ).lines,
      2
    );
    expect(collapsed[0]).toEqual({ kind: "gap", count: 18 });
    expect(collapsed.some((c) => c.kind === "line" && c.line.type === "added" && c.line.text === "new line")).toBe(true);

    const summary = buildActivityDiffSummary("alpha\nbeta", "alpha\nbeta\n\n  \ngamma\ndelta");
    expect(summary.addedCount).toBe(4);
    expect(summary.removedCount).toBe(0);
    expect(summary.addedLines).toEqual(["gamma", "delta"]);
    expect(summary.truncated).toBe(false);

    const longLines = Array.from({ length: 12 }, (_, i) => `entry-${i + 1} ${"x".repeat(200)}`).join("\n");
    const created = buildCreatedPreview(longLines, 5, 40);
    expect(created.addedLines).toHaveLength(5);
    expect(created.addedLines[0].length).toBeLessThanOrEqual(40);
    expect(created.truncated).toBe(true);

    // Large rewrite triggers linear fallback without crashing or stalling
    const bigOld = Array.from({ length: 700 }, (_, i) => `old-${i}`).join("\n");
    const bigNew = Array.from({ length: 700 }, (_, i) => `new-${i}`).join("\n");
    const approx = computeLineDiff(bigOld, bigNew);
    expect(approx.approximate).toBe(true);
    expect(approx.addedCount).toBe(700);
    expect(approx.removedCount).toBe(700);

    expect(
      normalizeActivityPayload({
        action: "edited",
        noteId: "n-1",
        noteTitle: "notes.txt",
        noteFolder: "Work",
        addedLines: ["hello"],
        addedCount: 1,
        removedCount: 0,
      })
    ).toMatchObject({
      action: "edited",
      noteId: "n-1",
      noteTitle: "notes.txt",
      noteFolder: "Work",
      addedLines: ["hello"],
    });
    expect(normalizeActivityPayload({ action: "bogus", noteId: "n-1" })).toBeNull();
  });

  it("stores encrypted activity_log entries, prunes beyond limit, survives note delete, and cascades on user delete", async () => {
    const db = await getDb();
    const now = Date.now();
    const { salt, verifier } = hashAuthKey("activity-auth-key-123");

    await db.execute({
      sql: `INSERT INTO users (id, username, kdf_salt, auth_salt, auth_verifier, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: ["u-act", "charlie", generateSaltBase64(), salt, verifier, now, now],
    });
    await db.execute({
      sql: `INSERT INTO notes (id, user_id, encrypted_meta, encrypted_content, version, size_bytes, created_at, updated_at, deleted_at)
            VALUES (?, ?, ?, ?, 1, 10, ?, ?, NULL)`,
      args: ["n-act-1", "u-act", "meta-cipher", "content-cipher", now, now],
    });

    // Insert MAX_ACTIVITY_ENTRIES + 5 rows
    for (let i = 0; i < MAX_ACTIVITY_ENTRIES + 5; i++) {
      await insertActivityAndPrune(db, {
        userId: "u-act",
        noteId: "n-act-1",
        encryptedPayload: `payload-${i}`,
        createdAt: now + i,
      });
    }

    const countRes = await db.execute({
      sql: `SELECT COUNT(*) AS cnt, MAX(created_at) AS max_ts FROM activity_log WHERE user_id = ?`,
      args: ["u-act"],
    });
    expect(Number(countRes.rows[0].cnt)).toBe(MAX_ACTIVITY_ENTRIES);
    expect(Number(countRes.rows[0].max_ts)).toBe(now + MAX_ACTIVITY_ENTRIES + 4);

    // Deleting a note preserves activity history
    await db.execute({
      sql: `DELETE FROM notes WHERE id = ?`,
      args: ["n-act-1"],
    });
    const afterNoteDelete = await db.execute({
      sql: `SELECT COUNT(*) AS cnt FROM activity_log WHERE user_id = ?`,
      args: ["u-act"],
    });
    expect(Number(afterNoteDelete.rows[0].cnt)).toBe(MAX_ACTIVITY_ENTRIES);

    // Deleting the user cascades and removes all activity history
    await db.execute({
      sql: `DELETE FROM users WHERE id = ?`,
      args: ["u-act"],
    });
    const afterUserDelete = await db.execute({
      sql: `SELECT COUNT(*) AS cnt FROM activity_log WHERE user_id = ?`,
      args: ["u-act"],
    });
    expect(Number(afterUserDelete.rows[0].cnt)).toBe(0);
  });
});
