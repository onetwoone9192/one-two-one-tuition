
import { timingSafeEqual } from 'node:crypto';
import { AccessToken } from 'livekit-server-sdk';
import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabaseAdmin';

export const runtime = 'nodejs';

function matchesAccessCode(supplied: unknown, configured: string) {
  if (typeof supplied !== 'string') return false;
  const suppliedBytes = Buffer.from(supplied);
  const configuredBytes = Buffer.from(configured);
  return (
    suppliedBytes.length === configuredBytes.length &&
    timingSafeEqual(suppliedBytes, configuredBytes)
  );
}

export async function POST(req: NextRequest) {
  try {
    const {
      room,
      identity,
      role,
      adminAccessCode,
      teacherAccessCode,
      studentAccessCode,
    } = await req.json();

    if (
      typeof room !== 'string' ||
      !room.trim() ||
      room.trim().length > 200 ||
      typeof identity !== 'string' ||
      !identity.trim() ||
      identity.trim().length > 100 ||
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

    if (role === 'teacher') {
      const configuredCode = process.env.TEACHER_ACCESS_CODE;
      if (!configuredCode) {
        return NextResponse.json(
          { error: 'Teacher access is not configured.' },
          { status: 503 }
        );
      }

      if (!matchesAccessCode(teacherAccessCode, configuredCode)) {
        return NextResponse.json(
          { error: 'Incorrect teacher access code.' },
          { status: 401 }
        );
      }
    }

    if (role === 'student') {
      const configuredCode = process.env.STUDENT_ACCESS_CODE;
      if (!configuredCode) {
        return NextResponse.json(
          { error: 'Student access is not configured.' },
          { status: 503 }
        );
      }

      if (!matchesAccessCode(studentAccessCode, configuredCode)) {
        return NextResponse.json(
          { error: 'Incorrect student access code.' },
          { status: 401 }
        );
      }
    }

    if (role === 'teacher' || role === 'student') {
      const { data: activeRecording, error } = await supabaseAdmin
        .from('lecture_recordings')
        .select('id')
        .eq('meeting_id', room.trim())
        .in('status', ['starting', 'recording', 'stopping'])
        .limit(1)
        .maybeSingle();

      if (error) {
        return NextResponse.json(
          { error: 'Classroom recording authorization is unavailable.' },
          { status: 503 }
        );
      }
      if (activeRecording) {
        return NextResponse.json(
          { error: 'This class is recording. Rejoining is temporarily disabled.' },
          { status: 409 }
        );
      }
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

      if (!matchesAccessCode(adminAccessCode, configuredCode)) {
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
