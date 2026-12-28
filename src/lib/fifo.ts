import type { InventoryItem, PriorityBadgeInfo } from '../types';
import { getSortableNivel, isDepositoLocation } from './warehouseRules';

export function formatTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
}

export function formatDateISO(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function parseISODateToEpoch(dateStr: string): number | null {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())) return null;
  const [y, m, d] = dateStr.trim().split('-').map(Number);
  const t = Date.UTC(y, m - 1, d);
  return Number.isNaN(t) ? null : t;
}

export function getDaysUntilExpiry(expiryStr: string, referenceDate: Date = new Date()): number | null {
  const expEpoch = parseISODateToEpoch(expiryStr);
  if (expEpoch === null) return null;
  const todayEpoch = Date.UTC(
    referenceDate.getFullYear(),
    referenceDate.getMonth(),
    referenceDate.getDate()
  );
  return Math.round((expEpoch - todayEpoch) / 86_400_000);
}

/**
 * Orden estricto de extracción para REPOSICIÓN (FEFO -> FIFO -> Accesibilidad):
 * 1. Lotes con Fecha de Vencimiento válida primero, ordenados por la fecha más próxima (FEFO).
 * 2. Si ninguno tiene vencimiento o empatan, ordenados por Fecha de Ingreso más antigua (FIFO).
 * 3. A igual fecha de ingreso: prioriza Pasillos antes que Depósito (para evitar ingresar a Depósito sin necesidad)
 *    y prioriza el nivel más accesible primero (Nivel 0 Piso -> Nivel 1 -> Nivel 2 requiere tercero -> Nivel 3).
 * 4. Desempate final por menor Stock Actual (vaciar lotes abiertos) y Ubicación/Posición.
 */
export function compareFefoFifo(a: InventoryItem, b: InventoryItem): number {
  const expA = parseISODateToEpoch(a['Fecha de Vencimiento']);
  const expB = parseISODateToEpoch(b['Fecha de Vencimiento']);

  if (expA !== null && expB !== null && expA !== expB) {
    return expA - expB;
  }
  if (expA !== null && expB === null) {
    return -1;
  }
  if (expA === null && expB !== null) {
    return 1;
  }

  const ingA = parseISODateToEpoch(a['Fecha de Ingreso']) ?? Number.MAX_SAFE_INTEGER;
  const ingB = parseISODateToEpoch(b['Fecha de Ingreso']) ?? Number.MAX_SAFE_INTEGER;
  if (ingA !== ingB) {
    return ingA - ingB;
  }

  // A igual fecha: preferir Pasillos antes que Depósito
  const depA = isDepositoLocation(a.Ubicación) ? 1 : 0;
  const depB = isDepositoLocation(b.Ubicación) ? 1 : 0;
  if (depA !== depB) {
    return depA - depB;
  }

  // A igual fecha y zona: preferir nivel más accesible (0 Piso -> 1 -> 2 Altura)
  const nivA = getSortableNivel(a.nivel, a.Posicion);
  const nivB = getSortableNivel(b.nivel, b.Posicion);
  if (nivA !== nivB) {
    return nivA - nivB;
  }

  // Tie-break: never use Última Actualizacion (a recent FIFO withdrawal updates it).
  // Prefer finishing the lot with lower remaining stock first among equal-date lots.
  if (a['Stock Actual'] !== b['Stock Actual']) {
    return a['Stock Actual'] - b['Stock Actual'];
  }

  const locCmp = `${a.Ubicación}-${a.Posicion}`.localeCompare(`${b.Ubicación}-${b.Posicion}`, undefined, {
    numeric: true,
  });
  if (locCmp !== 0) return locCmp;

  return a.id.localeCompare(b.id);
}

export function sortForPicking(items: InventoryItem[], onlyWithStock = true): InventoryItem[] {
  const filtered = onlyWithStock ? items.filter((item) => item['Stock Actual'] > 0) : [...items];
  return filtered.sort(compareFefoFifo);
}

/**
 * Calcula un mapa por item.id indicando si es el lote prioritario #1 de extracción para su Código
 * y el tipo de alerta FEFO/FIFO correspondiente.
 */
export function buildPriorityMap(items: InventoryItem[]): Map<string, PriorityBadgeInfo> {
  const byCode = new Map<string, InventoryItem[]>();
  const now = new Date();

  for (const item of items) {
    if (item['Stock Actual'] <= 0) continue;
    const code = item.Código.trim();
    if (!code || code === 'NO DISPONIBLE') continue;
    let bucket = byCode.get(code);
    if (!bucket) {
      bucket = [];
      byCode.set(code, bucket);
    }
    bucket.push(item);
  }

  const map = new Map<string, PriorityBadgeInfo>();

  for (const [, bucket] of byCode) {
    bucket.sort(compareFefoFifo);
    const hasMultipleLots = bucket.length > 1;

    bucket.forEach((item, index) => {
      const daysUntilExpiry = getDaysUntilExpiry(item['Fecha de Vencimiento'], now);
      const isPrimaryPick = index === 0;

      let priorityType: PriorityBadgeInfo['priorityType'] = 'NORMAL';
      if (daysUntilExpiry !== null && daysUntilExpiry < 0) {
        priorityType = 'FEFO_VENCIDO';
      } else if (daysUntilExpiry !== null && daysUntilExpiry <= 45) {
        priorityType = 'FEFO_PROXIMO';
      } else if (daysUntilExpiry !== null && isPrimaryPick) {
        priorityType = 'FEFO';
      } else if (isPrimaryPick && hasMultipleLots) {
        priorityType = 'FIFO_PRIORITARIO';
      }

      map.set(item.id, {
        isPrimaryPick,
        priorityType,
        daysUntilExpiry,
        rankForCode: index + 1,
      });
    });
  }

  return map;
}
