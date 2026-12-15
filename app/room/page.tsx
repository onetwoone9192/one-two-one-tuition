
'use client';

import {
  ControlBar,
  GridLayout,
  LiveKitRoom,
  ParticipantTile,
  RoomAudioRenderer,
  useParticipants,
  useTracks,
} from '@livekit/components-react';
import { Track, type Participant } from 'livekit-client';

import '@livekit/components-styles';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import ClassChat from './ClassChat';
import RecordingControls from './RecordingControls';

function isAdminParticipant(participant: Participant) {
  if (participant.identity.startsWith('admin-')) return true;

  try {
    const metadata = JSON.parse(participant.metadata || '{}') as {
      role?: string;
    };
    return metadata.role === 'admin';
  } catch {
    return false;
  }
}

function ClassroomConference({ role }: { role: string }) {
  const participants = useParticipants();
  const tracks = useTracks(
    [Track.Source.Camera, Track.Source.ScreenShare],
    { onlySubscribed: true }
  );
  const adminPresent = participants.some(isAdminParticipant);

  const visibleTracks = tracks.filter(
    (track) => !isAdminParticipant(track.participant)
  );

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      {adminPresent && (
        <div
          role="status"
          aria-live="polite"
          style={{
            background: '#fff2cc',
            color: '#3b2f00',
            fontSize: 14,
            fontWeight: 600,
            padding: '8px 14px',
          }}
        >
          An authorized moderator is present and may listen and speak. Their
          camera is disabled and their video tile is not shown.
        </div>
      )}
      <div style={{ flex: 1, minHeight: 0 }}>
        {visibleTracks.length > 0 ? (
          <GridLayout tracks={visibleTracks}>
            <ParticipantTile />
          </GridLayout>
        ) : (
          <div
            style={{
              height: '100%',
              display: 'grid',
              placeContent: 'center',
              color: '#eaf1fb',
            }}
          >
            Waiting for class participants…
          </div>
        )}
      </div>
      <ControlBar
        controls={
          role === 'admin'
            ? {
                camera: false,
                microphone: true,
                chat: false,
                screenShare: false,
                leave: true,
                settings: false,
              }
            : undefined
        }
      />
    </div>
  );
}

function RoomInner() {
  const q = useSearchParams();

  const name = q.get('name') || 'Guest';
  const meeting = q.get('meeting') || '';
  const role = q.get('role') || 'student';

  const [token, setToken] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    const adminAccessCode =
      role === 'admin' ? sessionStorage.getItem('ott_admin_code') : undefined;

    fetch('/api/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        room: meeting,
        identity: name,
        role,
        adminAccessCode,
      }),
    })
      .then(async (r) => {
        const d = await r.json();

        if (!r.ok) {
          throw new Error(d.error || 'Could not create access token');
        }

        setToken(d.token);
        setServerUrl(d.url);
      })
      .catch((e) => setError(e.message))
      .finally(() => {
        if (role === 'admin') sessionStorage.removeItem('ott_admin_code');
        setBusy(false);
      });
  }, [meeting, name, role]);

  if (busy) {
    return (
      <main className="loading">
        Connecting securely to classroom…
      </main>
    );
  }

  if (error) {
    return (
      <main className="loading">
        <h2>Classroom is not configured yet</h2>
        <p>{error}</p>
        {error.includes('Supabase recording authorization') ? (
          <p>
            Check SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the server
            environment, then apply the storage and recording retention
            migration. On Vercel, redeploy after updating environment variables.
          </p>
        ) : error.includes('LiveKit configuration') ? (
          <p>
            Check LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET in the
            server environment, then restart or redeploy.
          </p>
        ) : (
          <p>Check the server configuration and try again.</p>
        )}
        <a href="/">Back</a>
      </main>
    );
  }

  return (
    <main className="room-shell">
      <header className="room-head">
        <a href="/">← One Two One Tuition</a>

        <div>
          <b>Meeting ID:</b> {meeting}{' '}
          <span className="role-pill">{role}</span>
        </div>
      </header>

      <div className="notice">
        Live class notice: recording starts automatically after the teacher and
        student are connected and both explicitly consent. An authorized admin
        may join, listen, and speak; their video tile is not shown to the class.
      </div>
      <RecordingControls token={token} meetingId={meeting} role={role} />

      <LiveKitRoom
        token={token}
        serverUrl={serverUrl}
        connect={true}
        video={role !== 'admin'}
        audio={true}
        onDisconnected={(reason) =>
          console.log('LiveKit disconnected:', reason)
        }
        data-lk-theme="default"
        style={{ height: 'calc(100vh - 180px)' }}
      >
        <ClassroomConference role={role} />

        <RoomAudioRenderer />

        <ClassChat
          token={token}
          room={meeting}
          role={role}
        />
      </LiveKitRoom>
    </main>
  );
}

export default function Room() {
  return (
    <Suspense
      fallback={
        <main className="loading">
          Loading classroom…
        </main>
      }
    >
      <RoomInner />
    </Suspense>
  );
}
