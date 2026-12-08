/**
 * Chrome stores mic permission per origin. Granting it here, on a visible
 * chrome-extension://<id> page, also covers the offscreen document, which has
 * the same origin but can't show a prompt itself.
 */
const result = document.getElementById('result')!;
document.getElementById('allow')!.addEventListener('click', async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    result.textContent = 'Done. Close this tab and press Start in the side panel again.';
  } catch (e) {
    result.textContent = `Not granted (${(e as Error).name}). Check chrome://settings/content/microphone.`;
  }
});
