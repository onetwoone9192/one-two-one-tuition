
'use client';

import { useEffect, useRef, useState } from 'react';
import { useChat } from '@livekit/components-react';

type FileInfo = {
  type: 'file';
  name: string;
  publicId: string;
  resourceType: 'image' | 'raw';
  format: string;
  size: number;
  mimeType: string;
};

type SavedMessage = {
  id: number | string;
  meeting_id: string;
  sender_identity: string;
  sender_name: string;
  sender_role: string;
  message_text: string;
  attachment: FileInfo | null;
  created_at: string;
};

const FILE_PREFIX = '__OTT_FILE__:';

const allowedTypes = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
];

export default function ClassChat({
  token,
  room,
  role,
}: {
  token: string;
  room: string;
  role: string;
}) {
  const { chatMessages, send, isSending } = useChat();

  const [message, setMessage] = useState('');
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [history, setHistory] = useState<SavedMessage[]>([]);
  const [downloadUrls, setDownloadUrls] = useState<Record<string, string>>({});

  const fileInput = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Load saved messages from Supabase
  useEffect(() => {
    let cancelled = false;

    async function loadHistory() {
      try {
        const response = await fetch(
          `/api/chat?meeting=${encodeURIComponent(room)}`,
          {
            headers: {
              Authorization: `Bearer ${token}`,
            },
            cache: 'no-store',
          }
        );

        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.error || 'History load failed');
        }

        if (!cancelled) {
          setHistory(data.messages || []);
        }
      } catch (err) {
        console.error('Chat history error:', err);
        if (!cancelled) {
          setError('Chat history load nahi hui. Connection check karo.');
        }
      }
    }

    loadHistory();

    return () => {
      cancelled = true;
    };
  }, [room, token, chatMessages]);

  // Scroll to latest message
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [history, chatMessages]);

  // Prepare secure download links for saved and live attachments
  useEffect(() => {
    let cancelled = false;

    async function loadFileLinks() {
      const files: FileInfo[] = [];

      for (const saved of history) {
        if (saved.attachment) {
          files.push(saved.attachment);
        } else if (saved.message_text.startsWith(FILE_PREFIX)) {
          try {
            files.push(
              JSON.parse(saved.message_text.slice(FILE_PREFIX.length))
            );
          } catch {
            // Ignore invalid attachment data
          }
        }
      }

      for (const msg of chatMessages) {
        if (!msg.message.startsWith(FILE_PREFIX)) continue;

        try {
          files.push(
            JSON.parse(msg.message.slice(FILE_PREFIX.length))
          );
        } catch {
          // Ignore invalid attachment data
        }
      }

      for (const info of files) {
        if (downloadUrls[info.publicId]) continue;

        try {
          const response = await fetch('/api/download', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              publicId: info.publicId,
              resourceType: info.resourceType,
              format: info.format,
            }),
          });

          const data = await response.json();

          if (response.ok && data.downloadUrl && !cancelled) {
            setDownloadUrls((old) => ({
              ...old,
              [info.publicId]: data.downloadUrl,
            }));
          }
        } catch (err) {
          console.error('File link error:', err);
        }
      }
    }

    loadFileLinks();

    return () => {
      cancelled = true;
    };
  }, [history, chatMessages, token, downloadUrls]);

  async function saveToDatabase(
    messageText: string,
    attachment?: FileInfo
  ) {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        meetingId: room,
        messageText,
        ...(attachment ? { attachment } : {}),
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || 'Message save nahi hua.');
    }

    setHistory((old) => [...old, data.message]);
  }

  async function sendMessage(e: React.FormEvent) {
    e.preventDefault();

    const text = message.trim();

    if (!text || isSending || role === 'admin') return;

    setError('');

    try {
      await saveToDatabase(text);
      await send(text);
      setMessage('');
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Message send nahi hua.'
      );
    }
  }

  async function uploadFile(file?: File) {
    if (!file || role === 'admin') return;

    setError('');

    if (!allowedTypes.includes(file.type)) {
      setError('Ye file type allowed nahi hai.');
      return;
    }

    if (file.size > 10 * 1024 * 1024 || file.size === 0) {
      setError('File 10 MB se chhoti honi chahiye.');
      return;
    }

    setUploading(true);

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('room', room);

      const response = await fetch('/api/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
        },
        body: formData,
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'File upload failed.');
      }

      const fileInfo: FileInfo = {
        type: 'file',
        name: data.file.name,
        publicId: data.file.publicId,
        resourceType: data.file.resourceType,
        format: data.file.format,
        size: data.file.size,
        mimeType: data.file.type,
      };

      await saveToDatabase('', fileInfo);
      await send(FILE_PREFIX + JSON.stringify(fileInfo));
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'File upload nahi hua.'
      );
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  }

  function renderFile(info: FileInfo, key: string | number) {
    const url = downloadUrls[info.publicId];
    const isImage = info.mimeType.startsWith('image/');

    return (
      <div className="ott-file-card" key={key}>
        <div>📎 <b>{info.name}</b></div>
        <small>{(info.size / 1024).toFixed(1)} KB</small>

        {isImage && url && (
          <img
            src={url}
            alt={info.name}
            style={{
              display: 'block',
              maxWidth: '100%',
              maxHeight: 180,
              objectFit: 'contain',
              marginTop: 8,
              borderRadius: 8,
            }}
          />
        )}

        {url ? (
          <a href={url} target="_blank" rel="noreferrer">
            Open / Download
          </a>
        ) : (
          <small>Preparing secure file link…</small>
        )}
      </div>
    );
  }

  function renderSavedMessage(msg: SavedMessage) {
    const isOwnMessage = msg.sender_role === role;

    if (msg.attachment) {
      return (
        <div
          className={`ott-message ${isOwnMessage ? 'own' : ''}`}
          key={`saved-${msg.id}`}
        >
          <small>{msg.sender_name || msg.sender_identity}</small>
          {renderFile(msg.attachment, `file-${msg.id}`)}
        </div>
      );
    }

    if (msg.message_text.startsWith(FILE_PREFIX)) {
      try {
        const info = JSON.parse(
          msg.message_text.slice(FILE_PREFIX.length)
        ) as FileInfo;

        return (
          <div
            className={`ott-message ${isOwnMessage ? 'own' : ''}`}
            key={`saved-${msg.id}`}
          >
            <small>{msg.sender_name || msg.sender_identity}</small>
            {renderFile(info, `file-${msg.id}`)}
          </div>
        );
      } catch {
        return null;
      }
    }

    return (
      <div
        className={`ott-message ${isOwnMessage ? 'own' : ''}`}
        key={`saved-${msg.id}`}
      >
        <small>{msg.sender_name || msg.sender_identity}</small>
        <div>{msg.message_text}</div>
      </div>
    );
  }

  function renderLiveMessage(
    msg: (typeof chatMessages)[number],
    index: number
  ) {
    const identity = msg.from?.identity || '';

    // Hide live messages already saved in Supabase
    const alreadySaved = history.some(
      (saved) =>
        saved.sender_identity === identity &&
        saved.message_text === msg.message
    );

    if (alreadySaved) return null;

    const isOwnMessage = identity.includes(role + '-');

    if (msg.message.startsWith(FILE_PREFIX)) {
      try {
        const info = JSON.parse(
          msg.message.slice(FILE_PREFIX.length)
        ) as FileInfo;

        return (
          <div
            className={`ott-message ${isOwnMessage ? 'own' : ''}`}
            key={`live-${msg.id || index}`}
          >
            <small>{msg.from?.name || identity || 'Participant'}</small>
            {renderFile(info, `live-file-${msg.id || index}`)}
          </div>
        );
      } catch {
        return null;
      }
    }

    return (
      <div
        key={`live-${msg.id || index}`}
        className={`ott-message ${isOwnMessage ? 'own' : ''}`}
      >
        <small>{msg.from?.name || identity || 'Participant'}</small>
        <div>{msg.message}</div>
      </div>
    );
  }

  return (
    <aside className="ott-chat">
      <div className="ott-chat-header">
        <b>Class Chat</b>
        <small>
          {role === 'admin' ? 'View only' : 'Teacher & Student'}
        </small>
      </div>

      <div className="ott-chat-messages">
        {history.map(renderSavedMessage)}
        {chatMessages.map(renderLiveMessage)}
        <div ref={bottomRef} />
      </div>

      {error && <div className="ott-chat-error">{error}</div>}

      {role !== 'admin' && (
        <>
          <form className="ott-chat-form" onSubmit={sendMessage}>
            <input
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Type a message..."
              disabled={uploading || isSending}
            />
            <button
              type="submit"
              disabled={!message.trim() || isSending || uploading}
            >
              Send
            </button>
          </form>

          <div className="ott-chat-attach">
            <input
              ref={fileInput}
              type="file"
              accept="image/jpeg,image/png,image/webp,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx"
              hidden
              onChange={(e) => uploadFile(e.target.files?.[0])}
            />

            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInput.current?.click()}
            >
              {uploading ? 'Uploading…' : '📎 Attach photo / file'}
            </button>

            <small>Maximum file size: 10 MB</small>
          </div>
        </>
      )}
    </aside>
  );
}
