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
    '"Into Meet" is when the translation went into Meet as your microphone.',
    'The other person hears it about 0.1-0.3 s after that (Meet\'s network).',
    'A "turn" is one stretch of speech followed by a pause of at least 1.2 s.',
    '',
  ];
  const starts: number[] = [];
  const tails: number[] = [];
  let n = 0;
  for (const e of entries) {
    if (e.kind === 'event') {
      out.push(`  ⚠ ${clock(e.at)}  ${e.text}`, '');
      continue;
    }
    if (e.kind === 'session') {
      n = 0;
      out.push(`══ Session started ${clock(e.at, false)} · they hear: ${e.target} · voice: ${e.engine && e.engine !== 'gemini' ? `${e.engine} ` : ''}${e.voice} ══`, '');
      continue;
    }
    n++;
    out.push(`#${n}`);
    out.push(`  You spoke    ${clock(e.speechStart)} → ${clock(e.speechEnd)}   (${sec(e.speechEnd - e.speechStart)})`);
    out.push(`  You said     ${e.heard || '(no transcript)'}`);
    if (e.playStart === null || e.playEnd === null) {
      out.push('  Translation  none. You probably spoke the target language already, so the model stayed silent.', '');
      continue;
    }
    const start = e.playStart - e.speechStart;
    const tail = e.playEnd - e.speechEnd;
    starts.push(start);
    tails.push(tail);
    out.push(`  Into Meet    ${clock(e.playStart)} → ${clock(e.playEnd)}   (${sec(e.playEnd - e.playStart)})`);
    out.push(`  They heard   ${e.said || '(no transcript)'}`);
    out.push(`  Delay        started ${sec(start)} after you started · finished ${sec(tail)} after you stopped`);
    if (e.firstArrival !== null) {
      out.push(`               (the AI sent it at ${clock(e.firstArrival)}, ${sec(e.playStart - e.firstArrival)} before it went into Meet)`);
    }
    out.push('');
  }
  if (starts.length) {
    out.push(`Summary of ${starts.length} translated turn${starts.length === 1 ? '' : 's'}`);
    out.push(`  Delay until translation starts:  median ${sec(median(starts))} · fastest ${sec(Math.min(...starts))} · slowest ${sec(Math.max(...starts))}`);
    out.push(`  Delay after you stop talking:    median ${sec(median(tails))} · fastest ${sec(Math.min(...tails))} · slowest ${sec(Math.max(...tails))}`);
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
