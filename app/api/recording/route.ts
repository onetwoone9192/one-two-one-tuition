import { NextRequest, NextResponse } from 'next/server';
import {
  authErrorResponse,
  verifyParticipant,
} from '../../../lib/livekitParticipant';
import { maybeStartClassRecording } from '../../../lib/recordingManager';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const meetingId = request.nextUrl.searchParams.get('meeting')?.trim() || '';
  if (!meetingId || meetingId.length > 200) {
    return NextResponse.json({ error: 'Valid Meeting ID is required.' }, { status: 400 });
  }

  try {
    await verifyParticipant(request, meetingId, { allowAdmin: true });
    const [recordingsResult, activeResult, failedResult] = await Promise.all([
      supabaseAdmin
        .from('lecture_recordings')
        .select('id, name, created_at, uploaded_at, expires_at')
        .eq('meeting_id', meetingId)
        .eq('status', 'available')
        .gt('expires_at', new Date().toISOString())
        .order('uploaded_at', { ascending: false })
        .limit(50),
      supabaseAdmin
        .from('lecture_recordings')
        .select('id, status')
        .eq('meeting_id', meetingId)
        .in('status', [
          'starting',
          'recording',
          'stopping',
          'upload_pending',
          'uploading',
        ])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
      supabaseAdmin
        .from('lecture_recordings')
        .select('created_at')
        .eq('meeting_id', meetingId)
        .eq('status', 'failed')
        .gte('created_at', new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString())
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    if (recordingsResult.error) throw recordingsResult.error;
    if (activeResult.error) throw activeResult.error;
    if (failedResult.error) throw failedResult.error;

    return NextResponse.json(
      {
        active: activeResult.data,
        recordings: recordingsResult.data,
        lastFailure: failedResult.data
          ? 'A recording attempt failed and no recording is available.'
          : null,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    const failure = authErrorResponse(error);
    return NextResponse.json(
      { error: failure.status === 500 ? 'Unable to load recording status.' : failure.error },
      { status: failure.status }
    );
  }
}

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid recording request.' }, { status: 400 });
  }

  const meetingId = typeof body.meetingId === 'string' ? body.meetingId.trim() : '';
  if (!meetingId || meetingId.length > 200) {
    return NextResponse.json({ error: 'Valid Meeting ID is required.' }, { status: 400 });
  }

  try {
    const participant = await verifyParticipant(request, meetingId);
    if (participant.role === 'admin') {
      return NextResponse.json({ error: 'Admin participation does not control class recording.' }, { status: 403 });
    }

    if (body.action === 'retry') {
      if (participant.role !== 'teacher') {
        return NextResponse.json({ error: 'Only the teacher can retry recording setup.' }, { status: 403 });
      }
      const recording = await maybeStartClassRecording(
        meetingId,
        participant.identity
      );
      return NextResponse.json({ recording });
    }

    if (body.action !== 'consent' || body.consent !== true) {
      return NextResponse.json({ error: 'Explicit recording consent is required.' }, { status: 400 });
    }

    const { error } = await supabaseAdmin
      .from('recording_consents')
      .upsert(
        {
          meeting_id: meetingId,
          participant_identity: participant.identity,
          participant_role: participant.role,
          consented_at: new Date().toISOString(),
        },
        { onConflict: 'meeting_id,participant_identity' }
      );
    if (error) throw error;

    const recording = await maybeStartClassRecording(
      meetingId,
      participant.identity
    );
    return NextResponse.json({ consented: true, recording });
  } catch (error) {
    const failure = authErrorResponse(error);
    if (failure.status !== 500) {
      return NextResponse.json({ error: failure.error }, { status: failure.status });
    }
    console.error('Automatic recording consent/start failed.');
    return NextResponse.json(
      { error: 'Recording could not be started automatically.' },
      { status: 503 }
    );
  }
}
