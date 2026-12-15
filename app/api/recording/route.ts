import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import {
  EncodedFileOutput,
  EncodedFileType,
  EncodingOptions,
  EgressClient,
  RoomServiceClient,
} from 'livekit-server-sdk';
import {
  assertDriveConfigured,
  GoogleDriveConfigurationError,
} from '../../../lib/googleDrive';
import {
  authErrorResponse,
  verifyParticipant,
} from '../../../lib/livekitParticipant';
import {
  getRecordingS3Config,
  RecordingStorageConfigurationError,
} from '../../../lib/recordingStorage';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function liveKitHttpUrl() {
  const url = process.env.LIVEKIT_URL;
  if (!url) throw new Error('LiveKit is not configured.');
  return url.trim().replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:').replace(/\/$/, '');
}

function liveKitClients() {
  const key = process.env.LIVEKIT_API_KEY;
  const secret = process.env.LIVEKIT_API_SECRET;
  if (!key || !secret) throw new Error('LiveKit credentials are not configured.');
  const url = liveKitHttpUrl();
  return {
    egress: new EgressClient(url, key, secret),
    rooms: new RoomServiceClient(url, key, secret),
  };
}

async function getActiveRecording(meetingId: string) {
  const { data, error } = await supabaseAdmin
    .from('lecture_recordings')
    .select('id, status, drive_file_id, name, created_at, uploaded_at, expires_at')
    .eq('meeting_id', meetingId)
    .in('status', ['starting', 'recording', 'stopping', 'upload_pending', 'uploading'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function GET(request: NextRequest) {
  const meetingId = request.nextUrl.searchParams.get('meeting')?.trim() || '';
  if (!meetingId || meetingId.length > 200) {
    return NextResponse.json({ error: 'Valid Meeting ID is required.' }, { status: 400 });
  }

  try {
    await verifyParticipant(request, meetingId);
    const [recordingsResult, active, failed] = await Promise.all([
      supabaseAdmin
        .from('lecture_recordings')
        .select('id, name, created_at, uploaded_at, expires_at')
        .eq('meeting_id', meetingId)
        .eq('status', 'available')
        .gt('expires_at', new Date().toISOString())
        .order('uploaded_at', { ascending: false })
        .limit(50),
      getActiveRecording(meetingId),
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
    if (failed.error) throw failed.error;
    return NextResponse.json(
      {
        active: active ? { id: active.id, status: active.status } : null,
        recordings: recordingsResult.data,
        lastFailure: failed.data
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

  let pendingRecordingId: string | null = null;
  try {
    const participant = await verifyParticipant(request, meetingId);
    if (body.action === 'consent') {
      if (body.consent !== true) {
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
      return NextResponse.json({ consented: true });
    }

    if (participant.role !== 'teacher') {
      return NextResponse.json({ error: 'Only the teacher can control recording.' }, { status: 403 });
    }

    if (body.action === 'start') {
      const active = await getActiveRecording(meetingId);
      if (active) {
        return NextResponse.json({ error: 'A recording is already in progress.' }, { status: 409 });
      }

      let s3Config: ReturnType<typeof getRecordingS3Config>;
      try {
        assertDriveConfigured();
        s3Config = getRecordingS3Config();
      } catch (error) {
        if (
          error instanceof GoogleDriveConfigurationError ||
          error instanceof RecordingStorageConfigurationError
        ) {
          return NextResponse.json(
            { error: 'Recording storage is not configured.' },
            { status: 503 }
          );
        }
        throw error;
      }
      const { rooms, egress } = liveKitClients();
      const recordingId = randomUUID();
      const s3Key = `lecture-recordings/${recordingId}.mp4`;
      const { data: recording, error: insertError } = await supabaseAdmin
        .from('lecture_recordings')
        .insert({
          id: recordingId,
          meeting_id: meetingId,
          name: `${meetingId}-lecture-${new Date().toISOString().replace(/[:.]/g, '-')}.mp4`,
          mime_type: 'video/mp4',
          initiated_by: participant.identity,
          s3_key: s3Key,
          status: 'starting',
        })
        .select('id')
        .single();
      if (insertError) {
        if (insertError.code === '23505') {
          return NextResponse.json({ error: 'A recording is already in progress.' }, { status: 409 });
        }
        throw insertError;
      }
      pendingRecordingId = recording.id;

      const participants = await rooms.listParticipants(meetingId);
      const requiredParticipants = participants.flatMap((current) => {
        try {
          const metadata = JSON.parse(current.metadata || '{}') as { role?: string };
          if (metadata.role === 'teacher' || metadata.role === 'student') {
            return [{ identity: current.identity, role: metadata.role }];
          }
          return [];
        } catch {
          return [];
        }
      });
      const roles = requiredParticipants.map((current) => current.role);
      if (!roles.includes('teacher') || !roles.includes('student')) {
        const { error: failError } = await supabaseAdmin
          .from('lecture_recordings')
          .update({ status: 'failed', last_error: 'Required participants were not present.' })
          .eq('id', recording.id);
        if (failError) throw failError;
        pendingRecordingId = null;
        return NextResponse.json(
          { error: 'A teacher and student must both be present to record.' },
          { status: 409 }
        );
      }

      const identities = requiredParticipants.map((current) => current.identity);
      const { data: consents, error: consentError } = await supabaseAdmin
        .from('recording_consents')
        .select('participant_identity')
        .eq('meeting_id', meetingId)
        .in('participant_identity', identities);
      if (consentError) throw consentError;
      const consented = new Set((consents || []).map((item) => item.participant_identity));
      if (identities.some((identity) => !consented.has(identity))) {
        const { error: failError } = await supabaseAdmin
          .from('lecture_recordings')
          .update({ status: 'failed', last_error: 'Participant consent was incomplete.' })
          .eq('id', recording.id);
        if (failError) throw failError;
        pendingRecordingId = null;
        return NextResponse.json(
          { error: 'Every connected teacher and student must consent before recording.' },
          { status: 409 }
        );
      }

      try {
        const egressInfo = await egress.startRoomCompositeEgress(
          meetingId,
          new EncodedFileOutput({
            fileType: EncodedFileType.MP4,
            filepath: s3Key,
            output: {
              case: 's3',
              value: {
                accessKey: s3Config.accessKeyId,
                secret: s3Config.secretAccessKey,
                region: s3Config.region,
                endpoint: s3Config.endpoint || '',
                bucket: s3Config.bucket,
                forcePathStyle: Boolean(s3Config.endpoint),
              },
            },
          }),
          {
            encodingOptions: new EncodingOptions({
              width: 640,
              height: 360,
              framerate: 24,
              videoBitrate: 500,
              audioBitrate: 64,
            }),
          }
        );

        const { error: updateError } = await supabaseAdmin
          .from('lecture_recordings')
          .update({ egress_id: egressInfo.egressId, status: 'recording' })
          .eq('id', recording.id);
        if (updateError) {
          await egress.stopEgress(egressInfo.egressId);
          throw updateError;
        }
      } catch (error) {
        const { error: failError } = await supabaseAdmin
          .from('lecture_recordings')
          .update({ status: 'failed', last_error: 'Egress start failed.' })
          .eq('id', recording.id);
        if (failError) console.error('Could not mark failed recording metadata.');
        throw error;
      }

      pendingRecordingId = null;
      return NextResponse.json({ status: 'recording' }, { status: 201 });
    }

    if (body.action === 'stop') {
      const active = await getActiveRecording(meetingId);
      if (!active || active.status !== 'recording') {
        return NextResponse.json({ error: 'No active recording was found.' }, { status: 404 });
      }
      const { egress } = liveKitClients();
      const { data: record, error } = await supabaseAdmin
        .from('lecture_recordings')
        .select('egress_id')
        .eq('id', active.id)
        .single();
      if (error) throw error;
      if (!record.egress_id) {
        return NextResponse.json({ error: 'Recording has no active Egress session.' }, { status: 409 });
      }
      await egress.stopEgress(record.egress_id);
      const { error: updateError } = await supabaseAdmin
        .from('lecture_recordings')
        .update({ status: 'stopping' })
        .eq('id', active.id);
      if (updateError) throw updateError;
      return NextResponse.json({ status: 'stopping' });
    }

    return NextResponse.json({ error: 'Unsupported recording action.' }, { status: 400 });
  } catch (error) {
    if (pendingRecordingId) {
      const { error: updateError } = await supabaseAdmin
        .from('lecture_recordings')
        .update({ status: 'failed', last_error: 'Recording setup failed.' })
        .eq('id', pendingRecordingId);
      if (updateError) console.error('Could not mark failed recording metadata.');
    }
    const failure = authErrorResponse(error);
    if (failure.status !== 500) {
      return NextResponse.json({ error: failure.error }, { status: failure.status });
    }
    console.error('Recording request failed.');
    return NextResponse.json({ error: 'Recording request failed.' }, { status: 500 });
  }
}
