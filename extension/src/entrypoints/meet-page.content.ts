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

/**
 * Jitter buffer. Chunks arrive over the network at uneven times. If the next
 * chunk is late, playback runs dry and the voice stutters, which sounds
 * robotic. We start each burst LEAD seconds in the future; every time we
 * still run dry mid-speech we grow LEAD a little. That trades a few tens of
 * ms of delay for smooth audio. After 10 s without a stutter it shrinks again,
 * so it settles on what this connection needs.
 */
const LEAD_MIN = 0.06;
const LEAD_MAX = 0.3;
const LEAD_STEP = 0.02;
/** A gap longer than this is the speaker pausing, not a late chunk. */
const PAUSE_S = 0.5;
let lead = 0.08;
let underruns = 0;
let underrunMs = 0;
let deliveries: number[] = [];
let lastReport = 0;
/** Last time `lead` changed; after 10 s without underruns it shrinks again. */
let lastLeadChange = 0;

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
  if (on) {
    underruns = underrunMs = 0;
    deliveries = [];
  }
}

/** Queue a translated chunk right after the previous one (gapless). */
function play(b64: string, sentAt: number, turnId: number | null) {
  const ac = graph();
  deliveries.push(Date.now() - sentAt);
  if (deliveries.length > 200) deliveries.shift();
  const samples = base64ToFloat32(b64);
  if (!samples.length) return;
  // The buffer is 24 kHz; Chrome resamples it to the context's rate (48 kHz).
  const buffer = ac.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
  buffer.copyToChannel(samples, 0);
  const src = ac.createBufferSource();
  src.buffer = buffer;
  src.connect(transGain);
  const now = ac.currentTime;
  const dryFor = nextPlayTime ? now - nextPlayTime : 0;
  if (dryFor > 0 && dryFor < PAUSE_S) {
    underruns++;
    underrunMs += dryFor * 1000;
    lead = Math.min(LEAD_MAX, lead + LEAD_STEP);
    lastLeadChange = Date.now();
  } else if (Date.now() - lastLeadChange > 10_000 && lead > LEAD_MIN) {
    lead = Math.max(LEAD_MIN, lead - LEAD_STEP / 2);
    lastLeadChange = Date.now();
  }
  // Continue right after the queued audio, or (after running dry / a pause)
  // start `lead` seconds from now so there's slack for the next chunk.
  const at = Math.max(nextPlayTime, now + lead);
  src.start(at);
  nextPlayTime = at + buffer.duration;
  if (turnId !== null) reportPlayed(turnId, samples, at, ac.currentTime);
  reportPlayback();
}

/**
 * For the conversation log: the wall-clock time the audible part of this chunk
 * goes into Meet's mic stream, tagged with the turn it belongs to. `at` is in
 * AudioContext time, so convert via the current offset between the two
 * clocks. Silent chunks (turnId null) aren't reported.
 */
const AUDIBLE = 0.01;
function reportPlayed(turnId: number, samples: Float32Array, at: number, ctxNow: number) {
  let first = -1;
  let last = -1;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]!) > AUDIBLE) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return;
  const chunkWall = Date.now() + (at - ctxNow) * 1000;
  const msPerSample = 1000 / OUTPUT_SAMPLE_RATE;
  toBridge({
    type: 'played',
    turnId,
    start: Math.round(chunkWall + first * msPerSample),
    end: Math.round(chunkWall + (last + 1) * msPerSample),
  });
}

function reportPlayback() {
  if (Date.now() - lastReport < 1000) return;
  lastReport = Date.now();
  const sorted = [...deliveries].sort((a, b) => a - b);
  toBridge({
    type: 'playback',
    underruns,
    underrunMs: Math.round(underrunMs),
    leadMs: Math.round(lead * 1000),
    deliveryMs: sorted[sorted.length >> 1] ?? 0,
  });
}

function onBridgeMessage(e: MessageEvent) {
  if (e.source !== window || !e.data?.[PAGE_TAG] || e.data.to !== 'page') return;
  const msg = e.data.msg as ToPage;
  if (msg.type === 'translating') setTranslating(msg.on);
  else if (msg.type === 'audio') play(msg.data, msg.sentAt, msg.turnId);
}

function toBridge(msg: FromPage) {
  window.postMessage({ [PAGE_TAG]: true, to: 'bridge', msg }, '*');
}
