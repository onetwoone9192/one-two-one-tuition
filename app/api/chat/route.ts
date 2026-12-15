import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';
import {
  authErrorResponse,
  verifyParticipant,
} from '../../../lib/livekitParticipant';

const FILE_PREFIX = '__OTT_FILE__:';
const MESSAGE_LIFETIME_MS = 5 * 24 * 60 * 60 * 1000;

type FileAttachment = {
  type: 'file';
  fileId: string;
  name: string;
  mimeType: string;
  size: number;
};

export async function GET(request: NextRequest) {
  const meetingId = request.nextUrl.searchParams.get('meeting')?.trim() || '';
  if (!meetingId || meetingId.length > 200) {
    return NextResponse.json({ error: 'Valid Meeting ID is required.' }, { status: 400 });
  }

  try {
    await verifyParticipant(request, meetingId, { allowAdmin: true });
    const now = new Date().toISOString();
    const { data, error } = await supabaseAdmin
      .from('chat_messages')
      .select(
        'id, meeting_id, sender_identity, sender_name, sender_role, message_text, attachment, created_at, expires_at'
      )
      .eq('meeting_id', meetingId)
      .gt('expires_at', now)
      .order('created_at', { ascending: true })
      .limit(500);

    if (error) throw error;

    return NextResponse.json(
      { messages: data },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    const failure = authErrorResponse(error);
    return NextResponse.json(
      { error: failure.status === 500 ? 'Unable to load chat history.' : failure.error },
      { status: failure.status }
    );
  }
}

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid message request.' }, { status: 400 });
  }

  const meetingId =
    typeof body.meetingId === 'string' ? body.meetingId.trim() : '';
  const messageText =
    typeof body.messageText === 'string' ? body.messageText.trim() : '';
  const suppliedAttachment = body.attachment;

  if (!meetingId || meetingId.length > 200) {
    return NextResponse.json({ error: 'Valid Meeting ID is required.' }, { status: 400 });
  }
  if (
    suppliedAttachment === undefined &&
    (!messageText || messageText.length > 5000)
  ) {
    return NextResponse.json({ error: 'Valid message is required.' }, { status: 400 });
  }
  if (
    suppliedAttachment !== undefined &&
    (!suppliedAttachment ||
      typeof suppliedAttachment !== 'object' ||
      typeof (suppliedAttachment as Record<string, unknown>).fileId !== 'string')
  ) {
    return NextResponse.json({ error: 'Invalid attachment.' }, { status: 400 });
  }

  try {
    const participant = await verifyParticipant(request, meetingId);
    if (participant.role === 'admin') {
      return NextResponse.json({ error: 'Admins have read-only chat access.' }, { status: 403 });
    }
    let attachment: FileAttachment | null = null;
    if (suppliedAttachment) {
      const fileId = (suppliedAttachment as Record<string, unknown>).fileId as string;
      const { data: file, error: fileError } = await supabaseAdmin
        .from('classroom_files')
        .select('id, name, mime_type, size_bytes')
        .eq('id', fileId)
        .eq('meeting_id', meetingId)
        .gt('expires_at', new Date().toISOString())
        .maybeSingle();

      if (fileError) throw fileError;
      if (!file) {
        return NextResponse.json(
          { error: 'Attachment does not belong to this meeting or has expired.' },
          { status: 403 }
        );
      }

      attachment = {
        type: 'file',
        fileId: file.id,
        name: file.name,
        mimeType: file.mime_type,
        size: file.size_bytes,
      };
    }

    const createdAt = new Date();
    const expiresAt = new Date(
      createdAt.getTime() + MESSAGE_LIFETIME_MS
    ).toISOString();
    const storedText = attachment
      ? FILE_PREFIX + JSON.stringify(attachment)
      : messageText;
    const { data, error } = await supabaseAdmin
      .from('chat_messages')
      .insert({
        meeting_id: meetingId,
        sender_identity: participant.identity,
        sender_name: participant.name,
        sender_role: participant.role,
        message_text: storedText,
        attachment,
        created_at: createdAt.toISOString(),
        expires_at: expiresAt,
      })
      .select(
        'id, meeting_id, sender_identity, sender_name, sender_role, message_text, attachment, created_at, expires_at'
      )
      .single();

    if (error) throw error;
    return NextResponse.json({ message: data }, { status: 201 });
  } catch (error) {
    const failure = authErrorResponse(error);
    return NextResponse.json(
      { error: failure.status === 500 ? 'Unable to save message.' : failure.error },
      { status: failure.status }
    );
  }
}
