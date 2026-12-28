import type { InventoryItem } from '../types';

export type WarehouseZone =
  | 'PASILLO_1_7'
  | 'PASILLO_8_11'
  | 'DEPOSITO'
  | 'OTRA';

export const DEPOSITO_WITHDRAWAL_ALERT_PREFIX = 'Retiro de Depósito';
export const PROVISIONAL_POSITION_NAME = 'PROVISORIA';

export const DEPOSITO_WITHDRAWAL_REASONS = [
  'Reposición a pasillo',
  'Faltante en pasillo',
  'Reubicación',
  'Pedido especial / mayorista',
] as const;

export function normalizeZoneText(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Identifica si una posición es provisoria (pendiente de subir y asignar posición definitiva en altura).
 */
export function isProvisionalPosition(posicion: string | null | undefined): boolean {
  const norm = normalizeZoneText(posicion ?? '');
  return norm === PROVISIONAL_POSITION_NAME || norm.startsWith('PROVISORI');
}

/**
 * Extrae el número de pasillo si la Ubicación corresponde a un pasillo (ej: "PASILLO 1" -> 1, "PASILLO 11" -> 11).
 */
export function extractPasilloNumber(ubicacion: string): number | null {
  const norm = normalizeZoneText(ubicacion);
  const match = norm.match(/\bPASILLO\s*0*(\d+)\b/);
  if (!match) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) && num >= 1 ? num : null;
}

/**
 * Identifica si una ubicación pertenece a DEPÓSITO.
 */
export function isDepositoLocation(ubicacion: string): boolean {
  const norm = normalizeZoneText(ubicacion);
  return norm.includes('DEPOSITO') || norm === 'DEP' || norm.startsWith('DEP ');
}

/**
 * Clasifica una ubicación en las zonas operativas definidas para Picking de Altura:
 * - PASILLO_1_7: Pasillos 1 al 7 (prioridad por nicho de producto)
 * - PASILLO_8_11: Pasillos 8, 9, 10 y 11 (rebalse accesible por nivel 0 -> 1 -> 2)
 * - DEPOSITO: Posiciones de Depósito (niveles 0 -> 1 -> 2 -> 3, con alerta al retirar)
 * - OTRA: Otras ubicaciones auxiliares (ej. EXHIBICION, SIN UBICACION)
 */
export function classifyWarehouseZone(ubicacion: string): WarehouseZone {
  if (isDepositoLocation(ubicacion)) return 'DEPOSITO';
  const pasillo = extractPasilloNumber(ubicacion);
  if (pasillo !== null) {
    if (pasillo >= 1 && pasillo <= 7) return 'PASILLO_1_7';
    if (pasillo >= 8 && pasillo <= 11) return 'PASILLO_8_11';
  }
  return 'OTRA';
}

/**
 * Parsea un valor crudo de columna Nivel (0, 1, 2, 3, "Nivel 0", "Piso", etc.).
 * Importante: 0 es un nivel válido (Nivel 0 = Piso).
 */
export function parseNivelValue(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0 || raw > 9) return null;
    return Math.trunc(raw);
  }
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '-' || trimmed === '#N/A' || trimmed.toUpperCase() === 'N/A') {
    return null;
  }
  const upper = normalizeZoneText(trimmed);
  if (upper === 'PISO' || upper === 'PB' || upper === 'PLANTA BAJA' || upper === 'SUELO') {
    return 0;
  }
  const numMatch = upper.match(/\b([0-9])\b/);
  if (numMatch) {
    const n = Number.parseInt(numMatch[1], 10);
    if (Number.isFinite(n) && n >= 0 && n <= 9) return n;
  }
  return null;
}

/**
 * Infere un nivel solo cuando la celda no trae valor explícito pero el nombre de la posición
 * lo indica claramente (ej: "PISO PASILLO 8", "PISO DEP.", "TECHO").
 */
export function inferFallbackNivelFromPosition(posicion: string): number | null {
  const upper = normalizeZoneText(posicion);
  if (!upper) return null;
  if (upper.includes('PISO')) return 0;
  if (upper.includes('TECHO')) return 2;
  return null;
}

export function getEffectiveNivel(
  nivel: number | null | undefined,
  posicion: string
): number | null {
  if (nivel !== null && nivel !== undefined && Number.isFinite(nivel) && nivel >= 0) {
    return Math.trunc(nivel);
  }
  return inferFallbackNivelFromPosition(posicion);
}

/**
 * Valor numérico ordenable para nivel (0 = piso primero, 1, 2, 3; sin dato al final).
 */
export function getSortableNivel(nivel: number | null | undefined, posicion: string): number {
  const eff = getEffectiveNivel(nivel, posicion);
  return eff !== null ? eff : 99;
}

export interface NivelDisplayInfo {
  nivel: number | null;
  shortLabel: string;
  label: string;
  requiresThirdParty: boolean;
  tone: 'floor' | 'mid' | 'high' | 'unknown';
}

export function getNivelDisplayInfo(
  nivel: number | null | undefined,
  posicion: string
): NivelDisplayInfo {
  const eff = getEffectiveNivel(nivel, posicion);
  if (eff === 0) {
    return {
      nivel: 0,
      shortLabel: 'Piso',
      label: 'Piso (Acceso directo)',
      requiresThirdParty: false,
      tone: 'floor',
    };
  }
  if (eff === 1) {
    return {
      nivel: 1,
      shortLabel: 'Primer nivel',
      label: 'Primer nivel',
      requiresThirdParty: false,
      tone: 'mid',
    };
  }
  if (eff === 2) {
    return {
      nivel: 2,
      shortLabel: 'Segundo nivel',
      label: 'Segundo nivel (Requiere tercero para bajar pallet)',
      requiresThirdParty: true,
      tone: 'high',
    };
  }
  if (eff === 3) {
    return {
      nivel: 3,
      shortLabel: 'Tercer nivel',
      label: 'Tercer nivel (Altura máxima · Requiere tercero)',
      requiresThirdParty: true,
      tone: 'high',
    };
  }
  if (eff !== null && eff >= 4) {
    return {
      nivel: eff,
      shortLabel: `Nivel ${eff}`,
      label: `Nivel ${eff} (Altura máxima · Requiere tercero)`,
      requiresThirdParty: true,
      tone: 'high',
    };
  }
  return {
    nivel: null,
    shortLabel: 'Sin nivel',
    label: 'Nivel sin asignar',
    requiresThirdParty: false,
    tone: 'unknown',
  };
}

export function isDepositoWithdrawalAlert(item: Pick<InventoryItem, 'alertaActiva' | 'alertaMotivo'>): boolean {
  if (!item.alertaActiva) return false;
  return normalizeZoneText(item.alertaMotivo ?? '').includes('RETIRO DE DEPOSITO');
}

/**
 * Construye el texto de alerta automática cuando un repositor retira mercadería de DEPÓSITO.
 */
export function buildDepositoWithdrawalAlertMotivo(
  unitsDeducted: number,
  reasonText?: string,
  bultoDetail?: string,
  previousMotivo?: string
): string {
  const cleanReason = (reasonText ?? '').trim();
  const qtyText = `${unitsDeducted.toLocaleString('es-AR')} u.${bultoDetail || ''}`;
  const core = cleanReason
    ? `${DEPOSITO_WITHDRAWAL_ALERT_PREFIX} (-${qtyText}) — ${cleanReason}`
    : `${DEPOSITO_WITHDRAWAL_ALERT_PREFIX} (-${qtyText}) — Sin motivo especificado`;

  const prev = (previousMotivo ?? '').trim();
  if (!prev || normalizeZoneText(prev).includes('RETIRO DE DEPOSITO')) {
    return core;
  }
  return `${core} · Previa: ${prev}`;
}
