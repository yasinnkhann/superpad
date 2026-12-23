import { NextResponse } from "next/server";
import { metric } from "@vercel/functions";
import { MAX_ACTIVITY_ENTRIES, getDb, getDbBackend } from "@/lib/db";
import { getAuthenticatedUser } from "@/lib/auth";
import type { EncryptedActivityDTO } from "@/types/vault";

export const dynamic = "force-dynamic";

export async function GET() {
  const startedAt = performance.now();
  const backend = getDbBackend();

  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const db = await getDb();
    const res = await db.execute({
      sql: `SELECT id, note_id, encrypted_payload, created_at
            FROM activity_log
            WHERE user_id = ?
            ORDER BY created_at DESC, rowid DESC
            LIMIT ?`,
      args: [user.id, MAX_ACTIVITY_ENTRIES],
    });

    const entries: EncryptedActivityDTO[] = res.rows.map((r) => ({
      id: String(r.id),
      noteId: r.note_id != null ? String(r.note_id) : null,
      encryptedPayload: String(r.encrypted_payload),
      createdAt: Number(r.created_at),
    }));

    metric("superpad.activity.list", 1, { outcome: "success", backend });
    return NextResponse.json(
      { entries },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load activity";
    metric("superpad.activity.list", 1, { outcome: "error", backend });
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    metric("superpad.activity.list.duration_ms", performance.now() - startedAt, { backend });
  }
}
