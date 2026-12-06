import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FPS, type Shot } from '@wilox/shared';
import { clipTiming, countFrames, encodeRetimedSegment, ffmpeg, FIT_2K, timingFrom } from '../media/ffmpeg.js';
import { pickSplitPoint } from './split.js';
import { CLIP_MIN_FRAMES, clipSegments, holdLastFreeze, LEAD_FREEZE_FRAMES, planFreeze, planShotsFreeze, planTimeline, secondsFor, segmentsFor } from './timeline.js';

const s = (sec: number) => Math.round(sec * FPS);

describe('plan con congelado entre transiciones (hito 14, T3, ADR-189)', () => {
  // Anclas a los 0, 8, 16 y 24 s; voz de 30 s.
  const base = { anchorFrames: [s(0.5), s(8), s(16), s(24)], totalFrames: s(30) };

  it('cada clip empieza 1,2 s antes de su ancla y su tramo llega al siguiente', () => {
    const p = planFreeze({ ...base, freezeFrames: () => 0 });
    expect(p.map((x) => x.startFrame)).toEqual([0, s(8) - LEAD_FREEZE_FRAMES, s(16) - LEAD_FREEZE_FRAMES, s(24) - LEAD_FREEZE_FRAMES]);
    expect(p[0].slotEndFrame).toBe(p[1].startFrame);
  });

  it('con 0 s la animación ocupa todo el tramo (continuo) y se pide ~8 % más', () => {
    const p = planFreeze({ ...base, freezeFrames: () => 0 });
    expect(p[1].anim).toBe(p[1].slotEndFrame - p[1].startFrame);
    expect(p[1].seconds).toBe(Math.round((p[1].anim! / FPS) * 1.08));
    expect(segmentsFor(p.slice(0, 3), () => 999).map((x) => x.kind)).toEqual(['clip', 'clip', 'clip']);
  });

  it('con 2 s cada clip es 2 s más corto y queda un congelado de 2 s', () => {
    const p = planFreeze({ ...base, freezeFrames: () => s(2) });
    const [clip, freeze] = clipSegments(p, 1, 999);
    expect(clip.endFrame - clip.startFrame).toBe(p[1].slotEndFrame - p[1].startFrame - s(2));
    expect(freeze.endFrame - freeze.startFrame).toBe(s(2));
  });

  it('la animación nunca baja de 4 s (el congelado se acorta) ni pasa de 15 s (D5: el resto queda congelado)', () => {
    const p = planFreeze({ anchorFrames: [0, s(7)], totalFrames: s(40), freezeFrames: () => s(6) });
    expect(p[0].anim).toBe(CLIP_MIN_FRAMES);
    expect(p[0].seconds).toBe(4);
    const long = planFreeze({ anchorFrames: [0, s(25)], totalFrames: s(40), freezeFrames: () => 0 });
    expect(long[0].anim).toBe(15 * FPS);
    expect(long[0].seconds).toBe(15);
    expect(clipSegments(long, 0, 999)[1].endFrame - clipSegments(long, 0, 999)[1].startFrame).toBe(long[0].slotEndFrame - 15 * FPS);
  });

  it('el congelado de cada plano puede ser distinto (el del clip manda)', () => {
    const p = planFreeze({ ...base, freezeFrames: (shot) => (shot === 2 ? s(1) : 0) });
    expect(p[2].anim).toBe(p[2].slotEndFrame - p[2].startFrame - s(1));
    expect(p[1].anim).toBe(p[1].slotEndFrame - p[1].startFrame);
  });

  it('el último clip anima hasta el fin de la voz menos su congelado y su hueco cubre la animación + 2 s (ADR-157)', () => {
    const p = planFreeze({ ...base, freezeFrames: () => s(2) });
    const last = p[p.length - 1];
    expect(last.anim).toBe(s(30) - last.startFrame - s(2));
    expect(last.slotEndFrame).toBe(Math.max(s(30), last.startFrame + last.anim! + s(2)));
    // Con lo que de verdad dura (va a velocidad normal) se fija el cierre.
    const held = holdLastFreeze(p, s(30), s(7));
    expect(held[held.length - 1]).toMatchObject({ anim: s(7), slotEndFrame: Math.max(s(30), last.startFrame + s(7) + s(2)) });
    expect(holdLastFreeze(held, s(30), s(7))).toBe(held);
  });

  it('dos anclas muy juntas: el segundo clip espera al menos 4 s; si no cabe antes del final, se descarta', () => {
    const p = planFreeze({ anchorFrames: [0, s(2), s(29.9)], totalFrames: s(30), freezeFrames: () => 0 });
    expect(p[1].startFrame).toBe(CLIP_MIN_FRAMES);
    expect(p.length).toBe(2);
  });

  it('segundos pedidos: enteros de 4 a 15', () => {
    expect(secondsFor(s(3))).toBe(4);
    expect(secondsFor(s(7.4))).toBe(8);
    expect(secondsFor(s(15))).toBe(15);
  });

  it('la regla de antes no cambia (sin animación en el plan)', () => {
    const p = planTimeline({ anchorFrames: [0, s(8)], totalFrames: s(20) });
    expect(p.every((x) => x.anim === undefined && x.seconds === undefined)).toBe(true);
  });

  it('dividir en dos con congelado: cada mitad necesita 4 s', () => {
    const words = Array.from({ length: 60 }, (_, i) => ({ word: i % 7 === 0 ? 'Hola.' : 'palabra', start: i * 0.3, end: i * 0.3 + 0.25, paragraph: 0 }));
    const shot = (anchorWordIndex: number) => ({ anchorWordIndex }) as unknown as Shot;
    const shots = [shot(0), shot(40)];
    const plan = (sh: Shot[]) => planShotsFreeze(words, sh, s(18), () => s(1));
    const p = pickSplitPoint({ words, shots, paragraphs: [{ startSec: 0 }], totalFrames: s(18), clip: 1, plan, minClipFrames: CLIP_MIN_FRAMES })!;
    expect(p).toBeDefined();
    expect(p.firstFrames).toBeGreaterThanOrEqual(CLIP_MIN_FRAMES);
    expect(p.secondFrames).toBeGreaterThanOrEqual(CLIP_MIN_FRAMES);
  });
});

describe('arranque, llegada y velocidad de un clip (ADR-189)', () => {
  it('timingFrom: corta lo que queda quieto al principio y al final', () => {
    const toFirst = [0, 0.2, 0.4, 3, 8, 20, 30, 30, 30];
    const toLast = [30, 30, 30, 25, 12, 4, 1, 0.5, 0];
    expect(timingFrom(toFirst, toLast)).toEqual({ departure: 2, arrival: 6 });
    expect(timingFrom([0, 5, 9], [9, 5, 0])).toEqual({ departure: 0, arrival: 2 });
  });

  it('con ffmpeg: un clip que arranca tarde y llega antes queda con los frames del plan', async () => {
    const d = await mkdtemp(join(tmpdir(), 'retime-'));
    const raw = join(d, 'clip.mp4');
    // 7 s: rojo quieto 1 s, deslizamiento a azul en 4 s, azul quieto 2 s (+3 frames, como MiniMax).
    const frames = 7 * FPS + 3;
    await ffmpeg([
      '-f', 'lavfi', '-t', '8', '-i', 'color=c=red:s=640x360:r=24',
      '-f', 'lavfi', '-t', '8', '-i', 'color=c=blue:s=640x360:r=24',
      '-filter_complex', `[0:v]format=yuv420p,settb=1/24[a];[1:v]format=yuv420p,settb=1/24[b];[a][b]xfade=transition=slideleft:duration=4:offset=1,trim=end_frame=${frames},setpts=N/24/TB[v]`,
      '-map', '[v]', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', raw,
    ]);
    const t = await clipTiming(raw);
    expect(t.frames).toBe(frames);
    expect(Math.abs(t.departure - FPS)).toBeLessThanOrEqual(4);
    expect(Math.abs(t.arrival - 5 * FPS)).toBeLessThanOrEqual(4);
    const out = join(d, 'seg.mp4');
    await encodeRetimedSegment(raw, t.departure, t.arrival - t.departure + 1, 150, out);
    expect(await countFrames(out)).toBe(150);
    expect(FIT_2K).toContain('2560');
  }, 60_000);
});

describe('opciones del congelado para las barras y el aviso de gasto (T5, ADR-191)', () => {
  // 40 palabras, una cada 0,5 s; planos en las palabras 0, 16 y 32 (0, 8 y 16 s); voz de 20 s.
  const words = Array.from({ length: 40 }, (_, i) => ({ word: `p${i}`, start: i * 0.5, end: i * 0.5 + 0.4, paragraph: 0 }));
  const shots = [0, 16, 32].map((anchorWordIndex) => ({ anchorWordIndex }) as unknown as Shot);
  const ready = (seconds?: number) => ({ index: 0, status: 'ready', seconds });
  const clips = [1, 2, 3].map((index) => ({ ...ready(), index }));

  it('del video: de 0 al máximo, menos congelado = clips más largos = más segundos', async () => {
    const { freezeOptionsFor } = await import('./freeze-options.js');
    const o = freezeOptionsFor({ words, shots, totalFrames: s(20), videoFreeze: 2, clips });
    expect(o.video).toBe(2);
    expect(o.max).toBeGreaterThanOrEqual(3);
    expect(o.max).toBeLessThanOrEqual(6);
    expect(o.options[0].sec).toBe(0);
    const secs = o.options.map((x) => x.seconds);
    expect([...secs].sort((a, b) => b - a)).toEqual(secs);
    // Con 0 s no queda congelado entre clips.
    expect(o.options[0].clips.slice(0, -1).every((c) => c.freezeSec === 0)).toBe(true);
  });

  it('un video de la regla de antes (clips de 5 s): solo cambian los clips que piden otra duración', async () => {
    const { freezeOptionsFor } = await import('./freeze-options.js');
    const o = freezeOptionsFor({ words, shots, totalFrames: s(20), videoFreeze: null, clips });
    const two = o.options.find((x) => x.sec === 2)!;
    expect(two.changedClips).toBe(two.clips.filter((c) => c.seconds !== 5).length);
    expect(o.video).toBeNull();
  });

  it('de un clip: solo cambia ese clip y su máximo es su tramo menos 4 s', async () => {
    const { freezeOptionsFor } = await import('./freeze-options.js');
    const o = freezeOptionsFor({ words, shots, totalFrames: s(20), videoFreeze: 0, clips: clips.map((c) => ({ ...c, seconds: 9 })) }, 2);
    expect(o.clip).toBe(2);
    expect(o.clipFreeze).toBeNull();
    for (const opt of o.options) expect(opt.clips.filter((c, i) => i !== 1).map((c) => c.seconds)).toEqual(o.options[0].clips.filter((c, i) => i !== 1).map((c) => c.seconds));
    expect(o.options[o.options.length - 1].clips[1].seconds).toBe(4);
  });
});
