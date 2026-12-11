
import { NextRequest, NextResponse } from 'next/server';
import { RoomServiceClient } from 'livekit-server-sdk';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    // 1. Verify admin access code
    const { accessCode } = await req.json();

    const configuredCode = process.env.ADMIN_ACCESS_CODE;

    if (!configuredCode) {
      return NextResponse.json(
        { error: 'Admin access is not configured. Check .env.local.' },
        { status: 503 }
      );
    }

    if (
      typeof accessCode !== 'string' ||
      accessCode !== configuredCode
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

    console.log('Admin LiveKit URL:', livekitHttpUrl);

    // 4. Connect to LiveKit server
    const service = new RoomServiceClient(
      livekitHttpUrl,
      key,
      secret
    );

    // 5. Get active rooms
    const rooms = await service.listRooms();

    console.log('Active rooms found:', rooms.length);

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

    // 7. Send room data to admin dashboard
    return NextResponse.json({ rooms: result });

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
