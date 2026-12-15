
import { NextRequest, NextResponse } from 'next/server';
import { RoomServiceClient } from 'livekit-server-sdk';
import { timingSafeEqual } from 'node:crypto';
import { supabaseAdmin } from '../../../../lib/supabaseAdmin';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    // 1. Verify admin access code
    const body = await req.json();
    const accessCode =
      body && typeof body.accessCode === 'string' ? body.accessCode : '';

    const configuredCode = process.env.ADMIN_ACCESS_CODE;

    if (!configuredCode) {
      return NextResponse.json(
        { error: 'Admin access is not configured. Check .env.local.' },
        { status: 503 }
      );
    }

    const suppliedBytes = Buffer.from(accessCode);
    const configuredBytes = Buffer.from(configuredCode);
    if (
      suppliedBytes.length !== configuredBytes.length ||
      !timingSafeEqual(suppliedBytes, configuredBytes)
    ) {
      return NextResponse.json(
        { error: 'Incorrect admin access code.' },
        { status: 401 }
      );
    }

    // 2. Read LiveKit credentials
    const url = process.env.LIVEKIT_URL;
    const key = process.env.LIVEKIT_API_KEY;
    const secret = process.env.LIVEKIT_API_SECRET;

    if (!url || !key || !secret) {
      return NextResponse.json(
        { error: 'LiveKit server credentials are missing.' },
        { status: 503 }
      );
    }

    // 3. Convert WebSocket URL to HTTP URL
    const livekitHttpUrl = url
      .trim()
      .replace(/^wss:/i, 'https:')
      .replace(/^ws:/i, 'http:')
      .replace(/\/$/, '');

    // 4. Connect to LiveKit server
    const service = new RoomServiceClient(
      livekitHttpUrl,
      key,
      secret
    );

    // 5. Get active rooms
    const rooms = await service.listRooms();

    // 6. Get participants from each room
    const result = await Promise.all(
      rooms.map(async (room) => {
        const participants = await service.listParticipants(room.name);

        return {
          name: room.name,
          createdAt: room.creationTime
            ? Number(room.creationTime)
            : null,
          numParticipants: participants.length,

          participants: participants.map((p) => {
            let metadata: {
              displayName?: string;
              role?: string;
            } = {};

            try {
              metadata = JSON.parse(p.metadata || '{}');
            } catch {
              metadata = {};
            }

            return {
              identity: p.identity,
              name: metadata.displayName || p.name || p.identity,
              role: metadata.role || 'participant',
              joinedAt: p.joinedAt
                ? Number(p.joinedAt)
                : null,
            };
          }),
        };
      })
    );

    const [filesResult, recordingsResult] = await Promise.all([
      supabaseAdmin
        .from('classroom_files')
        .select('id, meeting_id, name, mime_type, created_at, expires_at')
        .gt('expires_at', new Date().toISOString())
        .order('created_at', { ascending: false })
        .limit(500),
      supabaseAdmin
        .from('lecture_recordings')
        .select('id, meeting_id, name, created_at, uploaded_at, expires_at')
        .eq('status', 'available')
        .gt('expires_at', new Date().toISOString())
        .order('uploaded_at', { ascending: false })
        .limit(500),
    ]);

    const materialsError = Boolean(filesResult.error || recordingsResult.error);
    if (materialsError) {
      console.error('Admin class materials metadata query failed.');
    }

    type FileMetadata = {
      id: string;
      meeting_id: string;
      name: string;
      mime_type: string;
      created_at: string;
      expires_at: string;
    };
    type RecordingMetadata = {
      id: string;
      meeting_id: string;
      name: string;
      created_at: string;
      uploaded_at: string | null;
      expires_at: string;
    };
    const files = (filesResult.data || []) as FileMetadata[];
    const recordings = (recordingsResult.data || []) as RecordingMetadata[];
    const materials = new Map<
      string,
      {
        meetingId: string;
        files: FileMetadata[];
        recordings: RecordingMetadata[];
      }
    >();
    if (!materialsError) {
      for (const file of files) {
        const material = materials.get(file.meeting_id) || {
          meetingId: file.meeting_id,
          files: [],
          recordings: [],
        };
        material.files.push(file);
        materials.set(file.meeting_id, material);
      }
      for (const recording of recordings) {
        const material = materials.get(recording.meeting_id) || {
          meetingId: recording.meeting_id,
          files: [],
          recordings: [],
        };
        material.recordings.push(recording);
        materials.set(recording.meeting_id, material);
      }
    }

    return NextResponse.json({
      rooms: result,
      materials: Array.from(materials.values()),
      materialsError: materialsError
        ? 'Class files and recordings are unavailable. Check Supabase configuration and confirm the storage migration is applied.'
        : null,
    });

  } catch (error) {
    console.error('Admin room list failed:', error);

    return NextResponse.json(
      {
        error: 'Could not load active rooms. Check server logs.',
      },
      { status: 500 }
    );
  }
}
