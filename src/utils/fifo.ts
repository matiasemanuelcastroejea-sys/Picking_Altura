import type { InventoryItem } from '../types';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDateISO(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function formatTimestamp(date: Date = new Date()): string {
  return `${formatDateISO(date)} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(
    date.getSeconds()
  )}`;
}

export function parseISODateToEpoch(dateStr: string | null | undefined): number | null {
  const s = String(dateStr ?? '').trim();
  if (!s) return null;

  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]) - 1;
    const day = Number(isoMatch[3]);
    const dt = new Date(year, month, day);
    return Number.isNaN(dt.getTime()) ? null : dt.getTime();
  }

  const dmyMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = Number(dmyMatch[2]) - 1;
    const year = Number(dmyMatch[3]);
    const dt = new Date(year, month, day);
    return Number.isNaN(dt.getTime()) ? null : dt.getTime();
  }

  const asNum = Number(s);
  if (Number.isFinite(asNum) && asNum >= 20000 && asNum <= 80000) {
    // Excel serial date
    const excelEpoch = Date.UTC(1899, 11, 30);
    return excelEpoch + asNum * 86400000;
  }

  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? null : parsed;
}

export function getDaysUntilExpiry(
  expiryStr: string | null | undefined,
  now: Date = new Date()
): number | null {
  const expMs = parseISODateToEpoch(expiryStr);
  if (expMs === null) return null;
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return Math.floor((expMs - todayStart) / 86400000);
}

export function compareFefoFifo(a: InventoryItem, b: InventoryItem): number {
  const expA = parseISODateToEpoch(a['Fecha de Vencimiento']);
  const expB = parseISODateToEpoch(b['Fecha de Vencimiento']);

  if (expA !== null && expB !== null && expA !== expB) {
    return expA - expB;
  }
  if (expA !== null && expB === null) return -1;
  if (expA === null && expB !== null) return 1;

  const ingA = parseISODateToEpoch(a['Fecha de Ingreso']);
  const ingB = parseISODateToEpoch(b['Fecha de Ingreso']);

  if (ingA !== null && ingB !== null && ingA !== ingB) {
    return ingA - ingB;
  }
  if (ingA !== null && ingB === null) return -1;
  if (ingA === null && ingB !== null) return 1;

  const nivA = a.nivel ?? 99;
  const nivB = b.nivel ?? 99;
  if (nivA !== nivB) return nivA - nivB;

  return a.Posicion.localeCompare(b.Posicion, 'es', { numeric: true });
}

export function sortForPicking(
  items: InventoryItem[],
  onlyWithStock = true
): InventoryItem[] {
  const filtered = onlyWithStock ? items.filter((i) => i['Stock Actual'] > 0) : [...items];
  return filtered.sort(compareFefoFifo);
}
