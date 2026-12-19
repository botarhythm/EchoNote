import { NextRequest, NextResponse } from 'next/server';
import { checkWorkerAuth, checkClaim } from '@/lib/worker-auth';
import { getSessionLite } from '@/lib/db';
import { buildSummaryRequest, finishSummary, jstDateOf, schemaProblems } from '@/lib/claude';
import { finishSession } from '@/lib/poller';
import type { SessionSummary } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 要約（buildSummaryRequest のスキーマどおりの JSON）を受け取り、仕上げる。 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = checkWorkerAuth(request);
  if (denied) return denied;
  const { id } = await params;
  const stale = await checkClaim(request, id);
  if (stale) return stale;
  const s = await getSessionLite(id);
  if (!s) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const body = (await request.json().catch(() => null)) as { summary?: SessionSummary } | null;
  const summary = body?.summary;
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    return NextResponse.json({ error: 'summary（オブジェクト）が必要です' }, { status: 400 });
  }
  // 画面は必須の欄を前提に描くので、依頼したスキーマどおりかを確かめてから done にする
  const { schema } = await buildSummaryRequest([], s.meta.originalFilename);
  const problems = schemaProblems(summary, schema as unknown as Record<string, unknown>);
  if (problems.length) {
    return NextResponse.json({ error: 'summary がスキーマと合わない', problems: problems.slice(0, 10) }, { status: 422 });
  }
  const finished = finishSummary(summary, jstDateOf(s.createdAt));
  await finishSession(id, s.meta.originalFilename, s.meta.mimeType, finished);
  return NextResponse.json({ ok: true, clientName: finished.clientName, date: finished.date });
}
