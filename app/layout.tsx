import './globals.css';
import type { Metadata } from 'next';
export const metadata: Metadata = { title: 'One Two One Tuition', description: 'One-to-one live online classroom' };
export default function RootLayout({children}:{children:React.ReactNode}) { return <html lang="en"><body>{children}</body></html>; }
