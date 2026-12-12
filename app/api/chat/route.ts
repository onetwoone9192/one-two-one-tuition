
import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';

const FILE_PREFIX = '__OTT_FILE__:';

type AttachmentInfo = {
  type: 'file';
  name: string;
  publicId: string;
  resourceType: 'image' | 'raw';
  format: string;
  size: number;
  mimeType: string;
};

async function verifyParticipant(req: NextRequest, meetingId: string) {
  const auth = req.headers.get('authorization');
  const token = auth?.startsWith('Bearer ') ? auth.slice(7) : '';

  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;

  if (!token || !apiKey || !apiSecret) {
    throw new Error('Unauthorized');
  }

  const { payload } = await jwtVerify(
    token,
    new TextEncoder().encode(apiSecret),
    {
      algorithms: ['HS256'],
      issuer: apiKey,
    }
  );

  const video = payload.video as {
    room?: string;
    roomJoin?: boolean;
  } | undefined;

  let metadata: { role?: string; displayName?: string } = {};

  if (typeof payload.metadata === 'string') {
    metadata = JSON.parse(payload.metadata);
  }

  const role = metadata.role;
  const identity = payload.sub;
  const name = metadata.displayName || identity;

  if (
    !identity ||
    video?.roomJoin !== true ||
    video.room !== meetingId ||
    !['teacher', 'student'].includes(role || '')
  ) {
    throw new Error('Forbidden');
  }

  return { identity, name, role };
}

// GET: Load saved chat history
export async function GET(req: NextRequest) {
  try {
    const meetingId = req.nextUrl.searchParams.get('meeting');

    if (!meetingId) {
      return NextResponse.json(
        { error: 'Meeting ID required' },
        { status: 400 }
      );
    }

    await verifyParticipant(req, meetingId);

    const { data, error } = await supabaseAdmin
      .from('chat_messages')
      .select('*')
      .eq('meeting_id', meetingId)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: true })
      .limit(500);

    if (error) throw error;

    return NextResponse.json(
      { messages: data },
      {
        headers: { 'Cache-Control': 'no-store' },
      }
    );
  } catch (error) {
    console.error('Chat history error:', error);

    return NextResponse.json(
      { error: 'Unable to load chat history' },
      { status: 401 }
    );
  }
}

// POST: Save text messages and attachment details
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    const meetingId = String(body.meetingId || '').trim();
    const messageText = String(body.messageText || '').trim();
    const attachment = body.attachment as AttachmentInfo | undefined;

    if (!meetingId || meetingId.length > 200) {
      return NextResponse.json(
        { error: 'Valid meeting ID is required' },
        { status: 400 }
      );
    }

    if (attachment) {
      if (
        attachment.type !== 'file' ||
        !attachment.name ||
        !attachment.publicId ||
        !['image', 'raw'].includes(attachment.resourceType) ||
        !attachment.format ||
        !attachment.mimeType ||
        !Number.isFinite(attachment.size) ||
        attachment.size <= 0
      ) {
        return NextResponse.json(
          { error: 'Invalid attachment details' },
          { status: 400 }
        );
      }
    } else if (!messageText || messageText.length > 5000) {
      return NextResponse.json(
        { error: 'Valid message is required' },
        { status: 400 }
      );
    }

    const participant = await verifyParticipant(req, meetingId);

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
        attachment: attachment || null,
      })
      .select()
      .single();

    if (error) throw error;

    return NextResponse.json(
      { message: data },
      { status: 201 }
    );
  } catch (error) {
    console.error('Save message error:', error);

    return NextResponse.json(
      { error: 'Unable to save message' },
      { status: 401 }
    );
  }
}
