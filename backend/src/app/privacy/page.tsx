export const metadata = { title: 'Privacy · MeetTranslate' };

export default function Privacy() {
  return (
    <main>
      <h1 style={{ fontSize: 24, fontWeight: 500 }}>Privacy</h1>
      <ul>
        <li>We store your Google account id and email, and how many minutes you translated each day. Nothing else.</li>
        <li>Call audio goes from your browser straight to Google&apos;s Gemini API to be translated. It never passes through or is stored on this server.</li>
        <li>Captions and the conversation log stay in your browser (extension storage) until you clear them.</li>
        <li>Tell the people in your call that translation is on: their speech is sent to Gemini too.</li>
      </ul>
    </main>
  );
}
