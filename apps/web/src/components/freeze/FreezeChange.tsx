import { Loader2, Timer, Undo2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { FREEZE_DEFAULT_SEC, type ClipState, type FreezeOptions, type RunState } from '@wilox/shared';
import { Button } from '@/components/ui/button';
import { FreezeSlider } from '@/components/freeze/FreezeSlider';
import { api } from '@/lib/api';
import { ChangeCancelled } from '@/lib/confirm';
import { optionNote, secondsCost, useCostUnits } from '@/lib/freeze';
import { confirmSpend } from '@/lib/spend';

const nn = (n: number) => String(n).padStart(2, '0');

/**
 * Cambiar el congelado de un video terminado o de uno de sus clips (hito 14, T7, ADR-193): la barra con el costo del
 * video completo y de lo que habría que rehacer para cada valor (GET /freeze); al aplicar, aviso de gasto y solo se
 * regeneran los clips que cambian de duración (los demás ajustan su velocidad, sin costo) y se vuelve a unir el final.
 * Un video de la regla de antes (clips de 5 s) pasa a la nueva.
 */
export function FreezeChange({ run, clip, onDone }: { run: RunState; clip?: ClipState; onDone?: () => void }) {
  const units = useCostUnits();
  const [opts, setOpts] = useState<FreezeOptions>();
  const legacy = run.freezeSec == null;
  const current = clip ? (clip.freezeSec ?? run.freezeSec ?? FREEZE_DEFAULT_SEC) : (run.freezeSec ?? FREEZE_DEFAULT_SEC);
  const [sec, setSec] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const plan = run.clips.map((c) => `${c.startFrame}-${c.slotEndFrame}-${c.seconds ?? 5}`).join(',');
  useEffect(() => setSec(current), [current]);
  useEffect(() => {
    let alive = true;
    api.freezeOptions(run.id, clip?.index).then(
      (o) => alive && setOpts(o),
      (e: Error) => alive && setError(e.message),
    );
    return () => {
      alive = false;
    };
  }, [run.id, clip?.index, run.freezeSec, clip?.freezeSec, plan]);
  if (!opts) return error ? <p className="text-destructive text-xs">{error}</p> : <p className="text-muted-foreground text-xs">Calculando las opciones…</p>;
  const option = opts.options.find((o) => o.sec === Math.min(sec, opts.max));
  const mine = clip && option ? option.clips[clip.index - 1] : undefined;
  const changed = clip ? clip.freezeSec !== sec : legacy || sec !== current;
  const apply = async (value: number | null) => {
    setError(undefined);
    const o = value === null ? undefined : option;
    const what = clip ? `clip${nn(clip.index)}` : 'el video';
    if (o && o.changedSeconds) {
      const ok = await confirmSpend({
        title: `Congelado de ${what}: ${value} s`,
        body: `Se regeneran ${o.clips
          .filter((c) => c.changes)
          .map((c) => `clip${nn(c.index)} (${c.seconds} s)`)
          .join(', ')} con su nueva duración; los demás clips solo ajustan su velocidad (sin costo). Después se vuelve a unir el final y el anterior se conserva.${legacy ? ' El video pasa de la regla de antes (clips de 5 s) al congelado entre transiciones.' : ''}`,
        work: { clipSeconds: o.changedSeconds },
        action: 'Aplicar y rehacer clips',
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      await api.setFreeze(run.id, { sec: value, ...(clip ? { clip: clip.index } : {}) });
      onDone?.();
    } catch (e) {
      if (!(e instanceof ChangeCancelled)) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="grid gap-2 text-xs">
      {legacy && !clip && <p className="text-muted-foreground">Este video usa la regla de antes: clips de 5 s y el congelado que sobra en cada tramo. Al aplicar un valor pasa al congelado entre transiciones.</p>}
      <FreezeSlider
        value={sec}
        max={opts.max}
        onChange={setSec}
        disabled={busy}
        label={clip ? `Congelado de clip${nn(clip.index)}${clip.freezeSec == null ? ' (hoy, el del video)' : ''}` : 'Congelado entre transiciones del video'}
        note={
          option
            ? clip && mine
              ? `clip${nn(clip.index)}: ${mine.seconds} s pedidos${secondsCost(units, mine.seconds) ? ` · ${secondsCost(units, mine.seconds)}` : ''} · quedan ${String(mine.freezeSec).replace('.', ',')} s de congelado tras él. ${mine.changes ? 'Al aplicar se regenera.' : 'No hay que regenerarlo: solo ajusta su velocidad (sin costo).'}`
              : optionNote(units, option, 'changes')
            : 'Ese valor no deja caber todos los planos.'
        }
      />
      {error && <p className="text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void apply(sec)} disabled={busy || !changed || !option}>
          {busy ? <Loader2 className="animate-spin" /> : <Timer />} Aplicar {sec} s
        </Button>
        {clip && clip.freezeSec != null && (
          <Button size="sm" variant="outline" onClick={() => void apply(null)} disabled={busy} title="El clip vuelve a usar el congelado del video">
            <Undo2 /> Usar el del video ({run.freezeSec ?? FREEZE_DEFAULT_SEC} s)
          </Button>
        )}
      </div>
    </div>
  );
}
