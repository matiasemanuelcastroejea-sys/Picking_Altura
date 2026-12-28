import type { InventoryItem } from '../types';

export interface NivelDisplayInfo {
  nivel: number | null;
  label: string;
  shortLabel: string;
  isHeight: boolean;
  tone: 'neutral' | 'blue' | 'orange' | 'red';
}

export function normalizeText(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function isDepositoLocation(ubicacion: string | null | undefined): boolean {
  const norm = normalizeText(ubicacion);
  return norm === 'DEPOSITO' || norm.includes('DEPOSITO') || norm === 'GALPON';
}

export function isProvisionalPosition(posicion: string | null | undefined): boolean {
  const norm = normalizeText(posicion);
  return norm.includes('PROVISOR') || norm === 'PROV' || norm.startsWith('PROV-');
}

export function getAisleNumber(ubicacion: string | null | undefined): number | null {
  const norm = normalizeText(ubicacion);
  const match = norm.match(/PASILLO\s*(\d+)/);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
}

export function isP17Aisle(ubicacion: string | null | undefined): boolean {
  const n = getAisleNumber(ubicacion);
  return n !== null && n >= 1 && n <= 7;
}

export function isP811Aisle(ubicacion: string | null | undefined): boolean {
  const n = getAisleNumber(ubicacion);
  return n !== null && n >= 8 && n <= 11;
}

export function getEffectiveNivel(
  nivel: number | null | undefined,
  posicion: string | null | undefined
): number | null {
  if (nivel !== null && nivel !== undefined && Number.isFinite(Number(nivel))) {
    return Math.trunc(Number(nivel));
  }
  const pos = normalizeText(posicion);
  if (!pos) return null;
  if (pos === 'TECHO' || pos.includes('ALTURA')) return 3;
  if (pos.includes('PISO')) return 0;
  return null;
}

export function getNivelDisplayInfo(
  nivel: number | null | undefined,
  posicion?: string | null
): NivelDisplayInfo {
  const eff = getEffectiveNivel(nivel, posicion);
  if (eff === 0) {
    return { nivel: 0, label: 'Piso', shortLabel: 'Piso', isHeight: false, tone: 'neutral' };
  }
  if (eff === 1) {
    return {
      nivel: 1,
      label: 'Primer nivel',
      shortLabel: '1° Nivel',
      isHeight: false,
      tone: 'blue',
    };
  }
  if (eff === 2) {
    return {
      nivel: 2,
      label: 'Segundo nivel',
      shortLabel: '2° Nivel',
      isHeight: true,
      tone: 'orange',
    };
  }
  if (eff !== null && eff >= 3) {
    return {
      nivel: eff,
      label: 'Tercer nivel',
      shortLabel: '3° Nivel',
      isHeight: true,
      tone: 'red',
    };
  }
  if (isProvisionalPosition(posicion)) {
    return {
      nivel: null,
      label: 'Provisoria',
      shortLabel: 'Prov.',
      isHeight: false,
      tone: 'orange',
    };
  }
  return {
    nivel: null,
    label: 'Sin nivel',
    shortLabel: 'S/N',
    isHeight: false,
    tone: 'neutral',
  };
}

export function buildDepositoWithdrawalAlertMotivo(
  cantidad: number,
  motivo?: string,
  bultosText?: string,
  prevMotivo?: string
): string {
  const cleanMotivo = String(motivo ?? '').trim() || 'Sin motivo especificado';
  const qtyText = bultosText ? `-${cantidad} u. (${bultosText})` : `-${cantidad} u.`;
  const entry = `Retiro de Depósito (${qtyText}) — ${cleanMotivo}`;
  if (prevMotivo && prevMotivo.trim() && !prevMotivo.includes(entry)) {
    return `${entry} | ${prevMotivo.trim()}`;
  }
  return entry;
}

export function isDepositoWithdrawalAlert(item: InventoryItem): boolean {
  if (!item.alertaActiva) return false;
  const mot = normalizeText(item.alertaMotivo);
  return mot.includes('RETIRO DE DEPOSITO') || isDepositoLocation(item.Ubicación);
}

export function getNicheKey(item: {
  RUBRO?: string;
  MARCA?: string;
  SUBMARCA?: string;
}): string | null {
  const rubro = normalizeText(item.RUBRO);
  const marca = normalizeText(item.MARCA || item.SUBMARCA);
  if (!rubro && !marca) return null;
  return `${rubro || 'SIN RUBRO'}::${marca || 'SIN MARCA'}`;
}

export function getNicheLabel(item: {
  RUBRO?: string;
  MARCA?: string;
  SUBMARCA?: string;
}): string {
  const rubro = (item.RUBRO || '').trim();
  const marca = (item.MARCA || item.SUBMARCA || '').trim();
  if (rubro && marca) return `${rubro} · ${marca}`;
  if (marca) return marca;
  if (rubro) return rubro;
  return 'Sin clasificar';
}
