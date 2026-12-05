import { OUTPUT_SAMPLE_RATE } from '@/lib/config';
import { base64ToFloat32 } from '@/lib/pcm';
import { PAGE_TAG, type FromPage, type ToPage } from '@/lib/protocol';

/**
 * Runs in Meet's own JavaScript world (MAIN) before any Meet script
 * (document_start), so Meet only ever sees our patched getUserMedia.
 *
 * Every mic stream Meet asks for is replaced by a stream from a Web Audio
 * graph we control:
 *
 *   real mic ──► micGain (1 = passthrough, 0 = translating) ──┐
 *                                                             ├─► bus ─► MediaStreamDestination ─► Meet
 *   translated PCM ──► transGain ─────────────────────────────┘
 *
 * With translation off it behaves like the normal mic, so having the
 * extension installed changes nothing until you press Start.
 *
 * MAIN-world scripts can't use extension APIs; the isolated "bridge" content
 * script relays messages for us over window.postMessage.
 */
export default defineContentScript({
  matches: ['https://meet.google.com/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    patchGetUserMedia();
    window.addEventListener('message', onBridgeMessage);
  },
});

let ctx: AudioContext | null = null;
let bus: GainNode;
let micGain: GainNode;
let transGain: GainNode;
let nextPlayTime = 0;
let hooks = 0;

function graph(): AudioContext {
  if (ctx) return ctx;
  ctx = new AudioContext();
  bus = ctx.createGain();
  micGain = ctx.createGain();
  transGain = ctx.createGain();
  micGain.connect(bus);
  transGain.connect(bus);
  // Autoplay policy: a context created before the user has clicked on the page
  // starts "suspended" and outputs silence. Meet asks for the mic on page load,
  // so resume on the first click/key (e.g. "Join now").
  const resume = () => {
    if (ctx?.state === 'suspended') void ctx.resume();
  };
  for (const ev of ['pointerdown', 'keydown']) window.addEventListener(ev, resume, true);
  resume();
  return ctx;
}

function patchGetUserMedia() {
  const original = MediaDevices.prototype.getUserMedia;
  MediaDevices.prototype.getUserMedia = async function (constraints?: MediaStreamConstraints) {
    const stream = await original.call(this, constraints);
    const realTrack = constraints?.audio ? stream.getAudioTracks()[0] : undefined;
    if (!realTrack) return stream;
    try {
      const ac = graph();
      const source = ac.createMediaStreamSource(new MediaStream([realTrack]));
      source.connect(micGain);
      // A fresh destination per call: Meet stops tracks when it switches
      // devices, and a stopped track can't be restarted.
      const dest = ac.createMediaStreamDestination();
      bus.connect(dest);
      const track = dest.stream.getAudioTracks()[0]!;
      // When Meet stops "its" mic, release the real mic too (turns off the
      // browser's mic indicator) and unhook it from the graph.
      const stopOurs = track.stop.bind(track);
      track.stop = () => {
        stopOurs();
        realTrack.stop();
        source.disconnect();
        bus.disconnect(dest);
      };
      hooks++;
      toBridge({ type: 'mic-hooked', count: hooks });
      console.info('[MeetTranslate] replaced Meet mic stream #%d (%s)', hooks, realTrack.label);
      return new MediaStream([track, ...stream.getVideoTracks()]);
    } catch (e) {
      // Never break the call: fall back to the untouched stream.
      console.warn('[MeetTranslate] could not replace mic, using it as is', e);
      return stream;
    }
  };
}

function setTranslating(on: boolean) {
  const ac = graph();
  // Short ramps avoid a click when switching.
  micGain.gain.setTargetAtTime(on ? 0 : 1, ac.currentTime, 0.02);
  transGain.gain.setTargetAtTime(on ? 1 : 0, ac.currentTime, 0.02);
  if (!on) nextPlayTime = 0;
}

/** Queue a translated chunk right after the previous one (gapless). */
function play(b64: string) {
  const ac = graph();
  const samples = base64ToFloat32(b64);
  if (!samples.length) return;
  // The buffer is 24 kHz; Chrome resamples it to the context's rate (48 kHz).
  const buffer = ac.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
  buffer.copyToChannel(samples, 0);
  const src = ac.createBufferSource();
  src.buffer = buffer;
  src.connect(transGain);
  // After a pause, start 80 ms ahead so network jitter doesn't cause gaps.
  const at = Math.max(nextPlayTime, ac.currentTime + 0.08);
  src.start(at);
  nextPlayTime = at + buffer.duration;
}

function onBridgeMessage(e: MessageEvent) {
  if (e.source !== window || !e.data?.[PAGE_TAG] || e.data.to !== 'page') return;
  const msg = e.data.msg as ToPage;
  if (msg.type === 'translating') setTranslating(msg.on);
  else if (msg.type === 'audio') play(msg.data);
}

function toBridge(msg: FromPage) {
  window.postMessage({ [PAGE_TAG]: true, to: 'bridge', msg }, '*');
}
