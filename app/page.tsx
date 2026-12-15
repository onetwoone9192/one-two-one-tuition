'use client';

import { useState } from 'react';

export default function Home() {
  const [name, setName] = useState('');
  const [meeting, setMeeting] = useState('');
  const [role, setRole] = useState('student');
  const [teacherAccessCode, setTeacherAccessCode] = useState('');
  const [studentAccessCode, setStudentAccessCode] = useState('');

  function enter() {
    if (!name.trim() || !meeting.trim()) return;
    if (role === 'teacher') {
      sessionStorage.setItem('ott_teacher_code', teacherAccessCode);
    } else if (role === 'student') {
      sessionStorage.setItem('ott_student_code', studentAccessCode);
    }
    location.href = `/room?name=${encodeURIComponent(name)}&meeting=${encodeURIComponent(meeting.trim())}&role=${role}`;
  }

  function create() {
    const id = Math.random().toString(36).slice(2, 8).toUpperCase();
    setMeeting(id);
    setRole('teacher');
  }

  return (
    <main className="shell">
      <nav className="nav">
        <div className="brand">
          <span className="logo">1:1</span>
          <span>
            One Two One <b>Tuition</b>
          </span>
        </div>
        <span className="tag">LIVE LEARNING</span>
      </nav>
      <section className="hero">
        <div className="intro">
          <span className="eyebrow">PERSONAL ONLINE CLASSROOM</span>
          <h1>
            Learn face to face.
            <br />
            <em>One class at a time.</em>
          </h1>
          <p>
            A simple, private classroom for one teacher and one student. Join
            from separate devices using the same meeting ID.
          </p>
          <div className="checks">
            <span>✓ Live video &amp; audio</span>
            <span>✓ Screen sharing</span>
            <span>✓ In-class chat</span>
          </div>
        </div>
        <div className="join-card">
          <div className="card-top">
            <span className="live-dot" />
            CLASSROOM ACCESS
          </div>
          <h2>Join your class</h2>
          <label htmlFor="participant-name">Your name</label>
          <input
            id="participant-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Enter your name"
          />
          <label htmlFor="meeting-id">Meeting ID</label>
          <input
            id="meeting-id"
            value={meeting}
            onChange={(event) => setMeeting(event.target.value)}
            placeholder="Enter meeting ID"
          />
          <label htmlFor="classroom-role">Join as</label>
          <select
            id="classroom-role"
            value={role}
            onChange={(event) => setRole(event.target.value)}
          >
            <option value="student">Student</option>
            <option value="teacher">Teacher</option>
            <option value="admin">Admin monitor (disclosed)</option>
          </select>
          {role === 'teacher' && (
            <>
              <label htmlFor="teacher-code">Teacher access code</label>
              <input
                id="teacher-code"
                type="password"
                autoComplete="current-password"
                value={teacherAccessCode}
                onChange={(event) => setTeacherAccessCode(event.target.value)}
                placeholder="Enter teacher access code"
              />
            </>
          )}
          {role === 'student' && (
            <>
              <label htmlFor="student-code">Student access code</label>
              <input
                id="student-code"
                type="password"
                autoComplete="current-password"
                value={studentAccessCode}
                onChange={(event) => setStudentAccessCode(event.target.value)}
                placeholder="Enter student access code"
              />
            </>
          )}
          <button
            onClick={enter}
            disabled={
              !name.trim() ||
              !meeting.trim() ||
              (role === 'teacher' && !teacherAccessCode.trim()) ||
              (role === 'student' && !studentAccessCode.trim())
            }
          >
            Join classroom <span>→</span>
          </button>
          <div className="or">OR</div>
          <button className="secondary" onClick={create}>
            Create a new meeting ID
          </button>
          <small>
            Student and teacher access require private codes. Admin monitoring
            is disclosed and access-controlled.
          </small>
        </div>
      </section>
      <footer>
        © 2026 One Two One Tuition
        <span>Secure one-to-one learning</span>
      </footer>
    </main>
  );
}
