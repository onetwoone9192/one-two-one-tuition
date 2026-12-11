
import { AccessToken } from 'livekit-server-sdk';
import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    const { room, identity, role, adminAccessCode } = await req.json();

    if (
      typeof room !== 'string' ||
      !room.trim() ||
      typeof identity !== 'string' ||
      !identity.trim() ||
      !role
    ) {
      return NextResponse.json(
        { error: 'Meeting ID, name and role are required.' },
        { status: 400 }
      );
    }

    if (!['teacher', 'student', 'admin'].includes(role)) {
      return NextResponse.json(
        { error: 'Invalid role.' },
        { status: 400 }
      );
    }

    // Verify admin access code
    if (role === 'admin') {
      const configuredCode = process.env.ADMIN_ACCESS_CODE;

      if (!configuredCode) {
        return NextResponse.json(
          { error: 'Admin access is not configured.' },
          { status: 503 }
        );
      }

      if (
        typeof adminAccessCode !== 'string' ||
        adminAccessCode !== configuredCode
      ) {
        return NextResponse.json(
          { error: 'Incorrect admin access code.' },
          { status: 401 }
        );
      }
    }

    const url = process.env.LIVEKIT_URL;
    const key = process.env.LIVEKIT_API_KEY;
    const secret = process.env.LIVEKIT_API_SECRET;

    if (!url || !key || !secret) {
      return NextResponse.json(
        { error: 'LiveKit configuration is missing.' },
        { status: 503 }
      );
    }

    const participantIdentity =
      `${role}-${identity.trim().slice(0, 40)}-${crypto.randomUUID().slice(0, 8)}`;

    const at = new AccessToken(key, secret, {
      identity: participantIdentity,
      ttl: '2h',
      metadata: JSON.stringify({
        displayName: identity.trim(),
        role,
      }),
    });

    at.addGrant({
      room: room.trim(),
      roomJoin: true,
      canPublish: role !== 'admin',
      canSubscribe: true,
      canPublishData: role !== 'admin',
    });

    return NextResponse.json({
      token: await at.toJwt(),
      url,
    });
  } catch (error) {
    console.error('Token creation failed:', error);

    return NextResponse.json(
      { error: 'Could not create classroom token.' },
      { status: 500 }
    );
  }
}
