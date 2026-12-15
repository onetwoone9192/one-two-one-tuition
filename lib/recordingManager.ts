import 'server-only';
import { randomUUID } from 'node:crypto';
import {
  EncodedFileOutput,
  EncodedFileType,
  EncodingOptions,
  EgressClient,
  RoomServiceClient,
} from 'livekit-server-sdk';
import { assertDriveConfigured } from './googleDrive';
import { getRecordingS3Config } from './recordingStorage';
import { supabaseAdmin } from './supabaseAdmin';

type ClassParticipant = {
  identity: string;
  role: 'teacher' | 'student';
};

function liveKitClients() {
  const url = process.env.LIVEKIT_URL
    ?.trim()
    .replace(/^wss:/i, 'https:')
    .replace(/^ws:/i, 'http:')
    .replace(/\/$/, '');
  const key = process.env.LIVEKIT_API_KEY;
  const secret = process.env.LIVEKIT_API_SECRET;
  if (!url || !key || !secret) {
    throw new Error('LiveKit recording configuration is incomplete.');
  }
  return {
    egress: new EgressClient(url, key, secret),
    rooms: new RoomServiceClient(url, key, secret),
  };
}

async function getClassParticipants(
  rooms: RoomServiceClient,
  meetingId: string
): Promise<ClassParticipant[]> {
  const participants = await rooms.listParticipants(meetingId);
  return participants.flatMap((participant) => {
    try {
      const { role } = JSON.parse(participant.metadata || '{}') as {
        role?: string;
      };
      return role === 'teacher' || role === 'student'
        ? [{ identity: participant.identity, role }]
        : [];
    } catch {
      return [];
    }
  });
}

function hasRequiredRoles(participants: ClassParticipant[]) {
  return (
    participants.some((participant) => participant.role === 'teacher') &&
    participants.some((participant) => participant.role === 'student')
  );
}

async function allParticipantsConsented(
  meetingId: string,
  participants: ClassParticipant[]
) {
  const identities = participants.map((participant) => participant.identity);
  const { data, error } = await supabaseAdmin
    .from('recording_consents')
    .select('participant_identity')
    .eq('meeting_id', meetingId)
    .in('participant_identity', identities);
  if (error) throw error;

  const consented = new Set(
    (data || []).map((consent) => consent.participant_identity)
  );
  return identities.every((identity) => consented.has(identity));
}

async function removeStartReservation(recordingId: string) {
  const { error } = await supabaseAdmin
    .from('lecture_recordings')
    .delete()
    .eq('id', recordingId)
    .eq('status', 'starting');
  if (error) {
    await supabaseAdmin
      .from('lecture_recordings')
      .update({
        status: 'failed',
        last_error: 'Recording could not be started safely.',
      })
      .eq('id', recordingId);
  }
}

export async function maybeStartClassRecording(
  meetingId: string,
  initiatedBy: string
) {
  const { data: active, error: activeError } = await supabaseAdmin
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
    .maybeSingle();
  if (activeError) throw activeError;
  if (active) return { status: active.status };

  const { egress, rooms } = liveKitClients();
  const participants = await getClassParticipants(rooms, meetingId);
  if (!hasRequiredRoles(participants)) {
    return { status: 'waiting_for_participants' };
  }
  if (!(await allParticipantsConsented(meetingId, participants))) {
    return { status: 'waiting_for_consent' };
  }

  assertDriveConfigured();
  const s3Config = getRecordingS3Config();
  const recordingId = randomUUID();
  const s3Key = `lecture-recordings/${recordingId}.mp4`;
  const name = `${meetingId}-lecture-${new Date().toISOString().replace(/[:.]/g, '-')}.mp4`;
  const { data: reservation, error: reserveError } = await supabaseAdmin
    .from('lecture_recordings')
    .insert({
      id: recordingId,
      meeting_id: meetingId,
      name,
      mime_type: 'video/mp4',
      initiated_by: initiatedBy,
      s3_key: s3Key,
      status: 'starting',
    })
    .select('id')
    .single();
  if (reserveError) {
    if (reserveError.code === '23505') return { status: 'starting' };
    throw reserveError;
  }

  let egressId: string | null = null;
  try {
    const currentParticipants = await getClassParticipants(rooms, meetingId);
    if (
      !hasRequiredRoles(currentParticipants) ||
      !(await allParticipantsConsented(meetingId, currentParticipants))
    ) {
      await removeStartReservation(reservation.id);
      return { status: 'waiting_for_consent' };
    }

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
    egressId = egressInfo.egressId;

    const { data: started, error: startError } = await supabaseAdmin
      .from('lecture_recordings')
      .update({ egress_id: egressId, status: 'recording' })
      .eq('id', reservation.id)
      .eq('status', 'starting')
      .select('id')
      .maybeSingle();
    if (startError) throw startError;
    if (!started) {
      await egress.stopEgress(egressId);
      return { status: 'stopping' };
    }

    const participantsAfterStart = await getClassParticipants(rooms, meetingId);
    if (
      !hasRequiredRoles(participantsAfterStart) ||
      !(await allParticipantsConsented(meetingId, participantsAfterStart))
    ) {
      await egress.stopEgress(egressId);
      const { error: stopError } = await supabaseAdmin
        .from('lecture_recordings')
        .update({ status: 'stopping' })
        .eq('id', reservation.id)
        .eq('status', 'recording');
      if (stopError) throw stopError;
      return { status: 'stopping' };
    }

    return { status: 'recording' };
  } catch (error) {
    let stopRequested = false;
    if (egressId) {
      try {
        await egress.stopEgress(egressId);
        stopRequested = true;
      } catch {
        console.error('Could not stop a recording after setup failed.');
      }
    }
    const { error: updateError } = await supabaseAdmin
      .from('lecture_recordings')
      .update({
        status: egressId ? (stopRequested ? 'stopping' : 'recording') : 'failed',
        last_error: 'Automatic recording setup failed.',
      })
      .eq('id', reservation.id)
      .in('status', ['starting', 'recording']);
    if (updateError) console.error('Could not update failed recording status.');
    throw error;
  }
}

export async function stopClassRecording(meetingId: string) {
  const { data: recording, error } = await supabaseAdmin
    .from('lecture_recordings')
    .select('id, egress_id, status')
    .eq('meeting_id', meetingId)
    .in('status', ['starting', 'recording'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!recording) return { stopped: false };

  if (!recording.egress_id) {
    const { error: updateError } = await supabaseAdmin
      .from('lecture_recordings')
      .update({
        status: 'failed',
        last_error: 'Class ended before recording could start.',
      })
      .eq('id', recording.id)
      .eq('status', 'starting');
    if (updateError) throw updateError;
    return { stopped: true };
  }

  const { egress } = liveKitClients();
  await egress.stopEgress(recording.egress_id);
  const { error: updateError } = await supabaseAdmin
    .from('lecture_recordings')
    .update({ status: 'stopping' })
    .eq('id', recording.id)
    .eq('status', 'recording');
  if (updateError) throw updateError;
  return { stopped: true };
}

export async function stopRecordingIfClassEnded(meetingId: string) {
  const { rooms } = liveKitClients();
  const participants = await getClassParticipants(rooms, meetingId);
  if (participants.length > 0) return { stopped: false };
  return stopClassRecording(meetingId);
}
