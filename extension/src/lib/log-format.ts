import type { LogEntry } from './protocol';

/**
 * Turns the stored conversation log into a readable text file. Kept free of
 * extension APIs so tests can run it in Node as well.
 */
export function formatLog(entries: LogEntry[], now = Date.now()): string {
  const turns = entries.filter((e) => e.kind === 'turn');
  const out: string[] = [
    'MeetTranslate conversation log',
    `Saved ${clock(now, false)} on ${new Date(now).toDateString()} · ${turns.length} turn${turns.length === 1 ? '' : 's'}`,
    '',
    'Times come from your computer clock.',
    '→ turns are you speaking: "Into Meet" is when the translation went into Meet as your',
    '  microphone; the other person hears it about 0.1-0.3 s after that (Meet\'s network).',
    '← turns are the others speaking: "You heard" is when their translation played for you.',
    'A "turn" is one stretch of speech followed by a pause of at least 1.2 s.',
    '',
  ];
  const stats = { out: { starts: [] as number[], tails: [] as number[] }, in: { starts: [] as number[], tails: [] as number[] } };
  let n = 0;
  for (const e of entries) {
    if (e.kind === 'event') {
      out.push(`  ⚠ ${clock(e.at)}  ${e.text}`, '');
      continue;
    }
    if (e.kind === 'session') {
      n = 0;
      const parts = [];
      if (e.outgoing !== false) parts.push(`they hear: ${e.target} · voice: ${e.engine && e.engine !== 'gemini' ? `${e.engine} ` : ''}${e.voice}`);
      if (e.incoming) parts.push(`you hear: ${e.incoming.target} · voice: ${e.incoming.voice}`);
      out.push(`══ Session started ${clock(e.at, false)} · ${parts.join(' · ')} ══`, '');
      continue;
    }
    n++;
    const incoming = e.dir === 'in';
    const L = incoming
      ? { arrow: '←', spoke: 'They spoke', said: 'They said', into: 'You heard', heard: 'In your lang', who: 'they' }
      : { arrow: '→', spoke: 'You spoke', said: 'You said', into: 'Into Meet', heard: 'They heard', who: 'you' };
    out.push(`#${n} ${L.arrow}`);
    out.push(`  ${L.spoke.padEnd(12)} ${clock(e.speechStart)} → ${clock(e.speechEnd)}   (${sec(e.speechEnd - e.speechStart)})`);
    out.push(`  ${L.said.padEnd(12)} ${e.heard || '(no transcript)'}`);
    if (e.playStart === null || e.playEnd === null) {
      out.push(`  Translation  none. ${incoming ? 'They' : 'You'} probably spoke the target language already, so the model stayed silent.`, '');
      continue;
    }
    const start = e.playStart - e.speechStart;
    const tail = e.playEnd - e.speechEnd;
    const st = incoming ? stats.in : stats.out;
    st.starts.push(start);
    st.tails.push(tail);
    out.push(`  ${L.into.padEnd(12)} ${clock(e.playStart)} → ${clock(e.playEnd)}   (${sec(e.playEnd - e.playStart)})`);
    out.push(`  ${L.heard.padEnd(12)} ${e.said || '(no transcript)'}`);
    out.push(`  Delay        started ${sec(start)} after ${L.who} started · finished ${sec(tail)} after ${L.who} stopped`);
    if (e.firstArrival !== null) {
      out.push(`               (the AI sent it at ${clock(e.firstArrival)}, ${sec(e.playStart - e.firstArrival)} before it played)`);
    }
    out.push('');
  }
  for (const [label, st] of [
    ['you speaking (→)', stats.out],
    ['the others speaking (←)', stats.in],
  ] as const) {
    if (!st.starts.length) continue;
    out.push(`Summary of ${st.starts.length} translated turn${st.starts.length === 1 ? '' : 's'}, ${label}`);
    out.push(`  Delay until translation starts:  median ${sec(median(st.starts))} · fastest ${sec(Math.min(...st.starts))} · slowest ${sec(Math.max(...st.starts))}`);
    out.push(`  Delay after speech stops:        median ${sec(median(st.tails))} · fastest ${sec(Math.min(...st.tails))} · slowest ${sec(Math.max(...st.tails))}`);
    out.push('');
  }
  return out.join('\n') + '\n';
}

function clock(ms: number, tenths = true): string {
  const d = new Date(ms);
  const hms = [d.getHours(), d.getMinutes(), d.getSeconds()].map((v) => String(v).padStart(2, '0')).join(':');
  return tenths ? `${hms}.${Math.floor(d.getMilliseconds() / 100)}` : hms;
}

function sec(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1]!;
}
