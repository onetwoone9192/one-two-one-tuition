
import { NextRequest, NextResponse } from 'next/server';
import { v2 as cloudinary } from 'cloudinary';
import { jwtVerify } from 'jose';

export const runtime = 'nodejs';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

export async function POST(req: NextRequest) {
  try {
    const key = process.env.LIVEKIT_API_KEY;
    const secret = process.env.LIVEKIT_API_SECRET;

    if (!key || !secret || !process.env.CLOUDINARY_API_SECRET) {
      return NextResponse.json(
        { error: 'Server configuration is incomplete.' },
        { status: 503 }
      );
    }

    // Verify classroom participant
    const authorization = req.headers.get('authorization') || '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice(7)
      : '';

    if (!token) {
      return NextResponse.json(
        { error: 'Authentication required.' },
        { status: 401 }
      );
    }

    const { payload } = await jwtVerify(
      token,
      new TextEncoder().encode(secret),
      { algorithms: ['HS256'], issuer: key }
    );

    const grant = payload.video as
      | { room?: string; roomJoin?: boolean }
      | undefined;

    let metadata: { role?: string } = {};

    try {
      metadata = JSON.parse(
        typeof payload.metadata === 'string' ? payload.metadata : '{}'
      );
    } catch {}

    if (
      !grant?.roomJoin ||
      !grant.room ||
      !['teacher', 'student'].includes(metadata.role || '')
    ) {
      return NextResponse.json(
        { error: 'Download permission denied.' },
        { status: 403 }
      );
    }

    const { publicId, resourceType, format } = await req.json();

    if (
      typeof publicId !== 'string' ||
      !['image', 'raw'].includes(resourceType) ||
      typeof format !== 'string' ||
      !/^[a-zA-Z0-9]{1,10}$/.test(format)
    ) {
      return NextResponse.json(
        { error: 'Invalid file details.' },
        { status: 400 }
      );
    }

    const roomFolder = String(grant.room).replace(
      /[^a-zA-Z0-9_-]/g,
      '_'
    );

    const expectedFolder =
      `one-two-one-tuition/class-files/${roomFolder}/`;

    if (!publicId.startsWith(expectedFolder)) {
      return NextResponse.json(
        { error: 'This file does not belong to your classroom.' },
        { status: 403 }
      );
    }

    const downloadUrl = cloudinary.utils.private_download_url(
      publicId,
      format,
      {
        resource_type: resourceType,
        type: 'authenticated',
      }
    );

    return NextResponse.json({
      success: true,
      downloadUrl,
    });
  } catch (error) {
    console.error('Secure download failed:', error);

    return NextResponse.json(
      { error: 'Could not create download link.' },
      { status: 401 }
    );
  }
}
