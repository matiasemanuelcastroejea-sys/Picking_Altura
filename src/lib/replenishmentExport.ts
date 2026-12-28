import * as XLSX from 'xlsx';
import type { InventoryItem } from '../types';
import { compareFefoFifo, formatDateISO, parseISODateToEpoch } from './fifo';
import {
  classifyWarehouseZone,
  extractPasilloNumber,
  getNivelDisplayInfo,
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
  isRestockAlert?: boolean;
  earliestIngresoEpoch?: number | null;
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
  Orden: number;
  Estado: string;
  Prioridad: string;
  Posición: string;
  Nivel: string;
  Código: string;
  Descripción: string;
  Cantidad: number;
  'Fecha Ingreso': string;
  Vencimiento: string;
  Respaldos?: string;
}

interface AggregatedPositionForSku {
  ubicacion: string;
  posicion: string;
  posicionDisplay: string;
  nivelLabel: string;
  codigo: string;
  descripcion: string;
  cantidad: number;
  representative: InventoryItem;
  earliestIngreso: string;
  earliestExpiry: string;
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
 * Para un producto dado, ordena estrictamente sus posiciones activas con la MISMA regla
 * FEFO -> FIFO -> Pasillo antes que Depósito -> Nivel más accesible -> Menor stock de la app,
 * y consolida lotes del mismo SKU dentro de la misma (Ubicación, Posición) preservando siempre
 * el lote representante más prioritario.
 */
function buildOrderedPositionsForProduct(
  product: ReplenishmentExportProductGroup
): AggregatedPositionForSku[] {
  const sortedActive = product.activePositions
    .filter((pos) => pos['Stock Actual'] > 0)
    .sort(compareFefoFifo);

  if (sortedActive.length === 0) return [];

  const byPosKey = new Map<string, AggregatedPositionForSku>();

  for (const pos of sortedActive) {
    const ubicacion = pos.Ubicación.trim();
    const posicion = pos.Posicion.trim();
    const posicionDisplay =
      ubicacion && posicion ? `${ubicacion} · ${posicion}` : ubicacion || posicion;
    const posKey = `${normalizeZoneText(ubicacion)}||${normalizeZoneText(posicion)}`;
    const codigo = (pos.Código || product.codigo || '').trim();
    const descripcion = (pos.Descripción || product.descripcion || '').trim();
    const nivelLabel = getNivelDisplayInfo(pos.nivel, posicion).shortLabel;
    const ingStr = (pos['Fecha de Ingreso'] || '').trim();
    const expStr = (pos['Fecha de Vencimiento'] || '').trim();

    const existing = byPosKey.get(posKey);
    if (!existing) {
      byPosKey.set(posKey, {
        ubicacion,
        posicion,
        posicionDisplay,
        nivelLabel,
        codigo,
        descripcion,
        cantidad: pos['Stock Actual'],
        representative: pos,
        earliestIngreso: ingStr,
        earliestExpiry: expStr,
      });
    } else {
      existing.cantidad += pos['Stock Actual'];
      if (compareFefoFifo(pos, existing.representative) < 0) {
        existing.representative = pos;
      }
      const curIng = parseISODateToEpoch(existing.earliestIngreso);
      const newIng = parseISODateToEpoch(ingStr);
      if (newIng !== null && (curIng === null || newIng < curIng)) {
        existing.earliestIngreso = ingStr;
      }
      const curExp = parseISODateToEpoch(existing.earliestExpiry);
      const newExp = parseISODateToEpoch(expStr);
      if (newExp !== null && (curExp === null || newExp < curExp)) {
        existing.earliestExpiry = expStr;
      }
    }
  }

  return Array.from(byPosKey.values()).sort((a, b) =>
    compareFefoFifo(a.representative, b.representative)
  );
}

/**
 * Ordena los productos combinando Prioridad + Hoja de Ruta por Posición:
 * 1) Primero productos "EN FALTA · Reponer" (prioridad de negocio), luego "Normal".
 * 2) Dentro de cada bloque de prioridad, agrupa y ordena por la POSICIÓN de su lote PRIORIDAD #1
 *    (recorrido lógico del depósito: Pasillos 1..7 -> Pasillos 8..11 -> Depósito -> Posición natural)
 *    para que el repositor tenga su hoja de ruta agrupada sin perder nunca la prioridad FEFO/FIFO.
 * 3) Desempate por Descripción y Código.
 */
function sortProductsByAppPriority(
  products: ReplenishmentExportProductGroup[]
): Array<{
  product: ReplenishmentExportProductGroup;
  orderedPositions: AggregatedPositionForSku[];
}> {
  const prepared = products
    .map((product) => {
      const orderedPositions = buildOrderedPositionsForProduct(product);
      return { product, orderedPositions };
    })
    .filter((entry) => entry.orderedPositions.length > 0);

  prepared.sort((a, b) => {
    // 1° criterio: prioridad de negocio (EN FALTA primero)
    const aAlert = Boolean(a.product.isRestockAlert);
    const bAlert = Boolean(b.product.isRestockAlert);
    if (aAlert !== bAlert) return aAlert ? -1 : 1;

    // 2° criterio: hoja de ruta agrupada por Posición del lote PRIORIDAD #1 (FEFO/FIFO)
    const posA = a.orderedPositions[0];
    const posB = b.orderedPositions[0];

    const rankA = getLocationSortRank(posA.ubicacion);
    const rankB = getLocationSortRank(posB.ubicacion);
    if (rankA !== rankB) return rankA - rankB;

    const ubCmp = posA.ubicacion.localeCompare(posB.ubicacion, 'es', { numeric: true });
    if (ubCmp !== 0) return ubCmp;

    const posCmp = posA.posicion.localeCompare(posB.posicion, 'es', { numeric: true });
    if (posCmp !== 0) return posCmp;

    // 3° criterio: descripción y código dentro de la misma posición
    const descCmp = posA.descripcion.localeCompare(posB.descripcion, 'es', {
      sensitivity: 'base',
      numeric: true,
    });
    if (descCmp !== 0) return descCmp;

    return posA.codigo.localeCompare(posB.codigo, 'es', { numeric: true });
  });

  return prepared;
}

function getPriorityLabel(pos: AggregatedPositionForSku, rank: number): string {
  if (rank === 1) {
    return pos.earliestExpiry ? 'PRIORIDAD #1 (FEFO)' : 'PRIORIDAD #1 (FIFO)';
  }
  return `#${rank} Respaldo`;
}

/**
 * Construye las filas de TODAS las posiciones respetando estrictamente la prioridad de la app:
 * - Primero productos "Estaban en falta", luego el resto en el orden exacto de la app.
 * - Para cada código SIEMPRE aparece primero su posición PRIORIDAD #1 (FEFO/FIFO),
 *   seguida inmediatamente por sus respaldos #2, #3... en orden estricto compareFefoFifo.
 */
export function buildReplenishmentExcelRows(
  products: ReplenishmentExportProductGroup[]
): ReplenishmentExcelRow[] {
  const orderedProducts = sortProductsByAppPriority(products);
  const rows: ReplenishmentExcelRow[] = [];
  let orderCounter = 1;

  for (const { product, orderedPositions } of orderedProducts) {
    const estado = product.isRestockAlert ? 'EN FALTA · Reponer' : 'Normal';

    orderedPositions.forEach((pos, idx) => {
      const rank = idx + 1;
      rows.push({
        Orden: orderCounter++,
        Estado: estado,
        Prioridad: getPriorityLabel(pos, rank),
        Posición: pos.posicionDisplay,
        Nivel: pos.nivelLabel,
        Código: String(pos.codigo),
        Descripción: pos.descripcion,
        Cantidad: pos.cantidad,
        'Fecha Ingreso': pos.earliestIngreso,
        Vencimiento: pos.earliestExpiry,
      });
    });
  }

  return rows;
}

/**
 * Construye una vista limpia con ÚNICAMENTE la posición PRIORIDAD #1 (FEFO/FIFO)
 * de cada producto, respetando exactamente la prioridad de la app.
 */
export function buildPrimaryOnlyExcelRows(
  products: ReplenishmentExportProductGroup[]
): ReplenishmentExcelRow[] {
  const orderedProducts = sortProductsByAppPriority(products);
  const rows: ReplenishmentExcelRow[] = [];

  orderedProducts.forEach(({ product, orderedPositions }, idx) => {
    const primary = orderedPositions[0];
    if (!primary) return;

    const backupPositions = orderedPositions.slice(1);
    const backupUnits = backupPositions.reduce((sum, b) => sum + b.cantidad, 0);
    const respaldosText =
      backupPositions.length > 0
        ? `${backupPositions.length} ${
            backupPositions.length === 1 ? 'posición más' : 'posiciones más'
          } (+${backupUnits.toLocaleString('es-AR')} u.)`
        : 'Única posición';

    rows.push({
      Orden: idx + 1,
      Estado: product.isRestockAlert ? 'EN FALTA · Reponer' : 'Normal',
      Prioridad: getPriorityLabel(primary, 1),
      Posición: primary.posicionDisplay,
      Nivel: primary.nivelLabel,
      Código: String(primary.codigo),
      Descripción: primary.descripcion,
      Cantidad: primary.cantidad,
      'Fecha Ingreso': primary.earliestIngreso,
      Vencimiento: primary.earliestExpiry,
      Respaldos: respaldosText,
    });
  });

  return rows;
}

function buildStyledSheet(
  rows: ReplenishmentExcelRow[],
  headers: ReadonlyArray<keyof ReplenishmentExcelRow>
): XLSX.WorkSheet {
  const ws = XLSX.utils.json_to_sheet(rows, { header: [...headers] });
  const codeColIdx = headers.indexOf('Código');

  // Forzar columna "Código" estrictamente como formato TEXTO para que Excel no convierta EAN a notación científica
  if (codeColIdx >= 0) {
    for (let r = 1; r <= rows.length; r++) {
      const cellRef = XLSX.utils.encode_cell({ r, c: codeColIdx });
      const cell = ws[cellRef];
      if (cell) {
        cell.t = 's';
        cell.v = String(cell.v ?? '');
        cell.z = '@';
      }
    }
  }

  ws['!cols'] = headers.map((key) => {
    const maxLen = Math.max(
      String(key).length,
      ...rows.slice(0, 500).map((r) => String(r[key] ?? '').length)
    );
    return { wch: Math.min(Math.max(maxLen + 2, 10), 48) };
  });

  if (rows.length > 0) {
    const lastCol = XLSX.utils.encode_col(headers.length - 1);
    ws['!autofilter'] = { ref: `A1:${lastCol}${rows.length + 1}` };
  }

  return ws;
}

export function exportReplenishmentExcel(
  products: ReplenishmentExportProductGroup[],
  filters: ReplenishmentExportFilters
): {
  rowsCount: number;
  primaryRowsCount: number;
  totalUnits: number;
  fileName: string;
  hasPriorityColumn: boolean;
} {
  const primaryRows = buildPrimaryOnlyExcelRows(products);
  const allRows = buildReplenishmentExcelRows(products);
  const totalUnits = allRows.reduce((sum, r) => sum + r.Cantidad, 0);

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

  const primaryHeaders: ReadonlyArray<keyof ReplenishmentExcelRow> = [
    'Orden',
    'Estado',
    'Prioridad',
    'Posición',
    'Nivel',
    'Código',
    'Descripción',
    'Cantidad',
    'Fecha Ingreso',
    'Vencimiento',
    'Respaldos',
  ];

  const allHeaders: ReadonlyArray<keyof ReplenishmentExcelRow> = [
    'Orden',
    'Estado',
    'Prioridad',
    'Posición',
    'Nivel',
    'Código',
    'Descripción',
    'Cantidad',
    'Fecha Ingreso',
    'Vencimiento',
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, buildStyledSheet(primaryRows, primaryHeaders), 'Prioridad #1');
  XLSX.utils.book_append_sheet(wb, buildStyledSheet(allRows, allHeaders), 'Todas las Posiciones');
  XLSX.writeFile(wb, fileName);

  return {
    rowsCount: allRows.length,
    primaryRowsCount: primaryRows.length,
    totalUnits,
    fileName,
    hasPriorityColumn: true,
  };
}
