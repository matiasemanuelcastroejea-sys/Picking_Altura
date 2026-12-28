import * as XLSX from 'xlsx';
import type { InventoryItem, PositionCatalogSlot } from '../types';
import { formatDateISO, formatTimestamp } from './fifo';
import { inferFallbackNivelFromPosition, parseNivelValue } from './warehouseRules';

export const CSV_HEADERS = [
  'ID',
  'Ubicación',
  'Posicion',
  'Código',
  'Descripción',
  'Fecha de Ingreso',
  'Última Actualizacion',
  'Stock Actual',
  'Fecha de Vencimiento',
  'RUBRO',
  'SUB RUBRO',
  'MARCA',
  'SUBMARCA',
  'Alerta',
  'Motivo Alerta',
  'Fecha Alerta',
  'Unidades por Bulto',
  'Nivel',
] as const;

export interface ArticleCatalogEntry {
  codigo: string;
  descripcion?: string;
  unidadesPorBulto?: number;
  RUBRO?: string;
  'SUB RUBRO'?: string;
  MARCA?: string;
  SUBMARCA?: string;
}

export type ParsedImportResult =
  | {
      mode: 'inventory';
      items: InventoryItem[];
      catalogMatchedCodes: number;
      catalogSheetName?: string;
      positionCatalog?: PositionCatalogSlot[];
    }
  | {
      mode: 'catalog';
      catalog: Map<string, ArticleCatalogEntry>;
      sheetName?: string;
    };

/**
 * Parser RFC 4180 robusto: soporta comillas escapadas (""), comas dentro de celdas,
 * y saltos de línea CRLF, LF o CR.
 */
function parseCsvMatrix(text: string): string[][] {
  const cleanText = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];

    if (inQuotes) {
      if (ch === '"') {
        if (cleanText[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (cleanText[i + 1] === '\n') {
        i++;
      }
      row.push(cell);
      if (row.some((c) => c.trim() !== '')) {
        rows.push(row);
      }
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      if (row.some((c) => c.trim() !== '')) {
        rows.push(row);
      }
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.trim() !== '')) {
      rows.push(row);
    }
  }

  return rows;
}

function normalizeDateOnly(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'number' && raw > 20000 && raw < 80000) {
    const parsed = XLSX.SSF.parse_date_code(raw);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
    }
  }
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '#N/A' || trimmed === '-') return '';

  const isoMatch = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const y = isoMatch[1];
    const m = isoMatch[2].padStart(2, '0');
    const d = isoMatch[3].padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  const slashMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (slashMatch) {
    const p1 = Number(slashMatch[1]);
    const p2 = Number(slashMatch[2]);
    let y = Number(slashMatch[3]);
    if (y < 100) y += 2000;

    // Formato argentino DD/MM/YYYY por defecto; solo invertir si p2 > 12 (MM/DD/YYYY)
    let day = p1;
    let month = p2;
    if (p2 > 12 && p1 <= 12) {
      month = p1;
      day = p2;
    }
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }

  return trimmed;
}

function normalizeDateTime(raw: unknown): string {
  if (raw === null || raw === undefined) return formatTimestamp();
  if (typeof raw === 'number' && raw > 20000 && raw < 80000) {
    const parsed = XLSX.SSF.parse_date_code(raw);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      const hh = String(parsed.H ?? 0).padStart(2, '0');
      const mm = String(parsed.M ?? 0).padStart(2, '0');
      const ss = String(Math.floor(parsed.S ?? 0)).padStart(2, '0');
      return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')} ${hh}:${mm}:${ss}`;
    }
  }

  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '#N/A' || trimmed === '-') return formatTimestamp();

  const isoFull = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (isoFull) {
    const [, y, m, d, hh, mm, ss = '00'] = isoFull;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')} ${hh.padStart(2, '0')}:${mm}:${ss.padStart(2, '0')}`;
  }

  const slashFull = trimmed.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/
  );
  if (slashFull) {
    const p1 = Number(slashFull[1]);
    const p2 = Number(slashFull[2]);
    let y = Number(slashFull[3]);
    if (y < 100) y += 2000;

    // Formato argentino DD/MM/YYYY por defecto; solo invertir si p2 > 12 (MM/DD/YYYY)
    let day = p1;
    let month = p2;
    if (p2 > 12 && p1 <= 12) {
      month = p1;
      day = p2;
    }

    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const hh = String(Number(slashFull[4] ?? 0)).padStart(2, '0');
      const mm = (slashFull[5] ?? '00').padStart(2, '0');
      const ss = (slashFull[6] ?? '00').padStart(2, '0');

      return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')} ${hh}:${mm}:${ss}`;
    }
  }

  return trimmed;
}

function parseNonNegativeInt(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
  }
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed === '#N/A' || trimmed === '-') return 0;
  // Formato argentino con decimales en cero (ej: "12,00" o "12.00")
  if (/^\d+[.,]0+$/.test(trimmed)) {
    const n = Number.parseInt(trimmed.split(/[.,]/)[0], 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  const cleaned = trimmed.replace(/[.,](?=\d{3}\b)/g, '').replace(/\s+/g, '');
  const num = Number.parseInt(cleaned, 10);
  if (Number.isNaN(num) || num < 0) return 0;
  return num;
}

/**
 * Parsea de forma robusta "Unidades por Bulto" (Columna G de Artículos):
 * soporta enteros, decimales argentinos ("12,00", "24.0"), y etiquetas ("x12", "12 u.", "12 unid").
 */
export function parseUxbValue(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  }
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '#N/A' || trimmed === '-') return 0;

  // Entero o decimal simple con coma o punto (ej: "12", "12,00", "24.0")
  const simpleDecimal = trimmed.match(/^(\d+)(?:[.,](\d{1,2}))?$/);
  if (simpleDecimal) {
    const num = Number(trimmed.replace(',', '.'));
    return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
  }

  // Formato con prefijo/sufijo (ej: "x12", "X 24", "12 u.", "12 unid", "12/bulto")
  const embedded = trimmed.match(/^(?:x\s*)?(\d+)(?:[.,]0+)?(?:\s*(?:u|un|unid|unidades|b|bto|bulto|bultos|p|pack|caja|cajas|\/.*)\.?)?$/i);
  if (embedded) {
    const num = Number.parseInt(embedded[1], 10);
    return Number.isFinite(num) && num > 0 ? num : 0;
  }

  return parseNonNegativeInt(trimmed);
}

export function cleanBarcodeValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.trunc(raw).toString() : '';
  }
  const str = String(raw).trim();
  if (/^\d+[.,]\d+e\+\d+$/i.test(str)) {
    const n = Number(str.replace(',', '.'));
    if (Number.isFinite(n)) return Math.round(n).toString();
  }
  if (/^\d+[.,]0+$/.test(str)) {
    return str.split(/[.,]/)[0];
  }
  return str;
}

export function normalizeBarcodeLookupKey(code: string): string {
  const cleaned = cleanBarcodeValue(code).replace(/\s+/g, '');
  if (!cleaned) return '';
  if (/^\d+$/.test(cleaned)) {
    return cleaned.replace(/^0+(?=\d)/, '');
  }
  return cleaned.toUpperCase();
}

export function lookupArticleCatalogEntry(
  catalog: Map<string, ArticleCatalogEntry> | undefined,
  codigo: string
): ArticleCatalogEntry | undefined {
  if (!catalog || catalog.size === 0) return undefined;
  const clean = cleanBarcodeValue(codigo);
  if (!clean) return undefined;
  const exact = catalog.get(clean);
  if (exact) return exact;
  const norm = normalizeBarcodeLookupKey(clean);
  if (!norm) return undefined;
  for (const [k, entry] of catalog.entries()) {
    if (normalizeBarcodeLookupKey(k) === norm) {
      return entry;
    }
  }
  return undefined;
}

function cleanTaxonomyValue(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s || s === '#N/A' || s === '-' || s.toUpperCase() === 'N/A') return '';
  return s.toUpperCase();
}

export function normalizeHeaderKey(h: unknown): string {
  return String(h ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[._/\-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

const UXB_HEADER_CANDIDATES = [
  'unidades por bulto',
  'unidad por bulto',
  'unidades x bulto',
  'unidad x bulto',
  'unid por bulto',
  'unid x bulto',
  'un por bulto',
  'un x bulto',
  'unid por bto',
  'unid x bto',
  'unidades por bto',
  'u x bto',
  'cant por bulto',
  'cantidad por bulto',
  'cant x bulto',
  'uxb',
  'u x b',
  'u b',
  'u x bulto',
  'u por bulto',
  'unid bulto',
  'unidades bulto',
  'unidades por caja',
  'unid por caja',
  'por bulto',
  'x bulto',
  'bulto',
  'bultos',
  'bto',
  'pack',
  'caja',
];

const ARTICLES_EXTRA_UXB_CANDIDATES = ['unidades', 'unidad', 'cant bulto', 'cantidad'];

export function findUxbColumnIndex(headerRow: string[], isArticlesSheet = false): number {
  for (const candidate of UXB_HEADER_CANDIDATES) {
    const idx = headerRow.indexOf(candidate);
    if (idx !== -1) return idx;
  }
  const fuzzy = headerRow.findIndex(
    (h) =>
      h.includes('bulto') ||
      h.includes('uxb') ||
      (h.includes('bto') && (h.includes('unid') || h.includes('u ') || h.includes('x') || h.includes('por')))
  );
  if (fuzzy !== -1) return fuzzy;

  if (isArticlesSheet) {
    for (const candidate of ARTICLES_EXTRA_UXB_CANDIDATES) {
      const idx = headerRow.indexOf(candidate);
      if (idx !== -1) return idx;
    }
  }
  return -1;
}

/**
 * Detecta la columna de Unidades por Bulto en la hoja Artículos:
 * 1) Busca por nombre de encabezado (incluyendo variantes cortas)
 * 2) Si no coincide por nombre, inspecciona la Columna G (índice 6), donde está prefijada en Artículos.
 */
export function detectArticlesUxbColumnIndex(
  matrix: unknown[][],
  headerRow: string[],
  excludeIndices: number[] = []
): number {
  const byHeader = findUxbColumnIndex(headerRow, true);
  if (byHeader !== -1 && !excludeIndices.includes(byHeader)) {
    return byHeader;
  }

  // Respaldo explícito a Columna G (índice 6) en la hoja Artículos
  const COL_G_INDEX = 6;
  if (!excludeIndices.includes(COL_G_INDEX)) {
    let nonEmptySamples = 0;
    let positiveNumericSamples = 0;
    const maxSampleRows = Math.min(matrix.length, 80);
    for (let r = 1; r < maxSampleRows; r++) {
      const cell = matrix[r]?.[COL_G_INDEX];
      const str = String(cell ?? '').trim();
      if (!str || str === '#N/A' || str === '-') continue;
      nonEmptySamples++;
      const parsed = parseUxbValue(cell);
      if (parsed > 0 && parsed <= 10000) {
        positiveNumericSamples++;
      }
    }
    if (positiveNumericSamples > 0 && positiveNumericSamples / Math.max(1, nonEmptySamples) >= 0.4) {
      return COL_G_INDEX;
    }
  }

  return -1;
}

export function findColExact(headerRow: string[], candidates: string[], fallbackIndex: number): number {
  for (const candidate of candidates) {
    const idx = headerRow.indexOf(candidate);
    if (idx !== -1) return idx;
  }
  return fallbackIndex;
}

export interface ParsedSheetMatrixResult {
  items: InventoryItem[];
  rawHeaders: string[];
  usesSlashDates: boolean;
}

export function parseInventoryMatrixWithRows(
  matrix: unknown[][],
  includeSheetRowNumbers = false
): ParsedSheetMatrixResult {
  if (matrix.length === 0) {
    return { items: [], rawHeaders: [], usesSlashDates: true };
  }

  const rawHeaders = (matrix[0] ?? []).map((h) => String(h ?? '').trim());
  if (matrix.length < 2) {
    return { items: [], rawHeaders, usesSlashDates: true };
  }

  const headerRow = rawHeaders.map(normalizeHeaderKey);
  const findCol = (candidates: string[], fallbackIndex: number): number =>
    findColExact(headerRow, candidates, fallbackIndex);

  const idxId = findCol(['id'], 0);
  const idxUbic = findCol(['ubicacion'], 1);
  const idxPos = findCol(['posicion'], 2);
  const idxCod = findCol(['codigo', 'cod', 'ean', 'codigo de barras', 'barcode', 'sku'], 3);
  const idxDesc = findCol(['descripcion', 'producto', 'articulo'], 4);
  const idxIng = findCol(['fecha de ingreso', 'fecha ingreso', 'ingreso'], 5);
  const idxAct = findCol(['ultima actualizacion', 'actualizacion'], 6);
  const idxStock = findCol(['stock actual', 'stock', 'cantidad'], 7);
  const idxVenc = findCol(['fecha de vencimiento', 'fecha vencimiento', 'vencimiento'], -1);
  const idxRubro = findCol(['rubro'], -1);
  const idxSubRubro = findCol(['sub rubro', 'subrubro'], -1);
  const idxMarca = findCol(['marca'], -1);
  const idxSubMarca = findCol(['submarca', 'sub marca'], -1);
  const idxAlerta = findCol(['alerta', 'alerta activa'], -1);
  const idxAlertaMotivo = findCol(['motivo alerta', 'alerta motivo'], -1);
  const idxAlertaFecha = findCol(['fecha alerta', 'alerta fecha'], -1);
  const idxUxb = findUxbColumnIndex(headerRow);
  const idxNivel = findCol(['nivel', 'nivel posicion', 'nivel de posicion', 'altura', 'level'], -1);

  const seenIds = new Set<string>();
  const items: InventoryItem[] = [];
  const todayISO = formatDateISO();
  let slashDateSamples = 0;
  let isoDateSamples = 0;

  for (let i = 1; i < matrix.length; i++) {
    const cols = matrix[i];
    if (!cols || cols.length < 3) continue;

    const ubicacionRaw = String(cols[idxUbic] ?? '').trim();
    const posicionRaw = String(cols[idxPos] ?? '').trim();
    const codigo = cleanBarcodeValue(cols[idxCod]);
    const descripcion = String(cols[idxDesc] ?? '').trim();

    if (!ubicacionRaw && !posicionRaw && !codigo && !descripcion) continue;

    const rawIngStr = String(cols[idxIng] ?? '').trim();
    if (/^\d{1,2}\/\d{1,2}\/\d{2,4}/.test(rawIngStr)) slashDateSamples++;
    else if (/^\d{4}-\d{1,2}-\d{1,2}/.test(rawIngStr)) isoDateSamples++;

    const rawId = String(cols[idxId] ?? '').trim().replace(/,/g, '');
    let uniqueId = rawId || `row-${i + 1}`;
    if (seenIds.has(uniqueId)) {
      let suffix = 2;
      while (seenIds.has(`${uniqueId}-${suffix}`)) {
        suffix++;
      }
      uniqueId = `${uniqueId}-${suffix}`;
    }
    seenIds.add(uniqueId);

    const ubicacion = !ubicacionRaw || ubicacionRaw === '#N/A' ? 'SIN UBICACION' : ubicacionRaw.toUpperCase();
    const posicion = posicionRaw.toUpperCase() || 'SIN POSICION';
    const fechaIngreso = normalizeDateOnly(cols[idxIng]) || todayISO;
    const fechaVencimiento = idxVenc !== -1 ? normalizeDateOnly(cols[idxVenc]) : '';
    const ultimaActualizacion = normalizeDateTime(cols[idxAct]);
    const stockActual = parseNonNegativeInt(cols[idxStock]);

    const rubro = idxRubro !== -1 ? cleanTaxonomyValue(cols[idxRubro]) : '';
    const subRubro = idxSubRubro !== -1 ? cleanTaxonomyValue(cols[idxSubRubro]) : '';
    const marca = idxMarca !== -1 ? cleanTaxonomyValue(cols[idxMarca]) : '';
    const subMarca = idxSubMarca !== -1 ? cleanTaxonomyValue(cols[idxSubMarca]) : '';
    const rawAlerta = idxAlerta !== -1 ? String(cols[idxAlerta] ?? '').trim().toUpperCase() : '';
    const alertaActiva = rawAlerta === 'SI' || rawAlerta === 'SÍ' || rawAlerta === 'TRUE' || rawAlerta === '1';
    const alertaMotivo = idxAlertaMotivo !== -1 ? String(cols[idxAlertaMotivo] ?? '').trim() : '';
    const alertaFecha = idxAlertaFecha !== -1 ? String(cols[idxAlertaFecha] ?? '').trim() : '';
    const unidadesPorBulto = idxUxb !== -1 ? parseUxbValue(cols[idxUxb]) : 0;
    const explicitNivel = idxNivel !== -1 ? parseNivelValue(cols[idxNivel]) : null;
    const nivel = explicitNivel !== null ? explicitNivel : inferFallbackNivelFromPosition(posicion);

    items.push({
      id: uniqueId,
      Ubicación: ubicacion,
      Posicion: posicion,
      Código: codigo,
      Descripción: descripcion,
      'Fecha de Ingreso': fechaIngreso,
      'Fecha de Vencimiento': fechaVencimiento,
      'Última Actualizacion': ultimaActualizacion,
      'Stock Actual': stockActual,
      RUBRO: rubro,
      'SUB RUBRO': subRubro,
      MARCA: marca,
      SUBMARCA: subMarca,
      alertaActiva,
      alertaMotivo,
      alertaFecha,
      unidadesPorBulto,
      ...(nivel !== null ? { nivel } : {}),
      ...(includeSheetRowNumbers ? { sheetRowNumber: i + 1 } : {}),
    });
  }

  // Propagar Nivel conocido entre registros de la misma Ubicación + Posición
  const nivelBySlot = new Map<string, number>();
  for (const item of items) {
    if (item.nivel !== null && item.nivel !== undefined) {
      const slotKey = `${item.Ubicación.trim().toUpperCase()}||${item.Posicion.trim().toUpperCase()}`;
      if (!nivelBySlot.has(slotKey)) {
        nivelBySlot.set(slotKey, item.nivel);
      }
    }
  }
  if (nivelBySlot.size > 0) {
    for (const item of items) {
      if (item.nivel === null || item.nivel === undefined) {
        const slotKey = `${item.Ubicación.trim().toUpperCase()}||${item.Posicion.trim().toUpperCase()}`;
        const found = nivelBySlot.get(slotKey);
        if (found !== undefined) {
          item.nivel = found;
        }
      }
    }
  }

  // Propagar RUBRO, SUB RUBRO, MARCA, SUBMARCA y unidadesPorBulto entre todas las posiciones del mismo Código
  const taxonomyByCode = new Map<
    string,
    { RUBRO: string; 'SUB RUBRO': string; MARCA: string; SUBMARCA: string; unidadesPorBulto: number }
  >();

  for (const item of items) {
    const code = item.Código.trim();
    if (!code || code === 'NO DISPONIBLE' || code === 'ADMIN') continue;
    const itemUxb = item.unidadesPorBulto ?? 0;
    if (!item.RUBRO && !item['SUB RUBRO'] && !item.MARCA && !item.SUBMARCA && itemUxb <= 0) continue;

    const existing = taxonomyByCode.get(code);
    if (!existing) {
      taxonomyByCode.set(code, {
        RUBRO: item.RUBRO,
        'SUB RUBRO': item['SUB RUBRO'],
        MARCA: item.MARCA,
        SUBMARCA: item.SUBMARCA,
        unidadesPorBulto: itemUxb,
      });
    } else {
      if (!existing.RUBRO && item.RUBRO) existing.RUBRO = item.RUBRO;
      if (!existing['SUB RUBRO'] && item['SUB RUBRO']) existing['SUB RUBRO'] = item['SUB RUBRO'];
      if (!existing.MARCA && item.MARCA) existing.MARCA = item.MARCA;
      if (!existing.SUBMARCA && item.SUBMARCA) existing.SUBMARCA = item.SUBMARCA;
      if (existing.unidadesPorBulto <= 0 && itemUxb > 0) existing.unidadesPorBulto = itemUxb;
    }
  }

  if (taxonomyByCode.size > 0) {
    for (const item of items) {
      const code = item.Código.trim();
      const tax = taxonomyByCode.get(code);
      if (!tax) continue;
      if (!item.RUBRO && tax.RUBRO) item.RUBRO = tax.RUBRO;
      if (!item['SUB RUBRO'] && tax['SUB RUBRO']) item['SUB RUBRO'] = tax['SUB RUBRO'];
      if (!item.MARCA && tax.MARCA) item.MARCA = tax.MARCA;
      if (!item.SUBMARCA && tax.SUBMARCA) item.SUBMARCA = tax.SUBMARCA;
      if ((!item.unidadesPorBulto || item.unidadesPorBulto <= 0) && tax.unidadesPorBulto > 0) {
        item.unidadesPorBulto = tax.unidadesPorBulto;
      }
    }
  }

  const usesSlashDates = slashDateSamples >= isoDateSamples;
  return { items, rawHeaders, usesSlashDates };
}

function parseInventoryMatrix(matrix: unknown[][]): InventoryItem[] {
  return parseInventoryMatrixWithRows(matrix, false).items;
}

export function isInventoryMatrix(matrix: unknown[][]): boolean {
  if (matrix.length < 2) return false;
  const headerRow = matrix[0].map(normalizeHeaderKey);
  const hasPos = findColExact(headerRow, ['posicion'], -1) !== -1;
  const hasStock = findColExact(headerRow, ['stock actual', 'stock'], -1) !== -1;
  const hasUbic = findColExact(headerRow, ['ubicacion'], -1) !== -1;
  return hasPos || (hasStock && hasUbic);
}

export function isCatalogOnlyMatrix(matrix: unknown[][]): boolean {
  if (matrix.length < 2) return false;
  if (isInventoryMatrix(matrix)) return false;
  const headerRow = matrix[0].map(normalizeHeaderKey);
  const hasCode =
    findColExact(headerRow, ['codigo', 'cod', 'ean', 'codigo de barras', 'barcode', 'sku'], -1) !== -1;
  if (!hasCode) return false;
  const hasUxb = findUxbColumnIndex(headerRow) !== -1;
  const hasTax =
    findColExact(headerRow, ['rubro', 'sub rubro', 'subrubro', 'marca', 'submarca', 'sub marca'], -1) !== -1;
  return hasUxb || hasTax;
}

export function extractArticleCatalogFromMatrix(matrix: unknown[][]): Map<string, ArticleCatalogEntry> {
  const catalog = new Map<string, ArticleCatalogEntry>();
  if (matrix.length < 2) return catalog;

  const headerRow = matrix[0].map(normalizeHeaderKey);
  const idxCod = findColExact(
    headerRow,
    ['codigo', 'cod', 'ean', 'codigo de barras', 'barcode', 'sku'],
    -1
  );
  if (idxCod === -1) return catalog;

  const idxDesc = findColExact(headerRow, ['descripcion', 'producto', 'articulo', 'nombre'], -1);
  const idxRubro = findColExact(headerRow, ['rubro'], -1);
  const idxSubRubro = findColExact(headerRow, ['sub rubro', 'subrubro'], -1);
  const idxMarca = findColExact(headerRow, ['marca'], -1);
  const idxSubMarca = findColExact(headerRow, ['submarca', 'sub marca'], -1);
  const idxUxb = detectArticlesUxbColumnIndex(
    matrix,
    headerRow,
    [idxCod, idxDesc, idxRubro, idxSubRubro, idxMarca, idxSubMarca].filter((i) => i !== -1)
  );

  if (idxUxb === -1 && idxRubro === -1 && idxSubRubro === -1 && idxMarca === -1 && idxSubMarca === -1) {
    return catalog;
  }

  for (let i = 1; i < matrix.length; i++) {
    const cols = matrix[i];
    if (!cols) continue;
    const codigo = cleanBarcodeValue(cols[idxCod]);
    if (!codigo || codigo === 'NO DISPONIBLE' || codigo === 'ADMIN') continue;

    const uxb = idxUxb !== -1 ? parseUxbValue(cols[idxUxb]) : 0;
    const descripcion = idxDesc !== -1 ? String(cols[idxDesc] ?? '').trim() : '';
    const rubro = idxRubro !== -1 ? cleanTaxonomyValue(cols[idxRubro]) : '';
    const subRubro = idxSubRubro !== -1 ? cleanTaxonomyValue(cols[idxSubRubro]) : '';
    const marca = idxMarca !== -1 ? cleanTaxonomyValue(cols[idxMarca]) : '';
    const subMarca = idxSubMarca !== -1 ? cleanTaxonomyValue(cols[idxSubMarca]) : '';

    if (uxb <= 0 && !rubro && !subRubro && !marca && !subMarca && !descripcion) continue;

    const prev = catalog.get(codigo);
    if (!prev) {
      catalog.set(codigo, {
        codigo,
        descripcion: descripcion || undefined,
        unidadesPorBulto: uxb > 0 ? uxb : undefined,
        RUBRO: rubro || undefined,
        'SUB RUBRO': subRubro || undefined,
        MARCA: marca || undefined,
        SUBMARCA: subMarca || undefined,
      });
    } else {
      if (uxb > 0) prev.unidadesPorBulto = uxb;
      if (descripcion && !prev.descripcion) prev.descripcion = descripcion;
      if (rubro) prev.RUBRO = rubro;
      if (subRubro) prev['SUB RUBRO'] = subRubro;
      if (marca) prev.MARCA = marca;
      if (subMarca) prev.SUBMARCA = subMarca;
    }
  }

  return catalog;
}

export function applyArticleCatalogToInventory(
  existing: InventoryItem[],
  catalog: Map<string, ArticleCatalogEntry>
): {
  items: InventoryItem[];
  changedItems: InventoryItem[];
  matchedCodes: number;
  updatedRows: number;
} {
  if (catalog.size === 0 || existing.length === 0) {
    return { items: existing, changedItems: [], matchedCodes: 0, updatedRows: 0 };
  }

  // Mapa auxiliar por código normalizado (para tolerar ceros a la izquierda o sufijo .0)
  const normalizedCatalog = new Map<string, ArticleCatalogEntry>();
  for (const [k, v] of catalog.entries()) {
    const norm = normalizeBarcodeLookupKey(k);
    if (norm && !normalizedCatalog.has(norm)) {
      normalizedCatalog.set(norm, v);
    }
  }

  const matchedCodeSet = new Set<string>();
  const changedItems: InventoryItem[] = [];

  const nextItems = existing.map((item) => {
    const code = item.Código.trim();
    if (!code) return item;
    const entry = catalog.get(code) ?? normalizedCatalog.get(normalizeBarcodeLookupKey(code));
    if (!entry) return item;

    let changed = false;
    const updated: InventoryItem = { ...item };

    if (entry.unidadesPorBulto && entry.unidadesPorBulto > 0 && updated.unidadesPorBulto !== entry.unidadesPorBulto) {
      updated.unidadesPorBulto = entry.unidadesPorBulto;
      changed = true;
    }
    if (entry.RUBRO && updated.RUBRO !== entry.RUBRO) {
      updated.RUBRO = entry.RUBRO;
      changed = true;
    }
    if (entry['SUB RUBRO'] && updated['SUB RUBRO'] !== entry['SUB RUBRO']) {
      updated['SUB RUBRO'] = entry['SUB RUBRO'];
      changed = true;
    }
    if (entry.MARCA && updated.MARCA !== entry.MARCA) {
      updated.MARCA = entry.MARCA;
      changed = true;
    }
    if (entry.SUBMARCA && updated.SUBMARCA !== entry.SUBMARCA) {
      updated.SUBMARCA = entry.SUBMARCA;
      changed = true;
    }
    if (entry.descripcion && !updated.Descripción.trim()) {
      updated.Descripción = entry.descripcion;
      changed = true;
    }

    if (changed) {
      matchedCodeSet.add(code);
      changedItems.push(updated);
      return updated;
    }
    return item;
  });

  return {
    items: nextItems,
    changedItems,
    matchedCodes: matchedCodeSet.size,
    updatedRows: changedItems.length,
  };
}

/**
 * Extrae el catálogo maestro de posiciones y niveles desde una hoja secundaria
 * (ej. "Posiciones", "Ubicaciones", "Niveles", "Mapa") que contenga Posición + Nivel (0, 1, 2, 3).
 */
export function extractPositionCatalogFromMatrix(matrix: unknown[][]): PositionCatalogSlot[] {
  if (matrix.length < 2) return [];
  const headerRow = (matrix[0] ?? []).map(normalizeHeaderKey);
  const idxPos = findColExact(headerRow, ['posicion', 'pos', 'ubicacion posicion', 'slot'], -1);
  const idxNivel = findColExact(
    headerRow,
    ['nivel', 'nivel posicion', 'nivel de posicion', 'altura', 'level'],
    -1
  );
  if (idxPos === -1 || idxNivel === -1) return [];

  const idxUbic = findColExact(headerRow, ['ubicacion', 'pasillo', 'sector', 'zona', 'deposito'], -1);
  const deduped = new Map<string, PositionCatalogSlot>();

  for (let i = 1; i < matrix.length; i++) {
    const cols = matrix[i];
    if (!cols) continue;
    const pos = String(cols[idxPos] ?? '').trim().toUpperCase();
    if (!pos || pos === '#N/A' || pos === 'SIN POSICION') continue;
    const ubRaw = idxUbic !== -1 ? String(cols[idxUbic] ?? '').trim().toUpperCase() : '';
    const ub = ubRaw && ubRaw !== '#N/A' ? ubRaw : '';
    const explicitNivel = parseNivelValue(cols[idxNivel]);
    const nivel = explicitNivel !== null ? explicitNivel : inferFallbackNivelFromPosition(pos);
    if (nivel === null && !ub) continue;

    const key = `${ub}||${pos}`;
    deduped.set(key, {
      ubicacion: ub,
      posicion: pos,
      nivel,
    });
  }

  return Array.from(deduped.values());
}

/**
 * Aplica los niveles del catálogo de Posiciones a todos los registros de inventario.
 */
export function applyPositionCatalogToInventory(
  items: InventoryItem[],
  positionCatalog: PositionCatalogSlot[]
): { items: InventoryItem[]; matchedRows: number } {
  if (positionCatalog.length === 0 || items.length === 0) {
    return { items, matchedRows: 0 };
  }

  const byExactSlot = new Map<string, number>();
  const byPosOnly = new Map<string, number>();
  const posAmbiguous = new Set<string>();

  for (const slot of positionCatalog) {
    if (slot.nivel === null) continue;
    if (slot.ubicacion) {
      byExactSlot.set(`${slot.ubicacion}||${slot.posicion}`, slot.nivel);
    }
    const prev = byPosOnly.get(slot.posicion);
    if (prev === undefined) {
      byPosOnly.set(slot.posicion, slot.nivel);
    } else if (prev !== slot.nivel) {
      posAmbiguous.add(slot.posicion);
    }
  }

  let matchedRows = 0;
  const nextItems = items.map((item) => {
    const ub = item.Ubicación.trim().toUpperCase();
    const pos = item.Posicion.trim().toUpperCase();
    const exact = byExactSlot.get(`${ub}||${pos}`);
    const fallback = !posAmbiguous.has(pos) ? byPosOnly.get(pos) : undefined;
    const resolved = exact !== undefined ? exact : fallback;
    if (resolved !== undefined && item.nivel !== resolved) {
      matchedRows++;
      return { ...item, nivel: resolved };
    }
    return item;
  });

  return { items: nextItems, matchedRows };
}

export function parseInventoryCsv(csvText: string): InventoryItem[] {
  const matrix = parseCsvMatrix(csvText);
  return parseInventoryMatrix(matrix);
}

/**
 * Parsea un workbook de Excel (con soporte multi-hoja para combinar automáticamente la hoja
 * "Articulos" con "Unidades por Bulto" y taxonomía) o una matriz CSV.
 */
export function parseWorkbookImport(wb: XLSX.WorkBook): ParsedImportResult {
  const sheetMatrices: Array<{ name: string; matrix: unknown[][] }> = [];
  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name];
    if (!sheet) continue;
    const raw = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
    const cleaned = raw.filter(
      (row) => Array.isArray(row) && row.some((c) => String(c ?? '').trim() !== '')
    );
    if (cleaned.length >= 2) {
      sheetMatrices.push({ name, matrix: cleaned });
    }
  }

  if (sheetMatrices.length === 0) {
    return { mode: 'inventory', items: [], catalogMatchedCodes: 0 };
  }

  // Encontrar la hoja principal de inventario
  const inventorySheet =
    sheetMatrices.find((s) => isInventoryMatrix(s.matrix)) ??
    (sheetMatrices.every((s) => isCatalogOnlyMatrix(s.matrix)) ? null : sheetMatrices[0]);

  // Si el archivo solo contiene la hoja de Artículos (catálogo sin Posicion/Stock)
  if (!inventorySheet) {
    const mergedCatalog = new Map<string, ArticleCatalogEntry>();
    let firstCatalogName: string | undefined;
    for (const s of sheetMatrices) {
      const cat = extractArticleCatalogFromMatrix(s.matrix);
      if (cat.size > 0 && !firstCatalogName) firstCatalogName = s.name;
      for (const [k, v] of cat.entries()) {
        mergedCatalog.set(k, { ...(mergedCatalog.get(k) ?? { codigo: k }), ...v });
      }
    }
    return {
      mode: 'catalog',
      catalog: mergedCatalog,
      sheetName: firstCatalogName ?? sheetMatrices[0].name,
    };
  }

  const items = parseInventoryMatrix(inventorySheet.matrix);

  // Buscar hojas secundarias (como "Articulos") para cruzar Unidades por Bulto y Marca/Rubro
  const secondarySheets = sheetMatrices
    .filter((s) => s.name !== inventorySheet.name)
    .sort((a, b) => {
      const isArt = (n: string) => /art[ií]culo|cat[aá]logo|maestro|bulto|producto/i.test(n) ? 0 : 1;
      return isArt(a.name) - isArt(b.name);
    });

  const combinedCatalog = new Map<string, ArticleCatalogEntry>();
  const combinedPositionCatalog: PositionCatalogSlot[] = [];
  let catalogSheetName: string | undefined;

  for (const sec of secondarySheets) {
    const posSlots = extractPositionCatalogFromMatrix(sec.matrix);
    if (posSlots.length > 0) {
      combinedPositionCatalog.push(...posSlots);
    }
    const cat = extractArticleCatalogFromMatrix(sec.matrix);
    if (cat.size > 0) {
      if (!catalogSheetName) catalogSheetName = sec.name;
      for (const [code, entry] of cat.entries()) {
        const prev = combinedCatalog.get(code);
        if (!prev) {
          combinedCatalog.set(code, entry);
        } else {
          combinedCatalog.set(code, {
            codigo: code,
            descripcion: entry.descripcion ?? prev.descripcion,
            unidadesPorBulto: entry.unidadesPorBulto ?? prev.unidadesPorBulto,
            RUBRO: entry.RUBRO ?? prev.RUBRO,
            'SUB RUBRO': entry['SUB RUBRO'] ?? prev['SUB RUBRO'],
            MARCA: entry.MARCA ?? prev.MARCA,
            SUBMARCA: entry.SUBMARCA ?? prev.SUBMARCA,
          });
        }
      }
    }
  }

  let finalItems = items;
  let catalogMatchedCodes = 0;

  if (combinedCatalog.size > 0) {
    const applied = applyArticleCatalogToInventory(finalItems, combinedCatalog);
    finalItems = applied.items;
    catalogMatchedCodes = applied.matchedCodes;
  }

  if (combinedPositionCatalog.length > 0) {
    finalItems = applyPositionCatalogToInventory(finalItems, combinedPositionCatalog).items;
  }

  return {
    mode: 'inventory',
    items: finalItems,
    catalogMatchedCodes,
    catalogSheetName,
    positionCatalog: combinedPositionCatalog,
  };
}

export async function parseImportFile(file: File): Promise<ParsedImportResult> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const buffer = await file.arrayBuffer();
    const wb = XLSX.read(buffer, { type: 'array', raw: true });
    return parseWorkbookImport(wb);
  }

  const text = await file.text();
  const matrix = parseCsvMatrix(text);
  if (isCatalogOnlyMatrix(matrix)) {
    return {
      mode: 'catalog',
      catalog: extractArticleCatalogFromMatrix(matrix),
      sheetName: file.name,
    };
  }

  return {
    mode: 'inventory',
    items: parseInventoryMatrix(matrix),
    catalogMatchedCodes: 0,
  };
}

export async function parseInventoryFile(file: File): Promise<InventoryItem[]> {
  const result = await parseImportFile(file);
  return result.mode === 'inventory' ? result.items : [];
}

function escapeCsvCell(value: string | number): string {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeInventoryCsv(items: InventoryItem[]): string {
  const lines: string[] = [CSV_HEADERS.join(',')];
  for (const item of items) {
    lines.push(
      [
        escapeCsvCell(item.id),
        escapeCsvCell(item.Ubicación),
        escapeCsvCell(item.Posicion),
        escapeCsvCell(item.Código),
        escapeCsvCell(item.Descripción),
        escapeCsvCell(item['Fecha de Ingreso']),
        escapeCsvCell(item['Última Actualizacion']),
        escapeCsvCell(Math.max(0, Math.trunc(item['Stock Actual']))),
        escapeCsvCell(item['Fecha de Vencimiento']),
        escapeCsvCell(item.RUBRO ?? ''),
        escapeCsvCell(item['SUB RUBRO'] ?? ''),
        escapeCsvCell(item.MARCA ?? ''),
        escapeCsvCell(item.SUBMARCA ?? ''),
        escapeCsvCell(item.alertaActiva ? 'SI' : ''),
        escapeCsvCell(item.alertaMotivo ?? ''),
        escapeCsvCell(item.alertaFecha ?? ''),
        escapeCsvCell(item.unidadesPorBulto && item.unidadesPorBulto > 0 ? item.unidadesPorBulto : ''),
        escapeCsvCell(item.nivel !== null && item.nivel !== undefined ? item.nivel : ''),
      ].join(',')
    );
  }
  return '\uFEFF' + lines.join('\r\n');
}

export function downloadCsvFile(items: InventoryItem[], filenamePrefix = 'picking_de_altura_inventario'): void {
  const csvContent = serializeInventoryCsv(items);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = formatTimestamp().replace(/[: ]/g, '-');
  a.href = url;
  a.download = `${filenamePrefix}_${stamp}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Al importar una nueva base desde Drive/Excel (como Picking_Altura_2.7), conserva
 * alertas activas, fechas de vencimiento, Unidades por Bulto y clasificaciones
 * (Marca/Submarca/Rubro/Subrubro) ya cargadas localmente cuando el archivo entrante no las trae.
 */
export function mergePreservedAlertsAndExpiries(
  incoming: InventoryItem[],
  existing: InventoryItem[]
): { items: InventoryItem[]; preservedAlerts: number; preservedExpiries: number; preservedUxb: number } {
  if (existing.length === 0) {
    return { items: incoming, preservedAlerts: 0, preservedExpiries: 0, preservedUxb: 0 };
  }

  const byId = new Map<string, InventoryItem>();
  const byComposite = new Map<string, InventoryItem>();
  const taxonomyByCode = new Map<
    string,
    { RUBRO: string; 'SUB RUBRO': string; MARCA: string; SUBMARCA: string; unidadesPorBulto: number }
  >();

  const makeCompositeKey = (item: InventoryItem) =>
    `${item.Ubicación.trim().toUpperCase()}||${item.Posicion.trim().toUpperCase()}||${item.Código.trim()}||${item['Fecha de Ingreso'].trim()}`;

  for (const prev of existing) {
    const code = prev.Código.trim();
    const prevUxb = prev.unidadesPorBulto ?? 0;
    if (
      code &&
      code !== 'NO DISPONIBLE' &&
      code !== 'ADMIN' &&
      (prev.RUBRO || prev['SUB RUBRO'] || prev.MARCA || prev.SUBMARCA || prevUxb > 0)
    ) {
      const existingTax = taxonomyByCode.get(code);
      if (!existingTax) {
        taxonomyByCode.set(code, {
          RUBRO: prev.RUBRO ?? '',
          'SUB RUBRO': prev['SUB RUBRO'] ?? '',
          MARCA: prev.MARCA ?? '',
          SUBMARCA: prev.SUBMARCA ?? '',
          unidadesPorBulto: prevUxb,
        });
      } else {
        if (!existingTax.RUBRO && prev.RUBRO) existingTax.RUBRO = prev.RUBRO;
        if (!existingTax['SUB RUBRO'] && prev['SUB RUBRO']) existingTax['SUB RUBRO'] = prev['SUB RUBRO'];
        if (!existingTax.MARCA && prev.MARCA) existingTax.MARCA = prev.MARCA;
        if (!existingTax.SUBMARCA && prev.SUBMARCA) existingTax.SUBMARCA = prev.SUBMARCA;
        if (existingTax.unidadesPorBulto <= 0 && prevUxb > 0) existingTax.unidadesPorBulto = prevUxb;
      }
    }

    if (!prev.alertaActiva && !prev['Fecha de Vencimiento']) continue;
    byId.set(prev.id, prev);
    const comp = makeCompositeKey(prev);
    if (!byComposite.has(comp)) {
      byComposite.set(comp, prev);
    }
  }

  let preservedAlerts = 0;
  let preservedExpiries = 0;
  const preservedUxbCodes = new Set<string>();

  const merged = incoming.map((item) => {
    const candidateById = byId.get(item.id);
    const prev =
      candidateById &&
      candidateById.Código.trim() === item.Código.trim() &&
      candidateById.Posicion.trim().toUpperCase() === item.Posicion.trim().toUpperCase()
        ? candidateById
        : byComposite.get(makeCompositeKey(item));

    let next = item;

    const code = item.Código.trim();
    const tax = code ? taxonomyByCode.get(code) : undefined;
    if (
      tax &&
      (!item.RUBRO ||
        !item['SUB RUBRO'] ||
        !item.MARCA ||
        !item.SUBMARCA ||
        ((!item.unidadesPorBulto || item.unidadesPorBulto <= 0) && tax.unidadesPorBulto > 0))
    ) {
      const inheritedUxb =
        (!item.unidadesPorBulto || item.unidadesPorBulto <= 0) && tax.unidadesPorBulto > 0;
      if (inheritedUxb) {
        preservedUxbCodes.add(code);
      }
      next = {
        ...next,
        RUBRO: item.RUBRO || tax.RUBRO,
        'SUB RUBRO': item['SUB RUBRO'] || tax['SUB RUBRO'],
        MARCA: item.MARCA || tax.MARCA,
        SUBMARCA: item.SUBMARCA || tax.SUBMARCA,
        unidadesPorBulto: inheritedUxb ? tax.unidadesPorBulto : item.unidadesPorBulto ?? 0,
      };
    }

    if (!prev) return next;

    if (!next['Fecha de Vencimiento'] && prev['Fecha de Vencimiento']) {
      next = { ...next, 'Fecha de Vencimiento': prev['Fecha de Vencimiento'] };
      preservedExpiries++;
    }
    if (!next.alertaActiva && prev.alertaActiva) {
      next = {
        ...next,
        alertaActiva: true,
        alertaMotivo: prev.alertaMotivo || '',
        alertaFecha: prev.alertaFecha || '',
      };
      preservedAlerts++;
    }
    return next;
  });

  return {
    items: merged,
    preservedAlerts,
    preservedExpiries,
    preservedUxb: preservedUxbCodes.size,
  };
}
