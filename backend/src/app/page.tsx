export default function Home() {
  return (
    <main>
      <h1 style={{ fontSize: 24, fontWeight: 500 }}>MeetTranslate backend</h1>
      <p>
        This service signs MeetTranslate users in and hands the Chrome extension short-lived Gemini tokens, so the API key
        never ships inside the extension. It has no pages of its own beyond this one and the <a href="/privacy">privacy note</a>.
      </p>
    </main>
  );
}
