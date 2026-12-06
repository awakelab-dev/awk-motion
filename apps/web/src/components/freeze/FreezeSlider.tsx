import type { ReactNode } from 'react';
import { freezeLabel } from '@/lib/freeze';

/**
 * Barra del congelado entre transiciones (hito 14, ADR-192): segundos enteros de 0 al máximo que permite el tramo, con la
 * nota (costo) del valor elegido debajo. 0 = video continuo y fluido; más segundos = clips más cortos y más baratos.
 */
export function FreezeSlider({ value, max, onChange, disabled, note, label = 'Congelado entre transiciones' }: { value: number; max: number; onChange: (v: number) => void; disabled?: boolean; note?: ReactNode; label?: string }) {
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium">{label}</span>
        <span className="text-sm font-semibold tabular-nums">{freezeLabel(value)}</span>
      </div>
      <input
        type="range"
        min={0}
        max={Math.max(0, max)}
        step={1}
        value={Math.min(value, max)}
        onChange={(e) => onChange(Number(e.target.value))}
        disabled={disabled || max <= 0}
        className="accent-primary w-full"
        aria-label={`${label} (segundos)`}
      />
      <div className="text-muted-foreground flex justify-between text-[11px]">
        <span>0 · continuo y fluido</span>
        <span>{max} s · máximo</span>
      </div>
      {note && <div className="text-muted-foreground text-xs">{note}</div>}
    </div>
  );
}
