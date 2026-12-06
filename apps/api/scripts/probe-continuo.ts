/**
 * Hito 14 · T1b: un video corto real 100 % continuo (0 s de congelado entre clips), armado fuera de la app para
 * verlo antes de construir el congelado por proyecto, video y clip.
 *
 *   pnpm api:continuo <carpeta>              plan, prompts y costo estimado (no gasta nada)
 *   pnpm api:continuo <carpeta> --simular    clips falsos hechos con ffmpeg y el montaje completo (sin costo)
 *   pnpm api:continuo <carpeta> --generar    pide a MiniMax los clips que falten (cobra por segundo) y monta
 *   pnpm api:continuo <carpeta> --montar     solo el montaje, con los clips ya generados (sin costo)
 *
 * <carpeta> (relativa a la raíz del repo o absoluta): la copia de un video de producción con `estado.json`
 * (la fila de la BD con palabras, planos, plan, clips y fotogramas) y `run/` (su carpeta de S3), p. ej.
 * storage/probes/t1b/<id>. Escribe en <carpeta>/continuo/ (o continuo-simulado/).
 *
 * Cada clip dura su tramo del plan en segundos enteros (4–15 s, D2/D3). Su prompt es el guardado, con la animación
 * llevada a esa duración, un bloque CONTINUOUS SHOT (movimiento desde el primer cuadro, sin tiempos muertos, llegar
 * al fotograma final recién en los últimos 0,3 s, sin el «final second calm… held as a freeze-frame») y TEXT TIMING
 * (el segundo en que la voz dice cada texto nuevo del fotograma final). En el montaje se busca el cuadro en que el
 * clip llega a su fotograma final (desde ahí ya no cambia) y, si arranca tarde, el cuadro en que empieza a moverse;
 * se corta en los dos y se ajusta la velocidad (video y sonido)
 * para que ese cuadro caiga justo donde empieza el clip siguiente: sin congelado entre clips. El último clip queda
 * quieto 2 s al final, como en la app (ADR-157). Mezcla: voz 1,0, sonido nativo normalizado 0,3, música 0,1.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const FPS = 24;
const SAMPLES_PER_FRAME = 2000; // 48 kHz
const END_HOLD_FRAMES = 48; // ADR-157
const AW = 320;
const AH = 180;
/** Diferencia media (0–255, a 320×180 en grises) con el último cuadro por debajo de la cual el clip ya llegó. */
const ARRIVAL_TH = 1.5;
/** Movimiento por cuadro por debajo del cual el clip está quieto (tiempo muerto si dura 12 f o más). */
const IDLE_TH = 0.3;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const FIT = 'scale=2560:1440:force_original_aspect_ratio=increase,crop=2560:1440';
const ENC = ['-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level:v', '5.1', '-r', '24', '-video_track_timescale', '12288'];

// ─────────────────────────────────────────────────────────── entorno

function readDotenv(): Record<string, string> {
  const f = join(REPO, '.env');
  const out: Record<string, string> = {};
  if (!existsSync(f)) return out;
  for (const l of readFileSync(f, 'utf8').split('\n')) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}
const ENV: Record<string, string | undefined> = { ...readDotenv(), ...process.env };
const PRICE = Number(ENV.PRICE_MINIMAX_PER_SECOND_2K) || 0.13;
const TARGET_LUFS = Number(ENV.MODEL_SOUND_LUFS ?? -18.4);
const MAX_GAIN_DB = Number(ENV.MODEL_SOUND_MAX_GAIN_DB ?? 12);
const FFMPEG = ENV.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = ENV.FFPROBE_PATH || 'ffprobe';

function exec(bin: string, args: string[]): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((res, rej) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => {
      err += d.toString();
      if (err.length > 400_000) err = err.slice(-200_000);
    });
    p.on('error', rej);
    p.on('close', (c) => (c === 0 ? res({ stdout: Buffer.concat(out), stderr: err }) : rej(new Error(`${bin} salió con código ${c}: ${err.slice(-1500)}`))));
  });
}
const ffmpeg = (args: string[]) => exec(FFMPEG, ['-hide_banner', '-v', 'error', '-y', ...args]);
const ffmpegLog = (args: string[]) => exec(FFMPEG, ['-hide_banner', '-nostats', '-y', ...args]);
async function packets(file: string): Promise<number> {
  const { stdout } = await exec(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]);
  return Number(stdout.toString().trim());
}

// ─────────────────────────────────────────────────────────── datos del video

type Word = { word: string; start: number; end: number };
type Planned = { shot: number; startFrame: number; slotEndFrame: number };
type Estado = {
  generation: { id: string; words: Word[]; plan: Planned[]; voicePath: string; finalPath: string | null; musicTrack: string | null; soundMode: string | null; soundGainDb: number | null; inserts: unknown[] | null };
  clips: { index: number; version: number; soundMode: string | null }[];
  keyframes: { index: number; texts: string[]; version: number }[];
};

type ClipPlan = {
  index: number;
  nn: string;
  startFrame: number;
  /** Frames del tramo animado en el video (desde su inicio hasta el inicio del siguiente o hasta el cierre). */
  frames: number;
  /** Frames quietos al final (solo el último clip, ADR-157). */
  hold: number;
  seconds: number;
  /** Frames del tramo que no cubre un clip de 15 s (D5): quedan congelados. */
  leftover: number;
  start: string;
  end: string;
  promptFile: string;
  prompt: string;
  timing: { text: string; voiceSec: number; clipSec: number }[];
  soundMode: string;
};

const nn = (i: number) => String(i).padStart(2, '0');
const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const LINK = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'y', 'o', 'a', 'en', 'un', 'una', 'que', 'por', 'con', 'tu', 'su', 'al', 'es', 'se', 'lo']);
const screenText = (t: string) => t.replace(/\s*\/\s*/g, ' ').trim();

/** Segundo en que la voz empieza a decir un texto en pantalla (sus 2 primeras palabras, o una de 4 letras o más). */
function sayTime(text: string, words: Word[], fromSec: number, toSec: number): number | undefined {
  const toks = norm(screenText(text)).split(' ').filter(Boolean);
  const key = toks.slice(0, 2);
  if (!key.length || (key.length === 1 && (key[0].length < 4 || LINK.has(key[0])))) return undefined;
  const ws = words.map((w) => norm(w.word));
  for (let i = 0; i < words.length; i++) {
    if (words[i].start < fromSec || words[i].start > toSec) continue;
    if (key.every((k, j) => ws[i + j] === k)) return words[i].start;
  }
  return undefined;
}

function latest(dir: string, re: RegExp): string | undefined {
  if (!existsSync(dir)) return undefined;
  const v = (f: string) => Number(f.match(/_v(\d+)/)?.[1] ?? 1);
  return readdirSync(dir)
    .filter((f) => re.test(f))
    .sort((a, b) => v(b) - v(a))[0];
}

/** La animación del prompt (tramos de 0 a 5 s) llevada a `seconds` (como en `api:probe minimax --seconds`). */
function scaleTimeline(prompt: string, seconds: number): string {
  const k = seconds / 5;
  const f = (x: string) => (Math.round(Number(x) * k * 10) / 10).toFixed(1);
  return prompt
    .replace(/\((\d+(?:\.\d+)?) seconds\)/, `(${seconds} seconds)`)
    .replace(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)s:/gm, (_m, a: string, b: string) => `${f(a)}-${f(b)}s:`);
}

const CALM = /\s*The final second is calm, nearly static[^\n]*?\(it will be held as a freeze-frame\)\./;

function continuousPrompt(base: string, c: Pick<ClipPlan, 'seconds' | 'timing'>, last: boolean): string {
  const n = c.seconds;
  let p = scaleTimeline(base, n);
  if (!last) p = p.replace(CALM, ' It does NOT freeze: the next shot starts from this exact frame with no pause.');
  const lines: string[] = [];
  lines.push(
    last
      ? `CONTINUOUS SHOT: motion starts on the very first frame and never pauses until the composition lands on the provided end frame in the final second.`
      : `CONTINUOUS SHOT (no pause before or after it): motion starts on the very first frame and never stops, with no idle or frozen moments anywhere in the ${n} seconds. Where the timeline says "settle" or "hold", keep a gentle continuous motion instead (soft bob, drift, slow push-in). The composition reaches the provided end frame only in the final 0.3 seconds, not earlier.`,
  );
  if (c.timing.length) {
    const r = (x: number) => (Math.round(x * 10) / 10).toFixed(1);
    const items = c.timing.map((t) => {
      const ready = Math.min(Math.max(1.0, t.clipSec + 0.3), n - 0.3);
      const from = Math.max(0, Math.min(t.clipSec - 0.3, ready - 0.4));
      return t.clipSec < 0.7 ? `"${screenText(t.text)}" fully readable by ${r(ready)}s` : `"${screenText(t.text)}" starts appearing at ${r(from)}s and is fully readable by ${r(ready)}s`;
    });
    lines.push(`TEXT TIMING (synced to the narration, in seconds from the start of this clip; where it conflicts with the timeline above, TEXT TIMING wins): ${items.join('; ')}.`);
  }
  const block = `\n\n${lines.join('\n')}`;
  const anchor = /(Everything lands EXACTLY on the provided end frame composition\.)/;
  if (anchor.test(p)) return p.replace(anchor, `$1${block}`);
  if (/\n\nEND STATE:/.test(p)) return p.replace(/\n\nEND STATE:/, `${block}\n\nEND STATE:`);
  return p + block;
}

function buildPlan(base: string): { estado: Estado; clips: ClipPlan[]; totalFrames: number } {
  const estado = JSON.parse(readFileSync(join(base, 'estado.json'), 'utf8')) as Estado;
  const g = estado.generation;
  if (g.inserts && g.inserts.length) throw new Error('El video tiene insertos: esta prueba solo arma videos sin insertos.');
  const run = join(base, 'run');
  const kf = (i: number) => {
    const k = estado.keyframes.find((x) => x.index === i);
    const f = join(run, 'keyframes', `K${nn(i)}_v${k?.version ?? 1}.png`);
    if (!existsSync(f)) throw new Error(`Falta ${relative(REPO, f)}`);
    return f;
  };
  const plan = [...g.plan].sort((a, b) => a.startFrame - b.startFrame);
  const totalFrames = plan[plan.length - 1].slotEndFrame;
  const clips = plan.map((p, i): ClipPlan => {
    const index = i + 1;
    const last = i === plan.length - 1;
    const hold = last ? Math.min(END_HOLD_FRAMES, Math.max(0, p.slotEndFrame - p.startFrame - 96)) : 0;
    const frames = p.slotEndFrame - p.startFrame - hold;
    const seconds = Math.min(15, Math.max(4, Math.round(frames / FPS)));
    const promptFile = latest(join(run, 'prompts'), new RegExp(`^clip${nn(index)}_video(_v\\d+)?\\.md$`));
    if (!promptFile) throw new Error(`Falta el prompt de clip${nn(index)} en run/prompts`);
    const startSec = p.startFrame / FPS;
    const prevTexts = new Set((estado.keyframes.find((x) => x.index === index - 1)?.texts ?? []).map((t) => norm(screenText(t))));
    const texts = (estado.keyframes.find((x) => x.index === index)?.texts ?? []).filter((t) => !prevTexts.has(norm(screenText(t))));
    // La voz que corresponde a este clip, en segundos del clip pedido (el tramo se lleva a la duración del clip).
    const scale = (seconds * FPS) / frames;
    const timing = texts
      .map((text) => ({ text, voiceSec: sayTime(text, g.words, startSec - 1, (p.slotEndFrame + 12) / FPS) }))
      .filter((t): t is { text: string; voiceSec: number } => t.voiceSec !== undefined)
      .map((t) => ({ ...t, clipSec: Math.max(0, t.voiceSec - startSec) * scale }))
      .sort((a, b) => a.voiceSec - b.voiceSec);
    const c: ClipPlan = {
      index,
      nn: nn(index),
      startFrame: p.startFrame,
      frames,
      hold,
      seconds,
      leftover: Math.max(0, frames - 15 * FPS),
      start: kf(index - 1),
      end: kf(index),
      promptFile,
      prompt: '',
      timing,
      soundMode: estado.clips.find((x) => x.index === index)?.soundMode ?? g.soundMode ?? 'model',
    };
    c.prompt = continuousPrompt(readFileSync(join(run, 'prompts', promptFile), 'utf8'), c, last);
    return c;
  });
  return { estado, clips, totalFrames };
}

// ─────────────────────────────────────────────────────────── clips

/** Clip falso (modo --simular): K(i-1) se desliza a Ki en el 70 % del clip y queda quieto el resto, con un tono. */
async function fakeClip(c: ClipPlan, out: string) {
  const frames = c.seconds * FPS + 3;
  const dur = (frames / FPS + 0.5).toFixed(3);
  const morph = Math.max(1, 0.7 * c.seconds).toFixed(2);
  await ffmpeg([
    '-loop', '1', '-t', dur, '-i', c.start,
    '-loop', '1', '-t', dur, '-i', c.end,
    '-f', 'lavfi', '-t', dur, '-i', `sine=frequency=${220 + 55 * c.index}:sample_rate=32000`,
    '-filter_complex', `[0:v]${FIT},fps=24,format=yuv420p,settb=1/24[a];[1:v]${FIT},fps=24,format=yuv420p,settb=1/24[b];[a][b]xfade=transition=slideleft:duration=${morph}:offset=0.2,trim=end_frame=${frames},setpts=N/24/TB[v];[2:a]atrim=0:${(frames / FPS).toFixed(3)},volume=0.2[s]`,
    '-map', '[v]', '-map', '[s]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out,
  ]);
}

type Gen = { seconds: number; ms: number; taskId?: string; usage?: Record<string, unknown>; billedSec?: number; costUsd: number; simulated?: boolean };
type VideoCtor = new (key: string, model: string, base: string, seconds: number, concurrency: number) => {
  generate: (r: { key: string; prompt: string; start: { ref: string; path: string }; end: { ref: string; path: string }; outPath: string }[]) => Promise<{ path?: string; error?: string; jobId?: string; usage?: Record<string, unknown> }[]>;
};

async function generateAll(clips: ClipPlan[], dir: string, simulate: boolean): Promise<Record<string, Gen>> {
  const todo = clips.filter((c) => !existsSync(join(dir, 'clips', `clip${c.nn}_ia.mp4`)));
  const done: Record<string, Gen> = {};
  for (const c of clips) {
    const f = join(dir, 'clips', `clip${c.nn}.json`);
    if (existsSync(f)) done[c.nn] = JSON.parse(readFileSync(f, 'utf8')) as Gen;
  }
  if (!todo.length) {
    console.log('  Todos los clips ya están generados: no se pide nada.');
    return done;
  }
  const secs = todo.reduce((a, c) => a + c.seconds, 0);
  if (simulate) console.log(`\n▶ Clips simulados con ffmpeg (sin costo): ${todo.map((c) => `clip${c.nn} ${c.seconds} s`).join(', ')}`);
  else console.log(`\n▶ MiniMax · ${todo.length} clips a la vez (${secs} s ≈ US$ ${(secs * PRICE).toFixed(2)}): ${todo.map((c) => `clip${c.nn} ${c.seconds} s`).join(', ')}\n  Suelen tardar 5–12 min; no cierres la Terminal.`);
  const t0 = Date.now();
  const timer = simulate ? undefined : setInterval(() => console.log(`  … ${Math.round((Date.now() - t0) / 60000)} min`), 60_000);
  let env: Record<string, unknown> = {};
  let Video: VideoCtor | undefined;
  if (!simulate) {
    env = ((await import('../src/config/env.js')) as unknown as { env: Record<string, unknown> }).env;
    Video = ((await import('../src/providers/api/minimax.js')) as unknown as { MiniMaxVideo: VideoCtor }).MiniMaxVideo;
    if (!env.MINIMAX_API_KEY) throw new Error('Falta MINIMAX_API_KEY en el .env de la raíz.');
  }
  const errors: string[] = [];
  await Promise.all(
    todo.map(async (c) => {
      const out = join(dir, 'clips', `clip${c.nn}_ia.mp4`);
      const t1 = Date.now();
      if (simulate) {
        await fakeClip(c, out);
        done[c.nn] = { seconds: c.seconds, ms: Date.now() - t1, costUsd: 0, simulated: true };
      } else {
        const video = new Video!(String(env.MINIMAX_API_KEY), String(env.MINIMAX_VIDEO_MODEL), String(env.MINIMAX_BASE_URL), c.seconds, 1);
        const [r] = await video.generate([{ key: c.nn, prompt: c.prompt, start: { ref: c.start, path: c.start }, end: { ref: c.end, path: c.end }, outPath: out }]);
        if (r.error || !r.path) {
          errors.push(`clip${c.nn}: ${r.error ?? 'sin archivo'}`);
          return;
        }
        const u = r.usage as { output_seconds?: number; total_seconds?: number } | undefined;
        const billedSec = u?.output_seconds ?? u?.total_seconds;
        done[c.nn] = { seconds: c.seconds, ms: Date.now() - t1, taskId: r.jobId, usage: r.usage, billedSec, costUsd: (billedSec ?? c.seconds) * PRICE };
        console.log(`  clip${c.nn} listo (${((Date.now() - t1) / 60000).toFixed(1)} min)`);
      }
      await writeFile(join(dir, 'clips', `clip${c.nn}.json`), JSON.stringify(done[c.nn], null, 2));
    }),
  );
  if (timer) clearInterval(timer);
  if (errors.length) throw new Error(`No llegaron todos los clips (los que sí llegaron quedan guardados; vuelve a correr --generar para pedir solo los que faltan):\n  ${errors.join('\n  ')}`);
  return done;
}

// ─────────────────────────────────────────────────────────── análisis y montaje

/** departure: último cuadro antes de que el clip empiece a moverse (si arranca tarde); arrival: primer cuadro ya igual al final. */
type Analysis = { frames: number; departure: number; arrival: number; idle: [number, number][]; first: Buffer; arrivalFrame: Buffer };

function diff(a: Buffer, b: Buffer): number {
  let s = 0;
  for (let k = 0; k < a.length; k++) s += Math.abs(a[k] - b[k]);
  return s / a.length;
}

async function analyze(raw: string): Promise<Analysis> {
  const { stdout } = await ffmpeg(['-i', raw, '-vf', `scale=${AW}:${AH},format=gray`, '-f', 'rawvideo', '-']);
  const size = AW * AH;
  const n = Math.floor(stdout.length / size);
  const fr = (i: number) => stdout.subarray(i * size, (i + 1) * size);
  const last = fr(n - 1);
  const toLast = Array.from({ length: n }, (_, i) => diff(fr(i), last));
  let arrival = n - 1;
  while (arrival > 0 && toLast[arrival - 1] < ARRIVAL_TH) arrival--;
  const first = fr(0);
  let departure = 0;
  while (departure + 1 < arrival && diff(fr(departure + 1), first) < ARRIVAL_TH) departure++;
  const motion = Array.from({ length: n }, (_, i) => (i ? diff(fr(i), fr(i - 1)) : 0));
  const idle: [number, number][] = [];
  let s = -1;
  for (let i = departure + 1; i <= arrival; i++) {
    const still = motion[i] < IDLE_TH;
    if (still && s < 0) s = i;
    if ((!still || i === arrival) && s >= 0) {
      const e = still ? i : i - 1;
      if (e - s + 1 >= 12) idle.push([s, e]);
      s = -1;
    }
  }
  return { frames: n, departure, arrival, idle, first: Buffer.from(first), arrivalFrame: Buffer.from(fr(arrival)) };
}

/**
 * Los cuadros d..d+m-1 del clip (desde que arranca hasta que llega) llevados a `frames` cuadros (cambio de
 * velocidad), más `hold` quietos al final.
 */
async function retimeVideo(raw: string, d: number, m: number, frames: number, hold: number, out: string) {
  const k = frames / m;
  await ffmpeg([
    '-i', raw,
    '-filter_complex', `[0:v]${FIT},fps=24,settb=1/24,setpts=N,trim=start_frame=${d}:end_frame=${d + m},setpts=N*${k.toFixed(6)},fps=24,tpad=stop_mode=clone:stop=${hold + 4},trim=end_frame=${frames + hold},setpts=N/24/TB,format=yuv420p[v]`,
    '-map', '[v]', '-an', ...ENC, out,
  ]);
}

async function loudness(raw: string, sec: number): Promise<number | null> {
  try {
    const { stderr } = await ffmpegLog(['-t', sec.toFixed(3), '-i', raw, '-vn', '-af', 'ebur128', '-f', 'null', '-']);
    const all = [...stderr.matchAll(/^\s*I:\s+(-?[\d.]+|-inf)\s+LUFS/gm)];
    const v = all.length ? Number(all[all.length - 1][1]) : NaN;
    return Number.isFinite(v) && v > -70 ? v : null;
  } catch {
    return null;
  }
}

function atempoChain(t: number): string[] {
  const out: string[] = [];
  let r = t;
  while (r > 2) {
    out.push('atempo=2');
    r /= 2;
  }
  while (r < 0.5) {
    out.push('atempo=0.5');
    r /= 0.5;
  }
  out.push(`atempo=${r.toFixed(6)}`);
  return out;
}

/** Sonido nativo del clip (ADR-059) a la misma velocidad que el video, normalizado, como WAV del largo del segmento. */
async function retimeSound(raw: string, d: number, m: number, frames: number, hold: number, mode: string, extraDb: number, out: string) {
  const from = d / FPS;
  const src = m / FPS;
  const dst = (frames + hold) / FPS;
  const lufs = mode === 'model' ? await loudness(raw, from + src) : null;
  if (lufs === null) {
    await ffmpeg(['-f', 'lavfi', '-t', dst.toFixed(6), '-i', 'anullsrc=r=48000:cl=stereo', '-c:a', 'pcm_s16le', out]);
    return { lufs, gainDb: null as number | null };
  }
  const gainDb = Math.round((Math.max(-MAX_GAIN_DB, Math.min(MAX_GAIN_DB, TARGET_LUFS - lufs)) + extraDb) * 10) / 10;
  const played = frames / FPS;
  await ffmpeg([
    '-i', raw, '-vn',
    '-af', [`atrim=${from.toFixed(6)}:${(from + src).toFixed(6)}`, 'asetpts=N/SR/TB', 'aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo', ...atempoChain(m / frames), `volume=${gainDb.toFixed(1)}dB`, 'alimiter=limit=0.891:level=0', 'afade=t=in:d=0.02', `afade=t=out:st=${Math.max(0, played - 0.25).toFixed(3)}:d=0.25`, 'apad', `atrim=0:${dst.toFixed(6)}`].join(','),
    '-c:a', 'pcm_s16le', '-ar', '48000', out,
  ]);
  return { lufs, gainDb };
}

async function assemble(dir: string, clips: ClipPlan[], voice: string, music: string | undefined, totalFrames: number, out: string) {
  const seg = (c: ClipPlan) => join(dir, 'segmentos', `clip${c.nn}.mp4`);
  const list = join(dir, 'segmentos', 'concat.txt');
  await writeFile(list, clips.map((c) => `file '${seg(c)}'`).join('\n') + '\n');
  const D = (totalFrames / FPS).toFixed(6);
  const args = ['-f', 'concat', '-safe', '0', '-i', list, '-i', voice];
  for (const c of clips) args.push('-i', join(dir, 'segmentos', `clip${c.nn}_sound.wav`));
  const mi = 2 + clips.length;
  if (music) args.push('-stream_loop', '-1', '-i', music);
  const parts = [`[1:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=0:${D}[t]`];
  clips.forEach((c, j) => parts.push(`[${2 + j}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=delays=${c.startFrame * SAMPLES_PER_FRAME}S:all=1[c${j}]`));
  parts.push(`${clips.map((_, j) => `[c${j}]`).join('')}amix=inputs=${clips.length}:duration=longest:normalize=0,volume=0.3[s]`);
  if (music) parts.push(`[${mi}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${D},asetpts=N/SR/TB,afade=t=in:d=0.5,afade=t=out:st=${(totalFrames / FPS - 2.5).toFixed(3)}:d=2.5,volume=0.1[m]`);
  parts.push(`[t][s]${music ? '[m]' : ''}amix=inputs=${music ? 3 : 2}:duration=first:normalize=0,atrim=0:${D},alimiter=limit=0.95[a]`);
  await ffmpeg([...args, '-filter_complex', parts.join(';'), '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-bsf:v', 'setts=pts=PTS-STARTPTS:dts=DTS-STARTPTS', '-frames:v', String(totalFrames), '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-movflags', '+faststart', out]);
}

// ─────────────────────────────────────────────────────────── principal

const s1 = (x: number) => x.toFixed(1).replace('.', ',');
const s2 = (x: number) => x.toFixed(2).replace('.', ',');

async function main() {
  const args = process.argv.slice(2);
  const folder = args.find((a) => !a.startsWith('--'));
  const simulate = args.includes('--simular');
  const generate = args.includes('--generar');
  const montar = args.includes('--montar');
  if (!folder) throw new Error('Uso: pnpm api:continuo <carpeta> [--simular | --generar | --montar]');
  const base = resolve(REPO, folder);
  const { estado, clips, totalFrames } = buildPlan(base);
  const g = estado.generation;
  const dir = join(base, simulate ? 'continuo-simulado' : 'continuo');
  await mkdir(join(dir, 'prompts'), { recursive: true });
  await mkdir(join(dir, 'clips'), { recursive: true });
  await mkdir(join(dir, 'segmentos'), { recursive: true });

  // Plan y prompts (siempre).
  const secs = clips.reduce((a, c) => a + c.seconds, 0);
  const md: string[] = [`# Continuo (0 s de congelado) · ${g.id}`, '', `Video de ${s1(totalFrames / FPS)} s · ${clips.length} clips · ${secs} s de clip ≈ US$ ${(secs * PRICE).toFixed(2)}`, ''];
  console.log(`\n▶ ${g.id} · ${s1(totalFrames / FPS)} s · ${clips.length} clips`);
  for (const c of clips) {
    await writeFile(join(dir, 'prompts', `clip${c.nn}_video_continuo.md`), c.prompt);
    const t = c.timing.map((x) => `"${screenText(x.text)}" voz ${s1(x.voiceSec)} s → ${s1(x.clipSec)} s del clip`).join(' · ') || 'sin textos nuevos con tiempo en la voz';
    const head = `clip${c.nn}  ${s2(c.startFrame / FPS)}–${s2((c.startFrame + c.frames) / FPS)} s · tramo ${s1(c.frames / FPS)} s → clip de ${c.seconds} s${c.hold ? ` + ${s1(c.hold / FPS)} s quieto al final` : ''}${c.leftover ? ` · ⚠ ${s1(c.leftover / FPS)} s congelados (tramo > 15 s)` : ''}`;
    console.log(`  ${head}\n      ${t}`);
    md.push(`## ${head}`, '', `Textos: ${t}`, '', `Prompt base: run/prompts/${c.promptFile}`, '', '```', c.prompt, '```', '');
  }
  await writeFile(join(dir, 'plan.md'), md.join('\n'));
  console.log(`  Total: ${secs} s de clip ≈ US$ ${(secs * PRICE).toFixed(2)} (US$ ${PRICE}/s) · prompts en ${relative(REPO, join(dir, 'prompts'))}/ y ${relative(REPO, join(dir, 'plan.md'))}`);
  if (!simulate && !generate && !montar) {
    console.log('\n  Solo el plan: nada se generó ni se cobró. Para pedir los clips: --generar · para probar el montaje gratis: --simular');
    return;
  }

  // Clips.
  let gens: Record<string, Gen> = {};
  if (simulate || generate) gens = await generateAll(clips, dir, simulate);
  else {
    const missing = clips.filter((c) => !existsSync(join(dir, 'clips', `clip${c.nn}_ia.mp4`)));
    if (missing.length) throw new Error(`Faltan clips (${missing.map((c) => `clip${c.nn}`).join(', ')}): usa --generar.`);
    for (const c of clips) {
      const f = join(dir, 'clips', `clip${c.nn}.json`);
      if (existsSync(f)) gens[c.nn] = JSON.parse(readFileSync(f, 'utf8')) as Gen;
    }
  }

  // Análisis: dónde llega cada clip a su fotograma final y sus tiempos muertos; segmentos y sonido.
  console.log('\n▶ Montaje');
  const rows: Record<string, unknown>[] = [];
  const an: Analysis[] = [];
  for (const c of clips) an.push(await analyze(join(dir, 'clips', `clip${c.nn}_ia.mp4`)));
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    const a = an[i];
    const d = a.departure;
    const m = a.arrival + 1 - d;
    const raw = join(dir, 'clips', `clip${c.nn}_ia.mp4`);
    await retimeVideo(raw, d, m, c.frames, c.hold, join(dir, 'segmentos', `clip${c.nn}.mp4`));
    const snd = await retimeSound(raw, d, m, c.frames, c.hold, c.soundMode, g.soundGainDb ?? 0, join(dir, 'segmentos', `clip${c.nn}_sound.wav`));
    const speed = m / c.frames;
    const jump = i + 1 < clips.length ? diff(a.arrivalFrame, an[i + 1].first) : undefined;
    const idle = a.idle.map(([s, e]) => `${s2(s / FPS)}–${s2((e + 1) / FPS)} s`);
    rows.push({
      clip: `clip${c.nn}`,
      pedido: c.seconds,
      entregados: a.frames,
      arrancaEn: Math.round((d / FPS) * 100) / 100,
      llegaEn: Math.round(((a.arrival + 1) / FPS) * 100) / 100,
      quietoAlFinal: Math.round(((a.frames - a.arrival - 1) / FPS) * 100) / 100,
      tramo: c.frames,
      velocidad: Math.round(speed * 1000) / 1000,
      tiemposMuertos: idle,
      saltoAlSiguiente: jump === undefined ? null : Math.round(jump * 100) / 100,
      sonido: snd,
      costoUsd: gens[c.nn]?.costUsd ?? null,
      cobrado: gens[c.nn]?.billedSec ?? null,
    });
    const warn = Math.abs(speed - 1) > 0.1 ? ' ⚠' : '';
    console.log(
      `  clip${c.nn}  ${c.seconds} s pedido · ${a.frames} f · ${d ? `arranca en ${s2(d / FPS)} s · ` : ''}llega al final en ${s2((a.arrival + 1) / FPS)} s (quieto después ${s2((a.frames - a.arrival - 1) / FPS)} s) · velocidad ×${s2(speed)}${warn}` +
        `${idle.length ? ` · tiempos muertos ${idle.join(', ')}` : ''}${jump === undefined ? '' : ` · salto al siguiente ${s2(jump)}`}`,
    );
  }

  const voice = join(base, 'run', g.voicePath);
  const music = g.musicTrack && existsSync(join(REPO, 'assets', 'music', g.musicTrack)) ? join(REPO, 'assets', 'music', g.musicTrack) : undefined;
  if (g.musicTrack && !music) console.log(`  (sin música: no está assets/music/${g.musicTrack})`);
  const out = join(dir, 'continuo.mp4');
  await assemble(dir, clips, voice, music, totalFrames, out);
  const got = await packets(out);
  console.log(`  Final: ${relative(REPO, out)} · ${got}/${totalFrames} frames${got === totalFrames ? '' : ' ⚠'}`);

  const final = g.finalPath ? join(base, 'run', g.finalPath) : undefined;
  if (final && existsSync(final)) {
    const sbs = join(dir, 'lado-a-lado.mp4');
    await ffmpeg(['-i', final, '-i', out, '-filter_complex', '[0:v]scale=1280:720,setsar=1[a];[1:v]scale=1280:720,setsar=1[b];[a][b]hstack=inputs=2[v]', '-map', '[v]', '-map', '1:a', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-shortest', '-movflags', '+faststart', sbs]);
    console.log(`  Comparación: ${relative(REPO, sbs)} (izquierda el final de hoy, derecha el continuo; suena el continuo)`);
  }
  const cost = rows.reduce((a, r) => a + (Number(r.costoUsd) || 0), 0);
  if (!simulate) console.log(`  Costo de los clips: US$ ${cost.toFixed(2)}`);
  await writeFile(join(dir, 'report.json'), JSON.stringify({ video: g.id, simulado: simulate, totalFrames, umbralLlegada: ARRIVAL_TH, clips: rows, costoUsd: Math.round(cost * 100) / 100 }, null, 2));
  console.log(`  Informe: ${relative(REPO, join(dir, 'report.json'))}`);
}

main().catch((e: unknown) => {
  console.error(`\n✖ ${(e as Error).message}`);
  process.exit(1);
});
