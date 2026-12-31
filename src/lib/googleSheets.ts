import type {
  ActivityLogEntry,
  DailyCloseEntry,
  ExternalReplenisherRule,
  InventoryItem,
  LoweringLogEntry,
  MatIaUserProfile,
  PositionCatalogSlot,
  ScheduledReplenishment,
  UserDailyActivitySummary,
} from '../types';
import {
  applyArticleCatalogToInventory,
  applyPositionCatalogToInventory,
  cleanBarcodeValue,
  detectArticlesUxbColumnIndex,
  extractArticleCatalogFromMatrix,
  extractPositionCatalogFromMatrix,
  findColExact,
  findUxbColumnIndex,
  isInventoryMatrix,
  normalizeBarcodeLookupKey,
  normalizeHeaderKey,
  parseInventoryMatrixWithRows,
  type ArticleCatalogEntry,
} from './csv';
import {
  LOWERING_LOG_HEADERS,
  LOWERING_LOG_SHEET_TITLE,
  parseScheduleFromSheetMatrix,
  SCHEDULE_SHEET_TITLE,
  serializeScheduleToSheetRows,
} from './replenishmentSchedule';
import { ACTIVITY_LOG_HEADERS, ACTIVITY_LOG_SHEET_TITLE } from './activityLog';
import {
  buildUserDailyActivitySummary,
  DAILY_CLOSE_HEADERS,
  DAILY_CLOSE_SHEET_TITLE,
  parseMatIaUsersFromSheetMatrix,
  USERS_MATIA_HEADERS,
  USERS_MATIA_SHEET_TITLE,
} from './matIaProfiles';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';

export class GoogleAuthExpiredError extends Error {
  readonly isAuthExpired = true;
  constructor(message = 'Tu sesión de Google expiró. Volvé a iniciar sesión para continuar.') {
    super(message);
    this.name = 'GoogleAuthExpiredError';
  }
}

export function isGoogleAuthExpiredError(err: unknown): boolean {
  return (
    err instanceof GoogleAuthExpiredError ||
    Boolean((err as { isAuthExpired?: boolean } | null)?.isAuthExpired)
  );
}

export interface DriveSpreadsheetFile {
  id: string;
  name: string;
  modifiedTime?: string;
}

export interface SheetColumnMap {
  id: number;
  ubicacion: number;
  posicion: number;
  codigo: number;
  descripcion: number;
  fechaIngreso: number;
  ultimaActualizacion: number;
  stockActual: number;
  fechaVencimiento: number;
  rubro: number;
  subRubro: number;
  marca: number;
  subMarca: number;
  alerta: number;
  alertaMotivo: number;
  alertaFecha: number;
  uxb: number;
  nivel: number;
}

export interface ArticlesColumnMap {
  codigo: number;
  descripcion: number;
  uxb: number;
  rubro: number;
  subRubro: number;
  marca: number;
  subMarca: number;
}

export interface SheetConnectionMeta {
  spreadsheetId: string;
  spreadsheetTitle: string;
  spreadsheetUrl: string;
  mainSheetTitle: string;
  mainHeaders: string[];
  mainColMap: SheetColumnMap;
  usesSlashDates: boolean;
  nextMainRowNumber: number;
  articlesSheetTitle?: string;
  articlesHeaders?: string[];
  articlesColMap?: ArticlesColumnMap;
  articlesRowByCode: Map<string, number>;
  nextArticlesRowNumber: number;
  positionsSheetTitle?: string;
  scheduleSheetTitle?: string;
  loweringLogSheetTitle?: string;
  activityLogSheetTitle?: string;
  usersMatIaSheetTitle?: string;
  dailyCloseSheetTitle?: string;
  allSheetTitles: string[];
}

export type OptionalMainColumnKey =
  | 'fechaVencimiento'
  | 'rubro'
  | 'subRubro'
  | 'marca'
  | 'subMarca'
  | 'alerta'
  | 'alertaMotivo'
  | 'alertaFecha'
  | 'uxb';

const OPTIONAL_COLUMN_HEADERS: Record<OptionalMainColumnKey, string> = {
  fechaVencimiento: 'Fecha de Vencimiento',
  rubro: 'RUBRO',
  subRubro: 'SUB RUBRO',
  marca: 'MARCA',
  subMarca: 'SUBMARCA',
  alerta: 'Alerta',
  alertaMotivo: 'Motivo Alerta',
  alertaFecha: 'Fecha Alerta',
  uxb: 'Unidades por Bulto',
};

export function colIndexToA1(colIndex: number): string {
  let n = colIndex + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

export function formatSheetRange(sheetTitle: string, a1Range: string): string {
  const escaped = sheetTitle.replace(/'/g, "''");
  return `'${escaped}'!${a1Range}`;
}

export function parseUpdatedRangeStartRow(updatedRange?: string): number | undefined {
  if (!updatedRange) return undefined;
  const bangIdx = updatedRange.lastIndexOf('!');
  const cellPart = bangIdx >= 0 ? updatedRange.slice(bangIdx + 1) : updatedRange;
  const match = cellPart.match(/[A-Z]+(\d+)/i);
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : undefined;
}

export function formatDateForSheet(isoDate: string, usesSlashDates: boolean): string {
  const trimmed = isoDate.trim();
  if (!trimmed) return '';
  if (!usesSlashDates) return trimmed;
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return trimmed;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function formatDateTimeForSheet(isoDateTime: string, usesSlashDates: boolean): string {
  const trimmed = isoDateTime.trim();
  if (!trimmed) return '';
  if (!usesSlashDates) return trimmed;
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?$/);
  if (!match) return trimmed;
  const datePart = `${match[3]}/${match[2]}/${match[1]}`;
  return match[4] ? `${datePart} ${match[4]}` : datePart;
}

async function workspaceFetch<T>(url: string, token: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  if (res.status === 401) {
    throw new GoogleAuthExpiredError();
  }

  if (!res.ok) {
    let detail = `Error ${res.status}`;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body?.error?.message) {
        detail = body.error.message;
      }
    } catch {
      // Ignore JSON parse errors on error payload
    }
    if (res.status === 403) {
      throw new Error(
        `Sin permisos suficientes en Google Drive / Sheets (${detail}). Verificá tener acceso de edición en la planilla.`
      );
    }
    if (res.status === 404) {
      throw new Error('No se encontró la planilla seleccionada en tu Google Drive.');
    }
    throw new Error(`Error al comunicar con Google Sheets: ${detail}`);
  }

  if (res.status === 204) {
    return {} as T;
  }

  return (await res.json()) as T;
}

export async function listDriveSpreadsheets(token: string): Promise<DriveSpreadsheetFile[]> {
  const params = new URLSearchParams({
    q: "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false",
    fields: 'files(id,name,modifiedTime)',
    orderBy: 'modifiedTime desc',
    pageSize: '60',
  });
  const data = await workspaceFetch<{ files?: DriveSpreadsheetFile[] }>(
    `${DRIVE_API}/files?${params.toString()}`,
    token
  );
  return data.files ?? [];
}

export const PROJECT_SPREADSHEET_ID =
  import.meta.env.VITE_GOOGLE_SPREADSHEET_ID ||
  '19D1RyDKNT4mt1FtMUPmZCO9eBmUCMamHk7cl58Zne0M';

export function findPreferredSpreadsheet(
  files: DriveSpreadsheetFile[],
  savedId?: string | null
): DriveSpreadsheetFile | null {
  if (files.length === 0) return null;

  if (savedId) {
    const saved = files.find((f) => f.id === savedId);
    if (saved) return saved;
  }

  const projectSheet = files.find((f) => f.id === PROJECT_SPREADSHEET_ID);
  if (projectSheet) return projectSheet;

  const normalizeName = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[\s_-]+/g, ' ');

  const exact27 = files.find((f) => normalizeName(f.name) === 'picking altura 2.7');
  if (exact27) return exact27;

  const partial27 = files.find((f) => normalizeName(f.name).includes('picking altura 2.7'));
  if (partial27) return partial27;

  const partialPicking = files.find((f) => normalizeName(f.name).includes('picking altura'));
  if (partialPicking) return partialPicking;

  return null;
}

function buildMainColumnMap(rawHeaders: string[]): SheetColumnMap {
  const headerRow = rawHeaders.map(normalizeHeaderKey);
  const findCol = (candidates: string[], fallbackIndex: number) =>
    findColExact(headerRow, candidates, fallbackIndex);

  return {
    id: findCol(['id'], 0),
    ubicacion: findCol(['ubicacion'], 1),
    posicion: findCol(['posicion'], 2),
    codigo: findCol(['codigo', 'cod', 'ean', 'codigo de barras', 'barcode', 'sku'], 3),
    descripcion: findCol(['descripcion', 'producto', 'articulo'], 4),
    fechaIngreso: findCol(['fecha de ingreso', 'fecha ingreso', 'ingreso'], 5),
    ultimaActualizacion: findCol(['ultima actualizacion', 'actualizacion'], 6),
    stockActual: findCol(['stock actual', 'stock', 'cantidad'], 7),
    fechaVencimiento: findCol(['fecha de vencimiento', 'fecha vencimiento', 'vencimiento'], -1),
    rubro: findCol(['rubro'], -1),
    subRubro: findCol(['sub rubro', 'subrubro'], -1),
    marca: findCol(['marca'], -1),
    subMarca: findCol(['submarca', 'sub marca'], -1),
    alerta: findCol(['alerta', 'alerta activa'], -1),
    alertaMotivo: findCol(['motivo alerta', 'alerta motivo'], -1),
    alertaFecha: findCol(['fecha alerta', 'alerta fecha'], -1),
    uxb: findUxbColumnIndex(headerRow),
    nivel: findCol(['nivel', 'nivel posicion', 'nivel de posicion', 'altura', 'level'], -1),
  };
}

function buildArticlesColumnMap(rawHeaders: string[], values?: unknown[][]): ArticlesColumnMap {
  const headerRow = rawHeaders.map(normalizeHeaderKey);
  const codigo = findColExact(
    headerRow,
    ['codigo', 'cod', 'ean', 'codigo de barras', 'barcode', 'sku'],
    -1
  );
  const descripcion = findColExact(headerRow, ['descripcion', 'producto', 'articulo', 'nombre'], -1);
  const rubro = findColExact(headerRow, ['rubro'], -1);
  const subRubro = findColExact(headerRow, ['sub rubro', 'subrubro'], -1);
  const marca = findColExact(headerRow, ['marca'], -1);
  const subMarca = findColExact(headerRow, ['submarca', 'sub marca'], -1);
  const exclude = [codigo, descripcion, rubro, subRubro, marca, subMarca].filter((i) => i !== -1);
  const uxb = values
    ? detectArticlesUxbColumnIndex(values, headerRow, exclude)
    : findUxbColumnIndex(headerRow, true);
  return {
    codigo,
    descripcion,
    uxb,
    rubro,
    subRubro,
    marca,
    subMarca,
  };
}

interface SpreadsheetMetadataResponse {
  spreadsheetId: string;
  spreadsheetUrl?: string;
  properties?: { title?: string };
  sheets?: Array<{
    properties?: {
      sheetId?: number;
      title?: string;
      index?: number;
    };
  }>;
}

interface BatchGetValuesResponse {
  spreadsheetId: string;
  valueRanges?: Array<{
    range?: string;
    values?: string[][];
  }>;
}

export async function loadSpreadsheetData(
  token: string,
  spreadsheetId: string
): Promise<{
  items: InventoryItem[];
  meta: SheetConnectionMeta;
  catalogMatchedCodes: number;
  positionCatalog: PositionCatalogSlot[];
  articleCatalog: Map<string, ArticleCatalogEntry>;
  scheduledReplenishments: ScheduledReplenishment[];
  externalReplenisherRules: ExternalReplenisherRule[];
  matIaUsers: MatIaUserProfile[];
}> {
  const metaResp = await workspaceFetch<SpreadsheetMetadataResponse>(
    `${SHEETS_API}/${encodeURIComponent(spreadsheetId)}?fields=spreadsheetId,spreadsheetUrl,properties.title,sheets.properties(sheetId,title,index)`,
    token
  );

  const sheetTitles = (metaResp.sheets ?? [])
    .map((s) => s.properties?.title)
    .filter((t): t is string => Boolean(t));

  if (sheetTitles.length === 0) {
    throw new Error('La planilla no contiene ninguna hoja legible.');
  }

  const titlesToRead = sheetTitles.slice(0, 15);
  const rangesParam = titlesToRead
    .map((t) => `ranges=${encodeURIComponent(formatSheetRange(t, 'A1:AZ'))}`)
    .join('&');

  const batchResp = await workspaceFetch<BatchGetValuesResponse>(
    `${SHEETS_API}/${encodeURIComponent(spreadsheetId)}/values:batchGet?${rangesParam}&valueRenderOption=FORMATTED_VALUE`,
    token
  );

  const sheetsData = titlesToRead.map((title, idx) => ({
    title,
    values: batchResp.valueRanges?.[idx]?.values ?? [],
  }));

  const nonEmptySheets = sheetsData.filter((s) => s.values.length >= 1);
  if (nonEmptySheets.length === 0) {
    throw new Error('La planilla seleccionada está vacía.');
  }

  const mainSheet =
    nonEmptySheets.find((s) => isInventoryMatrix(s.values)) ?? nonEmptySheets[0];

  const parsedMain = parseInventoryMatrixWithRows(mainSheet.values, true);
  const mainHeaders = parsedMain.rawHeaders;
  const mainColMap = buildMainColumnMap(mainHeaders);

  const secondarySheets = nonEmptySheets
    .filter((s) => s.title !== mainSheet.title)
    .sort((a, b) => {
      const score = (name: string) =>
        /art[ií]culo|cat[aá]logo|maestro|bulto|producto/i.test(name) ? 0 : 1;
      return score(a.title) - score(b.title);
    });

  const combinedCatalog = new Map<string, ArticleCatalogEntry>();
  const combinedPositionCatalog: PositionCatalogSlot[] = [];
  let positionsSheetTitle: string | undefined;
  let scheduleSheetTitle: string | undefined;
  let loweringLogSheetTitle: string | undefined;
  let activityLogSheetTitle: string | undefined;
  let usersMatIaSheetTitle: string | undefined;
  let dailyCloseSheetTitle: string | undefined;
  let scheduledReplenishments: ScheduledReplenishment[] = [];
  let externalReplenisherRules: ExternalReplenisherRule[] = [];
  let matIaUsers: MatIaUserProfile[] = [];
  let articlesSheetTitle: string | undefined;
  let articlesHeaders: string[] | undefined;
  let articlesColMap: ArticlesColumnMap | undefined;
  const articlesRowByCode = new Map<string, number>();
  let nextArticlesRowNumber = 2;

  for (const sec of secondarySheets) {
    if (
      sec.title.trim().toLowerCase() === SCHEDULE_SHEET_TITLE.toLowerCase() ||
      /reposici[oó]n.*programad/i.test(sec.title)
    ) {
      scheduleSheetTitle = sec.title;
      const parsedSchedule = parseScheduleFromSheetMatrix(sec.values);
      scheduledReplenishments = parsedSchedule.plans;
      externalReplenisherRules = parsedSchedule.externalRules;
      continue;
    }

    if (
      sec.title.trim().toLowerCase() === LOWERING_LOG_SHEET_TITLE.toLowerCase() ||
      /registro.*bajad/i.test(sec.title)
    ) {
      loweringLogSheetTitle = sec.title;
      continue;
    }

    if (
      sec.title.trim().toLowerCase() === ACTIVITY_LOG_SHEET_TITLE.toLowerCase() ||
      /registro.*activid/i.test(sec.title)
    ) {
      activityLogSheetTitle = sec.title;
      continue;
    }

    if (
      sec.title.trim().toLowerCase() === USERS_MATIA_SHEET_TITLE.toLowerCase() ||
      /usuarios.*mat.*ia/i.test(sec.title)
    ) {
      usersMatIaSheetTitle = sec.title;
      matIaUsers = parseMatIaUsersFromSheetMatrix(sec.values);
      continue;
    }

    if (
      sec.title.trim().toLowerCase() === DAILY_CLOSE_SHEET_TITLE.toLowerCase() ||
      /cierre.*diari/i.test(sec.title)
    ) {
      dailyCloseSheetTitle = sec.title;
      continue;
    }

    const posSlots = extractPositionCatalogFromMatrix(sec.values);
    if (posSlots.length > 0) {
      if (!positionsSheetTitle) positionsSheetTitle = sec.title;
      combinedPositionCatalog.push(...posSlots);
    }

    const cat = extractArticleCatalogFromMatrix(sec.values);
    const secHeaders = (sec.values[0] ?? []).map((h) => String(h ?? '').trim());
    const secMap = buildArticlesColumnMap(secHeaders, sec.values);
    const looksLikeArticlesTab =
      /art[ií]culo|cat[aá]logo|maestro|bulto|producto/i.test(sec.title) ||
      (secMap.codigo !== -1 && secMap.uxb !== -1);

    if (!articlesSheetTitle && (looksLikeArticlesTab || cat.size > 0)) {
      articlesSheetTitle = sec.title;
      articlesHeaders = secHeaders;
      articlesColMap = secMap;
      nextArticlesRowNumber = Math.max(2, sec.values.length + 1);
      if (secMap.codigo !== -1) {
        for (let r = 1; r < sec.values.length; r++) {
          const code = cleanBarcodeValue(sec.values[r]?.[secMap.codigo]);
          if (code && !articlesRowByCode.has(code)) {
            articlesRowByCode.set(code, r + 1);
          }
        }
      }
    }

    if (cat.size > 0) {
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

  let finalItems = parsedMain.items;
  let catalogMatchedCodes = 0;

  if (combinedCatalog.size > 0) {
    const applied = applyArticleCatalogToInventory(finalItems, combinedCatalog);
    finalItems = applied.items;
    catalogMatchedCodes = applied.matchedCodes;
  }

  if (combinedPositionCatalog.length > 0) {
    finalItems = applyPositionCatalogToInventory(finalItems, combinedPositionCatalog).items;
  }

  const maxRow = finalItems.reduce(
    (max, item) => Math.max(max, item.sheetRowNumber ?? 1),
    mainSheet.values.length
  );

  // Si todavía no existe la pestaña Usuarios_MatIA, crearla automáticamente con cabeceras listas
  if (!usersMatIaSheetTitle) {
    try {
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(metaResp.spreadsheetId)}:batchUpdate`,
        token,
        {
          method: 'POST',
          body: JSON.stringify({
            requests: [
              {
                addSheet: {
                  properties: {
                    title: USERS_MATIA_SHEET_TITLE,
                  },
                },
              },
            ],
          }),
        }
      );
      usersMatIaSheetTitle = USERS_MATIA_SHEET_TITLE;
      sheetTitles.push(USERS_MATIA_SHEET_TITLE);

      const headerRange = encodeURIComponent(formatSheetRange(USERS_MATIA_SHEET_TITLE, 'A1:H1'));
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(metaResp.spreadsheetId)}/values/${headerRange}?valueInputOption=RAW`,
        token,
        {
          method: 'PUT',
          body: JSON.stringify({ values: [[...USERS_MATIA_HEADERS]] }),
        }
      );
    } catch {
      // Silencioso si el usuario no tiene permiso de edición o si otra sesión la creó al mismo tiempo
    }
  }

  const meta: SheetConnectionMeta = {
    spreadsheetId: metaResp.spreadsheetId,
    spreadsheetTitle: metaResp.properties?.title || 'Planilla de Google Sheets',
    spreadsheetUrl:
      metaResp.spreadsheetUrl ||
      `https://docs.google.com/spreadsheets/d/${metaResp.spreadsheetId}/edit`,
    mainSheetTitle: mainSheet.title,
    mainHeaders,
    mainColMap,
    usesSlashDates: parsedMain.usesSlashDates,
    nextMainRowNumber: Math.max(2, maxRow + 1),
    articlesSheetTitle,
    articlesHeaders,
    articlesColMap,
    articlesRowByCode,
    nextArticlesRowNumber,
    positionsSheetTitle,
    scheduleSheetTitle,
    loweringLogSheetTitle,
    activityLogSheetTitle,
    usersMatIaSheetTitle,
    dailyCloseSheetTitle,
    allSheetTitles: sheetTitles,
  };

  return {
    items: finalItems,
    meta,
    catalogMatchedCodes,
    positionCatalog: combinedPositionCatalog,
    articleCatalog: combinedCatalog,
    scheduledReplenishments,
    externalReplenisherRules,
    matIaUsers,
  };
}

async function ensureMainOptionalColumns(
  token: string,
  meta: SheetConnectionMeta,
  neededKeys: OptionalMainColumnKey[]
): Promise<void> {
  const missing = neededKeys.filter((key) => meta.mainColMap[key] === -1);
  if (missing.length === 0) return;

  const updates: Array<{ range: string; values: string[][] }> = [];
  let nextColIdx = Math.max(meta.mainHeaders.length, 8);

  for (const key of missing) {
    const headerLabel = OPTIONAL_COLUMN_HEADERS[key];
    meta.mainColMap[key] = nextColIdx;
    meta.mainHeaders[nextColIdx] = headerLabel;
    const colLetter = colIndexToA1(nextColIdx);
    updates.push({
      range: formatSheetRange(meta.mainSheetTitle, `${colLetter}1`),
      values: [[headerLabel]],
    });
    nextColIdx++;
  }

  await workspaceFetch(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values:batchUpdate`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: updates,
      }),
    }
  );
}

function buildDenseRowForMainSheet(
  item: InventoryItem,
  meta: SheetConnectionMeta
): Array<string | number> {
  const m = meta.mainColMap;
  const maxIdx = Math.max(
    meta.mainHeaders.length - 1,
    m.id,
    m.ubicacion,
    m.posicion,
    m.codigo,
    m.descripcion,
    m.fechaIngreso,
    m.ultimaActualizacion,
    m.stockActual,
    m.fechaVencimiento,
    m.rubro,
    m.subRubro,
    m.marca,
    m.subMarca,
    m.alerta,
    m.alertaMotivo,
    m.alertaFecha,
    m.uxb,
    m.nivel,
    7
  );

  const row: Array<string | number> = new Array(maxIdx + 1).fill('');
  const setIfValid = (idx: number, val: string | number) => {
    if (idx >= 0) row[idx] = val;
  };

  setIfValid(m.id, item.id);
  setIfValid(m.ubicacion, item.Ubicación);
  setIfValid(m.posicion, item.Posicion);
  setIfValid(m.codigo, item.Código);
  setIfValid(m.descripcion, item.Descripción);
  setIfValid(m.fechaIngreso, formatDateForSheet(item['Fecha de Ingreso'], meta.usesSlashDates));
  setIfValid(
    m.ultimaActualizacion,
    formatDateTimeForSheet(item['Última Actualizacion'], meta.usesSlashDates)
  );
  setIfValid(m.stockActual, Math.max(0, Math.trunc(item['Stock Actual'])));
  setIfValid(
    m.fechaVencimiento,
    formatDateForSheet(item['Fecha de Vencimiento'], meta.usesSlashDates)
  );
  setIfValid(m.rubro, item.RUBRO || '');
  setIfValid(m.subRubro, item['SUB RUBRO'] || '');
  setIfValid(m.marca, item.MARCA || '');
  setIfValid(m.subMarca, item.SUBMARCA || '');
  setIfValid(m.alerta, item.alertaActiva ? 'SI' : '');
  setIfValid(m.alertaMotivo, item.alertaMotivo || '');
  setIfValid(
    m.alertaFecha,
    item.alertaFecha ? formatDateTimeForSheet(item.alertaFecha, meta.usesSlashDates) : ''
  );
  setIfValid(m.uxb, item.unidadesPorBulto && item.unidadesPorBulto > 0 ? item.unidadesPorBulto : '');
  setIfValid(m.nivel, item.nivel !== null && item.nivel !== undefined ? item.nivel : '');

  return row;
}

export async function syncItemToGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  nextItem: InventoryItem,
  prevItem?: InventoryItem
): Promise<InventoryItem> {
  // Caso 1: Actualizar una fila existente (escribe SOLO las celdas modificadas para preservar fórmulas)
  if (nextItem.sheetRowNumber && nextItem.sheetRowNumber >= 2) {
    const rowNum = nextItem.sheetRowNumber;
    const neededOptional: OptionalMainColumnKey[] = [];

    const vencChanged = !prevItem || prevItem['Fecha de Vencimiento'] !== nextItem['Fecha de Vencimiento'];
    if (vencChanged && (nextItem['Fecha de Vencimiento'] || meta.mainColMap.fechaVencimiento !== -1)) {
      neededOptional.push('fechaVencimiento');
    }

    const alertChanged =
      !prevItem ||
      Boolean(prevItem.alertaActiva) !== Boolean(nextItem.alertaActiva) ||
      (prevItem.alertaMotivo ?? '') !== (nextItem.alertaMotivo ?? '') ||
      (prevItem.alertaFecha ?? '') !== (nextItem.alertaFecha ?? '');
    if (
      alertChanged &&
      (nextItem.alertaActiva ||
        meta.mainColMap.alerta !== -1 ||
        meta.mainColMap.alertaMotivo !== -1 ||
        meta.mainColMap.alertaFecha !== -1)
    ) {
      neededOptional.push('alerta', 'alertaMotivo', 'alertaFecha');
    }

    if (neededOptional.length > 0) {
      await ensureMainOptionalColumns(token, meta, neededOptional);
    }

    const m = meta.mainColMap;
    const updates: Array<{ range: string; values: Array<Array<string | number>> }> = [];
    const pushCell = (colIdx: number, val: string | number) => {
      if (colIdx < 0) return;
      const colLetter = colIndexToA1(colIdx);
      updates.push({
        range: formatSheetRange(meta.mainSheetTitle, `${colLetter}${rowNum}`),
        values: [[val]],
      });
    };

    if (!prevItem || prevItem.Ubicación !== nextItem.Ubicación) {
      pushCell(m.ubicacion, nextItem.Ubicación);
    }
    if (!prevItem || prevItem.Posicion !== nextItem.Posicion) {
      pushCell(m.posicion, nextItem.Posicion);
    }
    if (!prevItem || prevItem.Código !== nextItem.Código) {
      pushCell(m.codigo, nextItem.Código);
    }
    if (!prevItem || prevItem.Descripción !== nextItem.Descripción) {
      pushCell(m.descripcion, nextItem.Descripción);
    }
    if (!prevItem || prevItem['Fecha de Ingreso'] !== nextItem['Fecha de Ingreso']) {
      pushCell(
        m.fechaIngreso,
        formatDateForSheet(nextItem['Fecha de Ingreso'], meta.usesSlashDates)
      );
    }
    if (!prevItem || prevItem['Última Actualizacion'] !== nextItem['Última Actualizacion']) {
      pushCell(
        m.ultimaActualizacion,
        formatDateTimeForSheet(nextItem['Última Actualizacion'], meta.usesSlashDates)
      );
    }
    if (!prevItem || prevItem['Stock Actual'] !== nextItem['Stock Actual']) {
      pushCell(m.stockActual, Math.max(0, Math.trunc(nextItem['Stock Actual'])));
    }
    if (vencChanged && m.fechaVencimiento !== -1) {
      pushCell(
        m.fechaVencimiento,
        formatDateForSheet(nextItem['Fecha de Vencimiento'], meta.usesSlashDates)
      );
    }
    if (alertChanged) {
      if (m.alerta !== -1) pushCell(m.alerta, nextItem.alertaActiva ? 'SI' : '');
      if (m.alertaMotivo !== -1) pushCell(m.alertaMotivo, nextItem.alertaMotivo || '');
      if (m.alertaFecha !== -1) {
        pushCell(
          m.alertaFecha,
          nextItem.alertaFecha
            ? formatDateTimeForSheet(nextItem.alertaFecha, meta.usesSlashDates)
            : ''
        );
      }
    }
    if (prevItem && m.rubro !== -1 && prevItem.RUBRO !== nextItem.RUBRO) {
      pushCell(m.rubro, nextItem.RUBRO || '');
    }
    if (prevItem && m.subRubro !== -1 && prevItem['SUB RUBRO'] !== nextItem['SUB RUBRO']) {
      pushCell(m.subRubro, nextItem['SUB RUBRO'] || '');
    }
    if (prevItem && m.marca !== -1 && prevItem.MARCA !== nextItem.MARCA) {
      pushCell(m.marca, nextItem.MARCA || '');
    }
    if (prevItem && m.subMarca !== -1 && prevItem.SUBMARCA !== nextItem.SUBMARCA) {
      pushCell(m.subMarca, nextItem.SUBMARCA || '');
    }
    if (prevItem && m.uxb !== -1 && (prevItem.unidadesPorBulto ?? 0) !== (nextItem.unidadesPorBulto ?? 0)) {
      pushCell(
        m.uxb,
        nextItem.unidadesPorBulto && nextItem.unidadesPorBulto > 0 ? nextItem.unidadesPorBulto : ''
      );
    }
    if (prevItem && m.nivel !== -1 && prevItem.nivel !== nextItem.nivel) {
      pushCell(m.nivel, nextItem.nivel !== null && nextItem.nivel !== undefined ? nextItem.nivel : '');
    }

    if (updates.length > 0) {
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values:batchUpdate`,
        token,
        {
          method: 'POST',
          body: JSON.stringify({
            valueInputOption: 'USER_ENTERED',
            data: updates,
          }),
        }
      );
    }

    return nextItem;
  }

  // Caso 2: Insertar fila nueva al final de la hoja principal
  const neededOptional: OptionalMainColumnKey[] = [];
  if (nextItem['Fecha de Vencimiento'] && meta.mainColMap.fechaVencimiento === -1) {
    neededOptional.push('fechaVencimiento');
  }
  if (nextItem.alertaActiva) {
    neededOptional.push('alerta', 'alertaMotivo', 'alertaFecha');
  }
  if (neededOptional.length > 0) {
    await ensureMainOptionalColumns(token, meta, neededOptional);
  }

  const rowValues = buildDenseRowForMainSheet(nextItem, meta);
  const appendRange = encodeURIComponent(formatSheetRange(meta.mainSheetTitle, 'A1'));

  const appendResp = await workspaceFetch<{
    updates?: { updatedRange?: string };
  }>(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${appendRange}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        values: [rowValues],
      }),
    }
  );

  const assignedRow =
    parseUpdatedRangeStartRow(appendResp.updates?.updatedRange) ?? meta.nextMainRowNumber;
  meta.nextMainRowNumber = Math.max(meta.nextMainRowNumber, assignedRow + 1);

  return {
    ...nextItem,
    sheetRowNumber: assignedRow,
  };
}

/**
 * Actualiza en bloque múltiples filas existentes de la hoja principal en una única llamada
 * `values:batchUpdate` (en lotes de 400 celdas), ideal para trasladar una posición completa de 50+ líneas.
 */
export async function syncItemsBatchToGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  changedItems: InventoryItem[],
  prevById: Map<string, InventoryItem>
): Promise<InventoryItem[]> {
  if (changedItems.length === 0) return [];

  const neededOptionalSet = new Set<OptionalMainColumnKey>();
  for (const nextItem of changedItems) {
    const prevItem = prevById.get(nextItem.id);
    const vencChanged =
      !prevItem || prevItem['Fecha de Vencimiento'] !== nextItem['Fecha de Vencimiento'];
    if (
      vencChanged &&
      (nextItem['Fecha de Vencimiento'] || meta.mainColMap.fechaVencimiento !== -1)
    ) {
      neededOptionalSet.add('fechaVencimiento');
    }
    const alertChanged =
      !prevItem ||
      Boolean(prevItem.alertaActiva) !== Boolean(nextItem.alertaActiva) ||
      (prevItem.alertaMotivo ?? '') !== (nextItem.alertaMotivo ?? '') ||
      (prevItem.alertaFecha ?? '') !== (nextItem.alertaFecha ?? '');
    if (
      alertChanged &&
      (nextItem.alertaActiva ||
        meta.mainColMap.alerta !== -1 ||
        meta.mainColMap.alertaMotivo !== -1 ||
        meta.mainColMap.alertaFecha !== -1)
    ) {
      neededOptionalSet.add('alerta');
      neededOptionalSet.add('alertaMotivo');
      neededOptionalSet.add('alertaFecha');
    }
  }

  if (neededOptionalSet.size > 0) {
    await ensureMainOptionalColumns(token, meta, Array.from(neededOptionalSet));
  }

  const m = meta.mainColMap;
  const updates: Array<{ range: string; values: Array<Array<string | number>> }> = [];
  const toAppend: InventoryItem[] = [];
  const updatedResult: InventoryItem[] = [];

  for (const rawItem of changedItems) {
    const prevItem = prevById.get(rawItem.id);
    const rowNum = rawItem.sheetRowNumber ?? prevItem?.sheetRowNumber;
    if (!rowNum || rowNum < 2) {
      toAppend.push(rawItem);
      continue;
    }

    const nextItem: InventoryItem = { ...rawItem, sheetRowNumber: rowNum };
    updatedResult.push(nextItem);

    const pushCell = (colIdx: number, val: string | number) => {
      if (colIdx < 0) return;
      const colLetter = colIndexToA1(colIdx);
      updates.push({
        range: formatSheetRange(meta.mainSheetTitle, `${colLetter}${rowNum}`),
        values: [[val]],
      });
    };

    if (!prevItem || prevItem.Ubicación !== nextItem.Ubicación) {
      pushCell(m.ubicacion, nextItem.Ubicación);
    }
    if (!prevItem || prevItem.Posicion !== nextItem.Posicion) {
      pushCell(m.posicion, nextItem.Posicion);
    }
    if (!prevItem || prevItem.Código !== nextItem.Código) {
      pushCell(m.codigo, nextItem.Código);
    }
    if (!prevItem || prevItem.Descripción !== nextItem.Descripción) {
      pushCell(m.descripcion, nextItem.Descripción);
    }
    if (!prevItem || prevItem['Fecha de Ingreso'] !== nextItem['Fecha de Ingreso']) {
      pushCell(
        m.fechaIngreso,
        formatDateForSheet(nextItem['Fecha de Ingreso'], meta.usesSlashDates)
      );
    }
    if (!prevItem || prevItem['Última Actualizacion'] !== nextItem['Última Actualizacion']) {
      pushCell(
        m.ultimaActualizacion,
        formatDateTimeForSheet(nextItem['Última Actualizacion'], meta.usesSlashDates)
      );
    }
    if (!prevItem || prevItem['Stock Actual'] !== nextItem['Stock Actual']) {
      pushCell(m.stockActual, Math.max(0, Math.trunc(nextItem['Stock Actual'])));
    }
    const vencChanged =
      !prevItem || prevItem['Fecha de Vencimiento'] !== nextItem['Fecha de Vencimiento'];
    if (vencChanged && m.fechaVencimiento !== -1) {
      pushCell(
        m.fechaVencimiento,
        formatDateForSheet(nextItem['Fecha de Vencimiento'], meta.usesSlashDates)
      );
    }
    const alertChanged =
      !prevItem ||
      Boolean(prevItem.alertaActiva) !== Boolean(nextItem.alertaActiva) ||
      (prevItem.alertaMotivo ?? '') !== (nextItem.alertaMotivo ?? '') ||
      (prevItem.alertaFecha ?? '') !== (nextItem.alertaFecha ?? '');
    if (alertChanged) {
      if (m.alerta !== -1) pushCell(m.alerta, nextItem.alertaActiva ? 'SI' : '');
      if (m.alertaMotivo !== -1) pushCell(m.alertaMotivo, nextItem.alertaMotivo || '');
      if (m.alertaFecha !== -1) {
        pushCell(
          m.alertaFecha,
          nextItem.alertaFecha
            ? formatDateTimeForSheet(nextItem.alertaFecha, meta.usesSlashDates)
            : ''
        );
      }
    }
    if (prevItem && m.rubro !== -1 && prevItem.RUBRO !== nextItem.RUBRO) {
      pushCell(m.rubro, nextItem.RUBRO || '');
    }
    if (prevItem && m.subRubro !== -1 && prevItem['SUB RUBRO'] !== nextItem['SUB RUBRO']) {
      pushCell(m.subRubro, nextItem['SUB RUBRO'] || '');
    }
    if (prevItem && m.marca !== -1 && prevItem.MARCA !== nextItem.MARCA) {
      pushCell(m.marca, nextItem.MARCA || '');
    }
    if (prevItem && m.subMarca !== -1 && prevItem.SUBMARCA !== nextItem.SUBMARCA) {
      pushCell(m.subMarca, nextItem.SUBMARCA || '');
    }
    if (
      prevItem &&
      m.uxb !== -1 &&
      (prevItem.unidadesPorBulto ?? 0) !== (nextItem.unidadesPorBulto ?? 0)
    ) {
      pushCell(
        m.uxb,
        nextItem.unidadesPorBulto && nextItem.unidadesPorBulto > 0
          ? nextItem.unidadesPorBulto
          : ''
      );
    }
    if (prevItem && m.nivel !== -1 && prevItem.nivel !== nextItem.nivel) {
      pushCell(
        m.nivel,
        nextItem.nivel !== null && nextItem.nivel !== undefined ? nextItem.nivel : ''
      );
    }
  }

  const CELL_CHUNK_SIZE = 400;
  for (let start = 0; start < updates.length; start += CELL_CHUNK_SIZE) {
    const chunk = updates.slice(start, start + CELL_CHUNK_SIZE);
    await workspaceFetch(
      `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values:batchUpdate`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: chunk,
        }),
      }
    );
  }

  if (toAppend.length > 0) {
    const appended = await appendItemsBatchToGoogleSheet(token, meta, toAppend);
    updatedResult.push(...appended);
  }

  return updatedResult;
}

export async function appendItemsBatchToGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  newItems: InventoryItem[]
): Promise<InventoryItem[]> {
  if (newItems.length === 0) return [];

  const neededOptional: OptionalMainColumnKey[] = [];
  if (newItems.some((i) => Boolean(i['Fecha de Vencimiento'])) && meta.mainColMap.fechaVencimiento === -1) {
    neededOptional.push('fechaVencimiento');
  }
  if (newItems.some((i) => Boolean(i.alertaActiva))) {
    neededOptional.push('alerta', 'alertaMotivo', 'alertaFecha');
  }
  if (neededOptional.length > 0) {
    await ensureMainOptionalColumns(token, meta, neededOptional);
  }

  const values = newItems.map((item) => buildDenseRowForMainSheet(item, meta));
  const appendRange = encodeURIComponent(formatSheetRange(meta.mainSheetTitle, 'A1'));

  const appendResp = await workspaceFetch<{
    updates?: { updatedRange?: string };
  }>(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${appendRange}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({ values }),
    }
  );

  const startRow =
    parseUpdatedRangeStartRow(appendResp.updates?.updatedRange) ?? meta.nextMainRowNumber;
  meta.nextMainRowNumber = Math.max(meta.nextMainRowNumber, startRow + newItems.length);

  return newItems.map((item, idx) => ({
    ...item,
    sheetRowNumber: startRow + idx,
  }));
}

export async function syncSkuUxbToGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  codigo: string,
  uxb: number,
  descripcion: string,
  matchingMainItems: InventoryItem[]
): Promise<{ targetSheet: string }> {
  const cleanCode = codigo.trim();
  const cleanUxb = Math.max(0, Math.trunc(uxb));

  // Preferir la pestaña Articulos si existe en la planilla
  if (meta.articlesSheetTitle && meta.articlesColMap && meta.articlesColMap.codigo !== -1) {
    let uxbCol = meta.articlesColMap.uxb;
    if (uxbCol === -1) {
      uxbCol = Math.max(meta.articlesHeaders?.length ?? 2, 2);
      meta.articlesColMap.uxb = uxbCol;
      if (!meta.articlesHeaders) meta.articlesHeaders = [];
      meta.articlesHeaders[uxbCol] = 'Unidades por Bulto';
      const headerCell = formatSheetRange(meta.articlesSheetTitle, `${colIndexToA1(uxbCol)}1`);
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${encodeURIComponent(headerCell)}?valueInputOption=USER_ENTERED`,
        token,
        {
          method: 'PUT',
          body: JSON.stringify({ values: [['Unidades por Bulto']] }),
        }
      );
    }

    let existingRow = meta.articlesRowByCode.get(cleanCode);
    if (!existingRow) {
      const targetNorm = normalizeBarcodeLookupKey(cleanCode);
      if (targetNorm) {
        for (const [k, rowIdx] of meta.articlesRowByCode.entries()) {
          if (normalizeBarcodeLookupKey(k) === targetNorm) {
            existingRow = rowIdx;
            break;
          }
        }
      }
    }
    if (existingRow && existingRow >= 2) {
      const cellRange = formatSheetRange(
        meta.articlesSheetTitle,
        `${colIndexToA1(uxbCol)}${existingRow}`
      );
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${encodeURIComponent(cellRange)}?valueInputOption=USER_ENTERED`,
        token,
        {
          method: 'PUT',
          body: JSON.stringify({ values: [[cleanUxb > 0 ? cleanUxb : '']] }),
        }
      );
      return { targetSheet: meta.articlesSheetTitle };
    }

    // Si el código todavía no está en Articulos, agregar una nueva fila en Articulos
    const maxCol = Math.max(
      meta.articlesHeaders?.length ? meta.articlesHeaders.length - 1 : 0,
      meta.articlesColMap.codigo,
      meta.articlesColMap.descripcion,
      uxbCol
    );
    const row: Array<string | number> = new Array(maxCol + 1).fill('');
    row[meta.articlesColMap.codigo] = cleanCode;
    if (meta.articlesColMap.descripcion >= 0) {
      row[meta.articlesColMap.descripcion] = descripcion || `PRODUCTO ${cleanCode}`;
    }
    row[uxbCol] = cleanUxb > 0 ? cleanUxb : '';

    const appendRange = encodeURIComponent(formatSheetRange(meta.articlesSheetTitle, 'A1'));
    const resp = await workspaceFetch<{ updates?: { updatedRange?: string } }>(
      `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${appendRange}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({ values: [row] }),
      }
    );
    const newRowNum =
      parseUpdatedRangeStartRow(resp.updates?.updatedRange) ?? meta.nextArticlesRowNumber;
    meta.articlesRowByCode.set(cleanCode, newRowNum);
    meta.nextArticlesRowNumber = Math.max(meta.nextArticlesRowNumber, newRowNum + 1);
    return { targetSheet: meta.articlesSheetTitle };
  }

  // Respaldo: si no hay hoja Articulos, guardar columna Unidades por Bulto en la hoja principal
  await ensureMainOptionalColumns(token, meta, ['uxb']);
  const uxbCol = meta.mainColMap.uxb;
  const colLetter = colIndexToA1(uxbCol);
  const updates = matchingMainItems
    .filter((i) => i.sheetRowNumber && i.sheetRowNumber >= 2)
    .map((i) => ({
      range: formatSheetRange(meta.mainSheetTitle, `${colLetter}${i.sheetRowNumber}`),
      values: [[cleanUxb > 0 ? cleanUxb : '']],
    }));

  if (updates.length > 0) {
    await workspaceFetch(
      `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values:batchUpdate`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: updates,
        }),
      }
    );
  }
  return { targetSheet: meta.mainSheetTitle };
}

export async function replaceAllInventoryInGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  items: InventoryItem[]
): Promise<InventoryItem[]> {
  const neededOptional: OptionalMainColumnKey[] = [];
  if (items.some((i) => Boolean(i['Fecha de Vencimiento']))) neededOptional.push('fechaVencimiento');
  if (items.some((i) => Boolean(i.alertaActiva))) {
    neededOptional.push('alerta', 'alertaMotivo', 'alertaFecha');
  }
  if (items.some((i) => Boolean(i.RUBRO))) neededOptional.push('rubro');
  if (items.some((i) => Boolean(i['SUB RUBRO']))) neededOptional.push('subRubro');
  if (items.some((i) => Boolean(i.MARCA))) neededOptional.push('marca');
  if (items.some((i) => Boolean(i.SUBMARCA))) neededOptional.push('subMarca');
  if (!meta.articlesSheetTitle && items.some((i) => (i.unidadesPorBulto ?? 0) > 0)) {
    neededOptional.push('uxb');
  }
  if (neededOptional.length > 0) {
    await ensureMainOptionalColumns(token, meta, neededOptional);
  }

  const endColLetter = colIndexToA1(Math.max(meta.mainHeaders.length - 1, 7));
  const clearRange = encodeURIComponent(
    formatSheetRange(meta.mainSheetTitle, `A2:${endColLetter}`)
  );

  await workspaceFetch(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${clearRange}:clear`,
    token,
    { method: 'POST', body: JSON.stringify({}) }
  );

  const CHUNK_SIZE = 1500;
  for (let start = 0; start < items.length; start += CHUNK_SIZE) {
    const chunk = items.slice(start, start + CHUNK_SIZE);
    const values = chunk.map((item) => buildDenseRowForMainSheet(item, meta));
    const startRow = start + 2;
    const endRow = startRow + chunk.length - 1;
    const range = encodeURIComponent(
      formatSheetRange(meta.mainSheetTitle, `A${startRow}:${endColLetter}${endRow}`)
    );

    await workspaceFetch(
      `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${range}?valueInputOption=USER_ENTERED`,
      token,
      {
        method: 'PUT',
        body: JSON.stringify({ values }),
      }
    );
  }

  meta.nextMainRowNumber = Math.max(2, items.length + 2);
  return items.map((item, idx) => ({
    ...item,
    sheetRowNumber: idx + 2,
  }));
}

/**
 * Guarda la agenda de reposiciones programadas y días fijos de repositores externos
 * en una hoja dedicada (`Reposicion_Programada`) dentro de la misma planilla de Google Drive.
 */
export async function syncReplenishmentScheduleToGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  plans: ScheduledReplenishment[],
  externalRules: ExternalReplenisherRule[]
): Promise<void> {
  let targetTitle = meta.scheduleSheetTitle;

  if (!targetTitle) {
    const existing = meta.allSheetTitles.find(
      (t) =>
        t.trim().toLowerCase() === SCHEDULE_SHEET_TITLE.toLowerCase() ||
        /reposici[oó]n.*programad/i.test(t)
    );
    if (existing) {
      targetTitle = existing;
      meta.scheduleSheetTitle = existing;
    } else {
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}:batchUpdate`,
        token,
        {
          method: 'POST',
          body: JSON.stringify({
            requests: [
              {
                addSheet: {
                  properties: {
                    title: SCHEDULE_SHEET_TITLE,
                  },
                },
              },
            ],
          }),
        }
      );
      targetTitle = SCHEDULE_SHEET_TITLE;
      meta.scheduleSheetTitle = SCHEDULE_SHEET_TITLE;
      meta.allSheetTitles.push(SCHEDULE_SHEET_TITLE);
    }
  }

  const clearRange = encodeURIComponent(formatSheetRange(targetTitle, 'A1:T'));
  await workspaceFetch(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${clearRange}:clear`,
    token,
    { method: 'POST', body: JSON.stringify({}) }
  );

  const rows = serializeScheduleToSheetRows(plans, externalRules);
  const writeRange = encodeURIComponent(formatSheetRange(targetTitle, `A1:T${rows.length}`));
  await workspaceFetch(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${writeRange}?valueInputOption=RAW`,
    token,
    {
      method: 'PUT',
      body: JSON.stringify({ values: rows }),
    }
  );
}

/**
 * Registra en una hoja dedicada (`Registro_Bajadas`) dentro de la misma planilla de Google Drive
 * cada bajada realizada, cancelada o reabierta junto con la fecha, hora y cuenta de Google que ejecutó la acción.
 */
export async function appendLoweringLogToGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  entry: LoweringLogEntry
): Promise<void> {
  let targetTitle = meta.loweringLogSheetTitle;

  if (!targetTitle) {
    const existing = meta.allSheetTitles.find(
      (t) =>
        t.trim().toLowerCase() === LOWERING_LOG_SHEET_TITLE.toLowerCase() ||
        /registro.*bajad/i.test(t)
    );
    if (existing) {
      targetTitle = existing;
      meta.loweringLogSheetTitle = existing;
    } else {
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}:batchUpdate`,
        token,
        {
          method: 'POST',
          body: JSON.stringify({
            requests: [
              {
                addSheet: {
                  properties: {
                    title: LOWERING_LOG_SHEET_TITLE,
                  },
                },
              },
            ],
          }),
        }
      );
      targetTitle = LOWERING_LOG_SHEET_TITLE;
      meta.loweringLogSheetTitle = LOWERING_LOG_SHEET_TITLE;
      meta.allSheetTitles.push(LOWERING_LOG_SHEET_TITLE);

      const headerRange = encodeURIComponent(formatSheetRange(targetTitle, 'A1:P1'));
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${headerRange}?valueInputOption=RAW`,
        token,
        {
          method: 'PUT',
          body: JSON.stringify({ values: [[...LOWERING_LOG_HEADERS]] }),
        }
      );
    }
  }

  const rowValues: Array<string | number> = [
    entry.fecha,
    entry.hora,
    entry.accion,
    entry.usuario,
    entry.cuentaGoogle,
    entry.ubicacion,
    entry.posicion,
    entry.nivel,
    entry.codigo,
    entry.descripcion,
    entry.cantidad,
    entry.fechaProgramada,
    entry.turno,
    entry.tipoRepositor,
    entry.responsable,
    entry.motivo,
  ];

  const appendRange = encodeURIComponent(formatSheetRange(targetTitle, 'A:P'));
  await workspaceFetch(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${appendRange}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({ values: [rowValues] }),
    }
  );
}

/**
 * Registra en una hoja dedicada (`Registro_Actividad`) dentro de la misma planilla de Google Drive
 * cada acción relevante ejecutada por los usuarios (egresos, ingresos, ediciones, traslados,
 * cargas por Excel, alertas, bajadas en altura, programación y exportaciones de reposición, etc.).
 */
export async function appendActivityLogToGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  entry: ActivityLogEntry
): Promise<void> {
  let targetTitle = meta.activityLogSheetTitle;

  if (!targetTitle) {
    const existing = meta.allSheetTitles.find(
      (t) =>
        t.trim().toLowerCase() === ACTIVITY_LOG_SHEET_TITLE.toLowerCase() ||
        /registro.*activid/i.test(t)
    );
    if (existing) {
      targetTitle = existing;
      meta.activityLogSheetTitle = existing;
    } else {
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}:batchUpdate`,
        token,
        {
          method: 'POST',
          body: JSON.stringify({
            requests: [
              {
                addSheet: {
                  properties: {
                    title: ACTIVITY_LOG_SHEET_TITLE,
                  },
                },
              },
            ],
          }),
        }
      );
      targetTitle = ACTIVITY_LOG_SHEET_TITLE;
      meta.activityLogSheetTitle = ACTIVITY_LOG_SHEET_TITLE;
      meta.allSheetTitles.push(ACTIVITY_LOG_SHEET_TITLE);

      const headerRange = encodeURIComponent(formatSheetRange(targetTitle, 'A1:L1'));
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${headerRange}?valueInputOption=RAW`,
        token,
        {
          method: 'PUT',
          body: JSON.stringify({ values: [[...ACTIVITY_LOG_HEADERS]] }),
        }
      );
    }
  }

  const rowValues: Array<string | number> = [
    entry.fecha,
    entry.hora,
    entry.usuario,
    entry.cuentaGoogle,
    entry.modulo,
    entry.accion,
    entry.ubicacion,
    entry.posicion,
    entry.codigo,
    entry.descripcion,
    entry.cantidad,
    entry.detalle,
  ];

  const appendRange = encodeURIComponent(formatSheetRange(targetTitle, 'A:L'));
  await workspaceFetch(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${appendRange}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({ values: [rowValues] }),
    }
  );
}

/**
 * Lee en una sola llamada batchGet la actividad del día (`todayISO`) de un usuario específico
 * desde `Registro_Bajadas`, `Registro_Actividad` y `Cierre_Diario`, agrupada por pasillos y posiciones.
 */
export async function fetchUserDailyActivityFromGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  email: string,
  todayISO: string
): Promise<UserDailyActivitySummary> {
  const loweringTitle =
    meta.loweringLogSheetTitle ||
    meta.allSheetTitles.find(
      (t) =>
        t.trim().toLowerCase() === LOWERING_LOG_SHEET_TITLE.toLowerCase() ||
        /registro.*bajad/i.test(t)
    );
  const activityTitle =
    meta.activityLogSheetTitle ||
    meta.allSheetTitles.find(
      (t) =>
        t.trim().toLowerCase() === ACTIVITY_LOG_SHEET_TITLE.toLowerCase() ||
        /registro.*activid/i.test(t)
    );
  const closeTitle =
    meta.dailyCloseSheetTitle ||
    meta.allSheetTitles.find(
      (t) =>
        t.trim().toLowerCase() === DAILY_CLOSE_SHEET_TITLE.toLowerCase() ||
        /cierre.*diari/i.test(t)
    );

  const targets: Array<{ key: 'lowering' | 'activity' | 'close'; range: string }> = [];
  if (loweringTitle) targets.push({ key: 'lowering', range: formatSheetRange(loweringTitle, 'A:P') });
  if (activityTitle) targets.push({ key: 'activity', range: formatSheetRange(activityTitle, 'A:L') });
  if (closeTitle) targets.push({ key: 'close', range: formatSheetRange(closeTitle, 'A:I') });

  if (targets.length === 0) {
    return buildUserDailyActivitySummary({ email, todayISO });
  }

  const query = targets
    .map((t) => `ranges=${encodeURIComponent(t.range)}`)
    .join('&');
  const batch = await workspaceFetch<BatchGetValuesResponse>(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values:batchGet?${query}&valueRenderOption=FORMATTED_VALUE`,
    token
  );

  let loweringMatrix: unknown[][] = [];
  let activityMatrix: unknown[][] = [];
  let dailyCloseMatrix: unknown[][] = [];

  const valueRanges = batch.valueRanges ?? [];
  targets.forEach((t, idx) => {
    const values = valueRanges[idx]?.values ?? [];
    if (t.key === 'lowering') loweringMatrix = values;
    else if (t.key === 'activity') activityMatrix = values;
    else if (t.key === 'close') dailyCloseMatrix = values;
  });

  return buildUserDailyActivitySummary({
    email,
    todayISO,
    loweringMatrix,
    activityMatrix,
    dailyCloseMatrix,
  });
}

/**
 * Registra el cierre de jornada del usuario en la hoja dedicada `Cierre_Diario`
 * (auto-creándola con encabezados si todavía no existe en la planilla).
 */
export async function appendDailyCloseToGoogleSheet(
  token: string,
  meta: SheetConnectionMeta,
  entry: DailyCloseEntry
): Promise<void> {
  let targetTitle = meta.dailyCloseSheetTitle;

  if (!targetTitle) {
    const existing = meta.allSheetTitles.find(
      (t) =>
        t.trim().toLowerCase() === DAILY_CLOSE_SHEET_TITLE.toLowerCase() ||
        /cierre.*diari/i.test(t)
    );
    if (existing) {
      targetTitle = existing;
      meta.dailyCloseSheetTitle = existing;
    } else {
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}:batchUpdate`,
        token,
        {
          method: 'POST',
          body: JSON.stringify({
            requests: [
              {
                addSheet: {
                  properties: {
                    title: DAILY_CLOSE_SHEET_TITLE,
                  },
                },
              },
            ],
          }),
        }
      );
      targetTitle = DAILY_CLOSE_SHEET_TITLE;
      meta.dailyCloseSheetTitle = DAILY_CLOSE_SHEET_TITLE;
      meta.allSheetTitles.push(DAILY_CLOSE_SHEET_TITLE);

      const headerRange = encodeURIComponent(formatSheetRange(targetTitle, 'A1:I1'));
      await workspaceFetch(
        `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${headerRange}?valueInputOption=RAW`,
        token,
        {
          method: 'PUT',
          body: JSON.stringify({ values: [[...DAILY_CLOSE_HEADERS]] }),
        }
      );
    }
  }

  const rowValues: Array<string | number> = [
    entry.fecha,
    entry.hora,
    entry.usuario,
    entry.cuentaGoogle,
    entry.rol,
    entry.resumenSistema,
    entry.pasillosPosiciones,
    entry.tareasAdicionales,
    entry.observaciones,
  ];

  const appendRange = encodeURIComponent(formatSheetRange(targetTitle, 'A:I'));
  await workspaceFetch(
    `${SHEETS_API}/${encodeURIComponent(meta.spreadsheetId)}/values/${appendRange}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({ values: [rowValues] }),
    }
  );
}



