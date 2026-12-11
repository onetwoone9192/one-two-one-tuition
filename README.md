# One Two One Tuition — Live Classroom starter

This version uses LiveKit for real multi-device audio/video, screen sharing and in-room chat controls (via LiveKit's VideoConference UI).

## 1. Requirements
- Node.js 20+
- A LiveKit Cloud project (or your own LiveKit server)

## 2. Install
```bash
npm install
```

## 3. Configure LiveKit
Copy `.env.example` to `.env.local` and fill in the three values from your LiveKit project:
```env
LIVEKIT_URL=wss://YOUR-PROJECT.livekit.cloud
LIVEKIT_API_KEY=...
LIVEKIT_API_SECRET=...
```
The API secret must stay on the server. Never put it in a `NEXT_PUBLIC_` variable or share it.

## 4. Run
```bash
npm run dev
```
Open http://localhost:3000 on two separate devices. Create a meeting on one device, then enter the same ID on the other device. Both devices must be online and able to reach your LiveKit server.

## Roles and limits
- Teacher and student tokens can publish/subscribe to audio/video and screen-share tracks.
- Admin token is subscribe-only (cannot publish). The classroom notice discloses that admin monitoring may occur. Admin access must be restricted to authorized staff and audited before production.
- This starter does not yet include persistent accounts, database-backed meeting history, secure document storage, AI summaries, recording archive, or production-grade admin authorization. Do not use real student personal data until authentication, authorization, retention and consent workflows are implemented.
- File sharing and durable class history are the next backend phase; the current LiveKit conference UI supports live room interaction but does not provide permanent file storage.
