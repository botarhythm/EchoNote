import { NextRequest, NextResponse } from 'next/server';
import { checkWorkerAuth, checkClaim } from '@/lib/worker-auth';
import { updateStatus, updateProgress } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 係が片付けられなかったとき。画面の「再処理」で処理待ちに戻せる。 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = checkWorkerAuth(request);
  if (denied) return denied;
  const { id } = await params;
  const stale = await checkClaim(request, id);
  if (stale) return stale;
  const body = (await request.json().catch(() => ({}))) as { error?: string };
  await updateStatus(id, 'error', { error: `Pi: ${String(body.error ?? '不明').slice(0, 500)}` });
  await updateProgress(id, '').catch(() => {});
  return NextResponse.json({ ok: true });
}
