import { NextRequest, NextResponse } from 'next/server';
import { checkWorkerAuth, checkClaim } from '@/lib/worker-auth';
import { getSessionLite, updateStatus, updateProgress } from '@/lib/db';
import { buildSummaryRequest, jstDateOf } from '@/lib/claude';
import type { Utterance } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 文字起こしを受け取って保存し、要約の依頼（system・user・JSON スキーマ）を返す。
 * 依頼の文面は API で要約するときと同じもの（buildSummaryRequest）を使う。
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = checkWorkerAuth(request);
  if (denied) return denied;
  const { id } = await params;
  const stale = await checkClaim(request, id);
  if (stale) return stale;
  const s = await getSessionLite(id);
  if (!s) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const body = (await request.json().catch(() => null)) as { transcript?: Utterance[] } | null;
  const transcript = body?.transcript;
  if (!Array.isArray(transcript)) {
    return NextResponse.json({ error: 'transcript（配列）が必要です' }, { status: 400 });
  }
  const clean: Utterance[] = transcript
    .filter((u) => u && typeof u.text === 'string' && u.text.trim())
    .map((u) => ({
      speaker: u.speaker === 'B' ? 'B' : 'A',
      timestamp: String(u.timestamp ?? '00:00:00'),
      text: u.text.trim(),
    }));
  await updateStatus(id, 'summarizing', { transcript: clean });
  await updateProgress(id, '🧠 Pi で要約を作っています').catch(() => {});
  const req = await buildSummaryRequest(clean, s.meta.originalFilename, jstDateOf(s.createdAt));
  return NextResponse.json(req);
}
