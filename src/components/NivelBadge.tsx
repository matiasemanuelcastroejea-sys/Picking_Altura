import React from 'react';
import { getNivelDisplayInfo } from '../lib/warehouseRules';

interface NivelBadgeProps {
  nivel?: number | null;
  posicion: string;
  hideUnknown?: boolean;
  compact?: boolean;
}

export const NivelBadge: React.FC<NivelBadgeProps> = ({
  nivel,
  posicion,
  hideUnknown = true,
  compact = false,
}) => {
  const info = getNivelDisplayInfo(nivel, posicion);
  if (info.tone === 'unknown' && hideUnknown) return null;

  const toneClass =
    info.tone === 'floor'
      ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
      : info.tone === 'mid'
      ? 'bg-sky-50 text-sky-900 border-sky-200'
      : info.tone === 'high'
      ? 'bg-amber-100 text-amber-950 border-amber-300'
      : 'bg-slate-100 text-slate-600 border-slate-200';

  return (
    <span
      title={info.label}
      className={`inline-flex items-center rounded border font-mono font-extrabold uppercase tracking-tight leading-none whitespace-nowrap ${
        compact ? 'px-1 py-0.5 text-[9px]' : 'px-1.5 py-0.5 text-[10px]'
      } ${toneClass}`}
    >
      {info.shortLabel}
    </span>
  );
};
