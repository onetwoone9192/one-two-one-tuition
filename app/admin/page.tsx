
'use client';

import { useCallback, useState } from 'react';

type Participant = {
  identity: string;
  name: string;
  role: string;
  joinedAt: number | null;
};

type ActiveRoom = {
  name: string;
  createdAt: number | null;
  numParticipants: number;
  participants: Participant[];
};

type ClassMaterials = {
  meetingId: string;
  files: { id: string; name: string; mime_type: string }[];
  recordings: { id: string; name: string; uploaded_at: string | null }[];
};

export default function AdminPage() {
  const [code, setCode] = useState('');
  const [rooms, setRooms] = useState<ActiveRoom[]>([]);
  const [materials, setMaterials] = useState<ClassMaterials[]>([]);
  const [materialsError, setMaterialsError] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [authorized, setAuthorized] = useState(false);

  const loadRooms = useCallback(async () => {
    if (!code.trim() || loading) return;

    setLoading(true);
    setError('');

    try {
      const response = await fetch('/api/admin/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessCode: code })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Unable to load active classes.');
      }

      setRooms(data.rooms || []);
      setMaterials(data.materials || []);
      setMaterialsError(data.materialsError || '');
      setAuthorized(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
      setAuthorized(false);
    } finally {
      setLoading(false);
    }
  }, [code, loading]);

  function openClassMaterials(meetingId: string) {
    sessionStorage.setItem('ott_admin_code', code);
    location.href = `/room?name=Admin&meeting=${encodeURIComponent(meetingId)}&role=admin`;
  }

  return (
    <main className="admin-shell">
      <header className="admin-header">
        <a href="/">← One Two One Tuition</a>
        <span className="admin-label">ADMIN CONSOLE</span>
      </header>

      <section className="admin-content">
        <div className="admin-title">
          <div>
            <div className="eyebrow">AUTHORIZED CLASS OVERSIGHT</div>
            <h1>Live class monitoring</h1>
            <p>
              Admin access is disclosed to participants. Moderators may listen
              and speak; their camera is disabled and their tile is not shown.
            </p>
          </div>
          <span className="admin-shield">♢</span>
        </div>

        {!authorized && (
          <form
            className="admin-login"
            onSubmit={(e) => {
              e.preventDefault();
              void loadRooms();
            }}
          >
            <h2>Admin access</h2>

            <label htmlFor="admin-code">Admin access code</label>

            <input
              id="admin-code"
              type="password"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Enter admin access code"
              autoComplete="current-password"
            />

            <button
              type="submit"
              disabled={!code.trim() || loading}
            >
              {loading ? 'Checking…' : 'Open admin dashboard'}
            </button>

            {error && <p className="admin-error">{error}</p>}

            <small>
              Set ADMIN_ACCESS_CODE in your private .env.local file.
              Do not share it with teachers or students.
            </small>
          </form>
        )}

        {authorized && (
          <>
            <div className="admin-toolbar">
              <div>
                <b>{rooms.length}</b> active classes
              </div>
              <button onClick={() => void loadRooms()} disabled={loading}>
                {loading ? 'Refreshing…' : 'Refresh list'}
              </button>
            </div>

            {rooms.length === 0 ? (
              <div className="empty-rooms">
                <h2>No active classes right now</h2>
                <p>
                  When a teacher and student join a LiveKit room,
                  it will appear here.
                </p>
              </div>
            ) : (
              <div className="room-list">
                {rooms.map((room) => (
                  <article className="admin-room" key={room.name}>
                    <div className="room-row">
                      <b>Meeting: {room.name}</b>
                      <span>{room.numParticipants} connected</span>
                    </div>

                    <div className="room-people">
                      <span>
                        Teacher: {room.participants.find(
                          p => p.role === 'teacher'
                        )?.name || 'Not joined'}
                      </span>
                      <span>
                        Student: {room.participants.find(
                          p => p.role === 'student'
                        )?.name || 'Not joined'}
                      </span>
                    </div>

                    <button onClick={() => openClassMaterials(room.name)}>
                      Join disclosed class ↗
                    </button>
                  </article>
                ))}
              </div>
            )}

            <section aria-label="Class files and recordings">
              <h2>Class files and recordings</h2>
              {materialsError ? (
                <p className="admin-error" role="alert">
                  {materialsError}
                </p>
              ) : materials.length === 0 ? (
                <p>No unexpired shared files or recordings.</p>
              ) : (
                <div className="room-list">
                  {materials.map((material) => (
                    <article className="admin-room" key={material.meetingId}>
                      <div className="room-row">
                        <b>Meeting: {material.meetingId}</b>
                        <span>
                          {material.files.length} files · {material.recordings.length} recordings
                        </span>
                      </div>
                      <ul>
                        {material.files.map((file) => (
                          <li key={file.id}>{file.name}</li>
                        ))}
                        {material.recordings.map((recording) => (
                          <li key={recording.id}>{recording.name}</li>
                        ))}
                      </ul>
                      <button onClick={() => openClassMaterials(material.meetingId)}>
                        Open meeting history and materials ↗
                      </button>
                    </article>
                  ))}
                </div>
              )}
            </section>

            <button
              className="admin-logout"
              onClick={() => {
                setAuthorized(false);
                setRooms([]);
                setCode('');
                sessionStorage.removeItem('ott_admin_code');
              }}
            >
              Lock admin dashboard
            </button>
          </>
        )}
      </section>
    </main>
  );
}
