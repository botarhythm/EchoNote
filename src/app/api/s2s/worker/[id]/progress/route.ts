import { NextRequest, NextResponse } from 'next/server';
import { checkWorkerAuth, checkClaim } from '@/lib/worker-auth';
import { updateProgress } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 進み具合の表示（画面の進捗欄）。 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = checkWorkerAuth(request);
  if (denied) return denied;
  const { id } = await params;
  const stale = await checkClaim(request, id);
  if (stale) return stale;
  const body = (await request.json().catch(() => ({}))) as { message?: string };
  await updateProgress(id, String(body.message ?? '').slice(0, 200));
  return NextResponse.json({ ok: true });
}
