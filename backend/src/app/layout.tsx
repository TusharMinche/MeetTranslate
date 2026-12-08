import type { ReactNode } from 'react';

export const metadata = { title: 'MeetTranslate', description: 'Live two-way translation for Google Meet' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 640, margin: '48px auto', padding: '0 24px', lineHeight: 1.6, color: '#1f2328' }}>
        {children}
      </body>
    </html>
  );
}
