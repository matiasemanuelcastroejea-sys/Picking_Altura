import * as XLSX from 'xlsx';
import type { InventoryItem } from '../types';
import { formatDateISO, parseISODateToEpoch } from './fifo';
import {
  classifyWarehouseZone,
  extractPasilloNumber,
  normalizeZoneText,
} from './warehouseRules';

export interface ReplenishmentExportProductGroup {
  codigo: string;
  descripcion: string;
  marca: string;
  submarca: string;
  rubro: string;
  subrubro: string;
  activePositions: InventoryItem[];
}

export interface ReplenishmentExportFilters {
  marca?: string;
  submarca?: string;
  rubro?: string;
  subrubro?: string;
  onlyRestockAlerts?: boolean;
  searchQuery?: string;
}

export interface ReplenishmentExcelRow {
  Posición: string;
  Código: string;
  Descripción: string;
  Cantidad: number;
  Prioridad?: string;
}

function getLocationSortRank(ubicacion: string): number {
  const zone = classifyWarehouseZone(ubicacion);
  const pasillo = extractPasilloNumber(ubicacion);
  if (zone === 'PASILLO_1_7' && pasillo !== null) return pasillo; // 1..7
  if (zone === 'PASILLO_8_11' && pasillo !== null) return 10 + pasillo; // 18..21
  if (zone === 'DEPOSITO') return 100;
  return 200;
}

function sanitizeFileSlug(raw: string): string {
  return raw
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
    .slice(0, 28);
}

/**
 * Construye las filas del listado de Reposición para Excel con las columnas exactas solicitadas:
 * 1) Posición (agrupando juntos los productos de la misma posición)
 * 2) Código (en formato texto)
 * 3) Descripción (ordenado por descripción dentro de cada posición)
 * 4) Cantidad (unidades en esa posición)
 * 5) Prioridad (columna extra SOLO cuando algún producto del listado tiene 2 o más posiciones,
 *    aclarando cuál tiene prioridad #1 FIFO/FEFO y cuáles son respaldo)
 */
export function buildReplenishmentExcelRows(
  products: ReplenishmentExportProductGroup[]
): ReplenishmentExcelRow[] {
  interface AggregatedEntry {
    ubicacion: string;
    posicion: string;
    posicionDisplay: string;
    codigo: string;
    skuKey: string;
    descripcion: string;
    cantidad: number;
    bestFifoRank: number;
    hasExpiry: boolean;
    earliestIngresoEpoch: number | null;
  }

  const grouped = new Map<string, AggregatedEntry>();
  const distinctPositionsBySku = new Map<string, Set<string>>();

  for (const product of products) {
    product.activePositions.forEach((pos, idx) => {
      if (pos['Stock Actual'] <= 0) return;

      const ubicacion = pos.Ubicación.trim();
      const posicion = pos.Posicion.trim();
      const posicionDisplay = ubicacion && posicion
        ? `${ubicacion} · ${posicion}`
        : ubicacion || posicion;
      const codigo = (pos.Código || product.codigo || '').trim();
      const descripcion = (pos.Descripción || product.descripcion || '').trim();
      const fifoRank = idx + 1;

      const skuKey = codigo
        ? normalizeZoneText(codigo)
        : `DESC::${normalizeZoneText(descripcion)}`;
      const posKey = `${normalizeZoneText(ubicacion)}||${normalizeZoneText(posicion)}`;
      const aggKey = `${posKey}||${skuKey}`;

      let skuPositions = distinctPositionsBySku.get(skuKey);
      if (!skuPositions) {
        skuPositions = new Set();
        distinctPositionsBySku.set(skuKey, skuPositions);
      }
      skuPositions.add(posKey);

      const ingEpoch = parseISODateToEpoch(pos['Fecha de Ingreso'] || '');
      const hasExpiry = Boolean((pos['Fecha de Vencimiento'] || '').trim());

      const existing = grouped.get(aggKey);
      if (!existing) {
        grouped.set(aggKey, {
          ubicacion,
          posicion,
          posicionDisplay,
          codigo,
          skuKey,
          descripcion,
          cantidad: pos['Stock Actual'],
          bestFifoRank: fifoRank,
          hasExpiry,
          earliestIngresoEpoch: ingEpoch,
        });
      } else {
        existing.cantidad += pos['Stock Actual'];
        if (fifoRank < existing.bestFifoRank) {
          existing.bestFifoRank = fifoRank;
        }
        if (hasExpiry) existing.hasExpiry = true;
        if (
          ingEpoch !== null &&
          (existing.earliestIngresoEpoch === null || ingEpoch < existing.earliestIngresoEpoch)
        ) {
          existing.earliestIngresoEpoch = ingEpoch;
        }
      }
    });
  }

  const entries = Array.from(grouped.values());

  // Determinar si algún producto del listado tiene 2 o más posiciones activas
  let hasAnyMultiPositionSku = false;
  for (const posSet of distinctPositionsBySku.values()) {
    if (posSet.size >= 2) {
      hasAnyMultiPositionSku = true;
      break;
    }
  }

  // Re-enumerar orden de prioridad real (1, 2, 3...) por SKU entre sus posiciones distintas
  const positionRankByAggKey = new Map<string, number>();
  const entriesBySku = new Map<string, AggregatedEntry[]>();
  for (const e of entries) {
    let list = entriesBySku.get(e.skuKey);
    if (!list) {
      list = [];
      entriesBySku.set(e.skuKey, list);
    }
    list.push(e);
  }
  for (const [, list] of entriesBySku.entries()) {
    list.sort((a, b) => {
      if (a.bestFifoRank !== b.bestFifoRank) return a.bestFifoRank - b.bestFifoRank;
      const ea = a.earliestIngresoEpoch ?? Number.MAX_SAFE_INTEGER;
      const eb = b.earliestIngresoEpoch ?? Number.MAX_SAFE_INTEGER;
      if (ea !== eb) return ea - eb;
      return a.posicionDisplay.localeCompare(b.posicionDisplay, 'es', { numeric: true });
    });
    list.forEach((entry, idx) => {
      const key = `${normalizeZoneText(entry.ubicacion)}||${normalizeZoneText(entry.posicion)}||${entry.skuKey}`;
      positionRankByAggKey.set(key, idx + 1);
    });
  }

  // Orden estricto:
  // 1) Agrupado por Posición (orden lógico de depósito: Pasillos 1..7 -> 8..11 -> Depósito -> Posición natural)
  // 2) Ordenado por Descripción dentro de cada posición
  // 3) Desempate por Código
  entries.sort((a, b) => {
    const rankA = getLocationSortRank(a.ubicacion);
    const rankB = getLocationSortRank(b.ubicacion);
    if (rankA !== rankB) return rankA - rankB;

    const ubCmp = a.ubicacion.localeCompare(b.ubicacion, 'es', { numeric: true });
    if (ubCmp !== 0) return ubCmp;

    const posCmp = a.posicion.localeCompare(b.posicion, 'es', { numeric: true });
    if (posCmp !== 0) return posCmp;

    const descCmp = a.descripcion.localeCompare(b.descripcion, 'es', {
      sensitivity: 'base',
      numeric: true,
    });
    if (descCmp !== 0) return descCmp;

    return a.codigo.localeCompare(b.codigo, 'es', { numeric: true });
  });

  return entries.map((entry) => {
    const skuPosCount = distinctPositionsBySku.get(entry.skuKey)?.size ?? 1;
    const aggKey = `${normalizeZoneText(entry.ubicacion)}||${normalizeZoneText(entry.posicion)}||${entry.skuKey}`;
    const priorityNum = positionRankByAggKey.get(aggKey) ?? 1;

    const row: ReplenishmentExcelRow = {
      Posición: entry.posicionDisplay,
      Código: String(entry.codigo),
      Descripción: entry.descripcion,
      Cantidad: entry.cantidad,
    };

    if (hasAnyMultiPositionSku) {
      if (skuPosCount >= 2) {
        row.Prioridad =
          priorityNum === 1
            ? entry.hasExpiry
              ? 'PRIORIDAD #1 (FEFO)'
              : 'PRIORIDAD #1 (FIFO)'
            : `#${priorityNum} Respaldo`;
      } else {
        row.Prioridad = '';
      }
    }

    return row;
  });
}

export function exportReplenishmentExcel(
  products: ReplenishmentExportProductGroup[],
  filters: ReplenishmentExportFilters
): { rowsCount: number; totalUnits: number; fileName: string; hasPriorityColumn: boolean } {
  const rows = buildReplenishmentExcelRows(products);
  const totalUnits = rows.reduce((sum, r) => sum + r.Cantidad, 0);
  const hasPriorityColumn = rows.length > 0 && 'Prioridad' in rows[0];

  const todayStamp = formatDateISO();
  const slugParts: string[] = [];
  if (filters.marca && filters.marca !== '__SIN_CLASIFICAR__') {
    slugParts.push(sanitizeFileSlug(filters.marca));
  } else if (filters.marca === '__SIN_CLASIFICAR__') {
    slugParts.push('SIN_CLASIFICAR');
  }
  if (filters.submarca) slugParts.push(sanitizeFileSlug(filters.submarca));
  if (filters.rubro) slugParts.push(sanitizeFileSlug(filters.rubro));
  if (filters.subrubro) slugParts.push(sanitizeFileSlug(filters.subrubro));
  if (filters.onlyRestockAlerts) slugParts.push('EN_FALTA');

  const suffix = slugParts.filter(Boolean).join('_');
  const fileName = suffix
    ? `reposicion_${suffix}_${todayStamp}.xlsx`
    : `reposicion_listado_${todayStamp}.xlsx`;

  const headers = hasPriorityColumn
    ? (['Posición', 'Código', 'Descripción', 'Cantidad', 'Prioridad'] as const)
    : (['Posición', 'Código', 'Descripción', 'Cantidad'] as const);

  const ws = XLSX.utils.json_to_sheet(rows, { header: [...headers] });

  // Forzar columna B ("Código") estrictamente como formato TEXTO para que Excel no convierta códigos de barra a notación científica
  for (let r = 1; r <= rows.length; r++) {
    const cellRef = XLSX.utils.encode_cell({ r, c: 1 });
    const cell = ws[cellRef];
    if (cell) {
      cell.t = 's';
      cell.v = String(cell.v ?? '');
      cell.z = '@';
    }
  }

  ws['!cols'] = headers.map((key) => {
    const maxLen = Math.max(
      key.length,
      ...rows.slice(0, 400).map((r) => String(r[key] ?? '').length)
    );
    return { wch: Math.min(Math.max(maxLen + 2, 12), 48) };
  });

  if (rows.length > 0) {
    const lastCol = XLSX.utils.encode_col(headers.length - 1);
    ws['!autofilter'] = { ref: `A1:${lastCol}${rows.length + 1}` };
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Reposicion');
  XLSX.writeFile(wb, fileName);

  return {
    rowsCount: rows.length,
    totalUnits,
    fileName,
    hasPriorityColumn,
  };
}
