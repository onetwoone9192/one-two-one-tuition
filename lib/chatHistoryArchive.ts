import 'server-only';
import {
  findDriveFileByAppProperty,
  setDriveFileAppProperties,
  uploadOrUpdateTextFile,
} from './googleDrive';
import { supabaseAdmin } from './supabaseAdmin';

type ChatRow = {
  meeting_id: string;
  sender_identity: string;
  sender_name: string;
  sender_role: string;
  message_text: string;
  attachment: unknown;
  created_at: string;
  expires_at: string;
};

export async function syncChatHistoryArchives(
  now = new Date(),
  meetingIdFilter?: string
) {
  const cutoff = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000).toISOString();
  let query = supabaseAdmin
    .from('chat_messages')
    .select(
      'meeting_id, sender_identity, sender_name, sender_role, message_text, attachment, created_at, expires_at'
    )
    .gte('created_at', cutoff)
    .order('meeting_id')
    .order('created_at', { ascending: true })
    .limit(5000);
  if (meetingIdFilter) {
    query = query.eq('meeting_id', meetingIdFilter);
  }
  const { data: messages, error } = await query;
  if (error) throw error;

  const byMeeting = new Map<string, ChatRow[]>();
  for (const message of (messages || []) as ChatRow[]) {
    const meetingMessages = byMeeting.get(message.meeting_id) || [];
    meetingMessages.push(message);
    byMeeting.set(message.meeting_id, meetingMessages);
  }

  let synced = 0;
  for (const [meetingId, meetingMessages] of byMeeting) {
    const latestExpiry = meetingMessages.reduce(
      (latest, message) =>
        Date.parse(message.expires_at) > latest ? Date.parse(message.expires_at) : latest,
      now.getTime()
    );
    const expiresAt = new Date(
      Math.max(latestExpiry, now.getTime()) 
    ).toISOString();
    const { data: metadata } = await supabaseAdmin
      .from('chat_archives')
      .select('drive_file_id')
      .eq('meeting_id', meetingId)
      .maybeSingle();
    const metadataStart = await supabaseAdmin
      .from('chat_archives')
      .upsert(
        {
          meeting_id: meetingId,
          drive_file_id: metadata?.drive_file_id || null,
          name: `${meetingId}-chat-history.json`,
          expires_at: expiresAt,
          sync_status: 'syncing',
          sync_attempt_count: 1,
          next_sync_attempt_at: null,
          last_sync_error: null,
        },
        { onConflict: 'meeting_id' }
      )
      .select('meeting_id')
      .maybeSingle();
    if (metadataStart.error) throw metadataStart.error;

    try {
      const existingFileId =
        metadata?.drive_file_id ||
        (await findDriveFileByAppProperty(
          'ott_chat_archive_meeting_id',
          meetingId
        ));
      const fileId = await uploadOrUpdateTextFile({
        existingFileId,
        name: `${meetingId}-chat-history.json`,
        text: JSON.stringify(
          {
            meetingId,
            archivedAt: now.toISOString(),
            messages: meetingMessages,
          },
          null,
          2
        ),
        appProperties: {
          ott_kind: 'chat_history_archive',
          ott_chat_archive_meeting_id: meetingId,
          ott_expires_at: expiresAt,
        },
      });
      await setDriveFileAppProperties(fileId, {
        ott_kind: 'chat_history_archive',
        ott_chat_archive_meeting_id: meetingId,
        ott_expires_at: expiresAt,
      });
      const { data: finalized, error: finalizeError } = await supabaseAdmin
        .from('chat_archives')
        .update({
          drive_file_id: fileId,
          name: `${meetingId}-chat-history.json`,
          expires_at: expiresAt,
          sync_status: 'synced',
          sync_attempt_count: 0,
          next_sync_attempt_at: null,
          last_sync_error: null,
          updated_at: now.toISOString(),
        })
        .eq('meeting_id', meetingId)
        .eq('sync_status', 'syncing')
        .select('meeting_id')
        .maybeSingle();
      if (finalizeError) throw finalizeError;
      if (!finalized) throw new Error('Chat archive sync state changed.');
      synced += 1;
    } catch (archiveError) {
      const { data: failed, error: failedError } = await supabaseAdmin
        .from('chat_archives')
        .update({
          sync_status: 'failed',
          sync_attempt_count: 1,
          next_sync_attempt_at: new Date(now.getTime() + 60_000).toISOString(),
          last_sync_error:
            archiveError instanceof Error ? archiveError.name : 'Archive sync failed.',
          updated_at: now.toISOString(),
        })
        .eq('meeting_id', meetingId)
        .eq('sync_status', 'syncing')
        .select('meeting_id')
        .maybeSingle();
      if (failedError) throw failedError;
      if (!failed) throw new Error('Chat archive sync state changed before failure update.');
    }
  }
  return { synced, meetings: byMeeting.size };
}
