import { NextRequest, NextResponse } from 'next/server';
import {
  EgressClient,
  EgressStatus,
  WebhookReceiver,
} from 'livekit-server-sdk';
import { supabaseAdmin } from '../../../../lib/supabaseAdmin';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  if (!apiKey || !apiSecret) {
    return NextResponse.json({ error: 'Webhook verification is not configured.' }, { status: 503 });
  }

  let event;
  try {
    const receiver = new WebhookReceiver(apiKey, apiSecret);
    event = await receiver.receive(
      await request.text(),
      request.headers.get('authorization') || undefined
    );
  } catch {
    return NextResponse.json({ error: 'Invalid LiveKit webhook signature.' }, { status: 401 });
  }

  if (event.event === 'participant_joined') {
    const meetingId = event.room?.name;
    const joined = event.participant;
    if (!meetingId || !joined?.identity) {
      return NextResponse.json({ received: true });
    }

    let role = '';
    try {
      role = (JSON.parse(joined.metadata || '{}') as { role?: string }).role || '';
    } catch {
      return NextResponse.json({ received: true });
    }
    if (role !== 'teacher' && role !== 'student') {
      return NextResponse.json({ received: true });
    }

    const { data: active, error: activeError } = await supabaseAdmin
      .from('lecture_recordings')
      .select('id, egress_id')
      .eq('meeting_id', meetingId)
      .in('status', ['starting', 'recording'])
      .limit(1)
      .maybeSingle();
    if (activeError) {
      console.error('Could not check recording state for a joining participant.');
      return NextResponse.json({ error: 'Recording state lookup failed.' }, { status: 500 });
    }
    if (!active?.egress_id) return NextResponse.json({ received: true });

    const { data: consent, error: consentError } = await supabaseAdmin
      .from('recording_consents')
      .select('participant_identity')
      .eq('meeting_id', meetingId)
      .eq('participant_identity', joined.identity)
      .maybeSingle();
    if (consentError) {
      console.error('Could not verify recording consent for a joining participant.');
      return NextResponse.json({ error: 'Recording consent lookup failed.' }, { status: 500 });
    }
    if (!consent) {
      const key = process.env.LIVEKIT_API_KEY;
      const secret = process.env.LIVEKIT_API_SECRET;
      const liveKitUrl = process.env.LIVEKIT_URL
        ?.trim()
        .replace(/^wss:/i, 'https:')
        .replace(/^ws:/i, 'http:')
        .replace(/\/$/, '');
      if (!key || !secret || !liveKitUrl) {
        return NextResponse.json({ error: 'Recording stop is not configured.' }, { status: 503 });
      }

      try {
        await new EgressClient(liveKitUrl, key, secret).stopEgress(active.egress_id);
        const { error: stopError } = await supabaseAdmin
          .from('lecture_recordings')
          .update({ status: 'stopping' })
          .eq('id', active.id);
        if (stopError) throw stopError;
      } catch {
        console.error('Could not stop recording after an unconsented participant joined.');
        return NextResponse.json({ error: 'Recording could not be stopped.' }, { status: 500 });
      }
    }
    return NextResponse.json({ received: true });
  }

  if (event.event !== 'egress_ended' || !event.egressInfo?.egressId) {
    return NextResponse.json({ received: true });
  }

  const egress = event.egressInfo;
  const { data: recording, error } = await supabaseAdmin
    .from('lecture_recordings')
    .select('id, s3_key, name, mime_type, status, attempt_count')
    .eq('egress_id', egress.egressId)
    .maybeSingle();
  if (error) {
    console.error('Recording webhook lookup failed.');
    return NextResponse.json({ error: 'Recording metadata lookup failed.' }, { status: 500 });
  }
  if (!recording || recording.status === 'available') {
    return NextResponse.json({ received: true });
  }

  if (egress.status !== EgressStatus.EGRESS_COMPLETE || !egress.fileResults.length) {
    await supabaseAdmin
      .from('lecture_recordings')
      .update({
        status: 'failed',
        last_error: 'LiveKit Egress did not produce a completed recording.',
      })
      .eq('id', recording.id);
    return NextResponse.json({ received: true, status: 'failed' });
  }

  const { data: queued, error: queueError } = await supabaseAdmin
    .from('lecture_recordings')
    .update({ status: 'upload_pending', next_attempt_at: new Date().toISOString() })
    .eq('id', recording.id)
    .in('status', ['recording', 'stopping'])
    .select('id')
    .maybeSingle();
  if (queueError) {
    console.error('Could not queue completed recording.');
    return NextResponse.json({ error: 'Recording upload could not be queued.' }, { status: 500 });
  }
  if (!queued) return NextResponse.json({ received: true });

  return NextResponse.json({ received: true, status: 'upload_pending' }, { status: 202 });
}
