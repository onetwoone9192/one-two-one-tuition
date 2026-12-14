
'use client';

import {
  ControlBar,
  GridLayout,
  LiveKitRoom,
  ParticipantTile,
  RoomAudioRenderer,
  useTracks,
} from '@livekit/components-react';
import { Track, type Participant } from 'livekit-client';

import '@livekit/components-styles';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import ClassChat from './ClassChat';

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
  const tracks = useTracks(
    [Track.Source.Camera, Track.Source.ScreenShare],
    { onlySubscribed: true }
  );

  const visibleTracks = tracks.filter(
    (track) => !isAdminParticipant(track.participant)
  );

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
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
      {role !== 'admin' && <ControlBar />}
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
    fetch('/api/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        room: meeting,
        identity: name,
        role,
        adminAccessCode:
          role === 'admin'
            ? sessionStorage.getItem('ott_admin_code')
            : undefined,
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
      .finally(() => setBusy(false));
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
        <p>
          Set the LiveKit values in your .env.local file,
          then restart the server.
        </p>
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
        Live Class Connection. Participants are informed that AI is monitoring this class. Do not share personal details in class.
      </div>

      <LiveKitRoom
        token={token}
        serverUrl={serverUrl}
        connect={true}
        video={role !== 'admin'}
        audio={role !== 'admin'}
        onDisconnected={(reason) =>
          console.log('LiveKit disconnected:', reason)
        }
        data-lk-theme="default"
        style={{ height: 'calc(100vh - 118px)' }}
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
