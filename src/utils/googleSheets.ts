import type {
  BajadaLogEntry,
  ExternalReplenisherRule,
  InventoryItem,
  PositionCatalogSlot,
  ScheduledReplenishment,
} from '../types';
import type { ArticleCatalogEntry } from './csv';
import { formatDateISO, parseISODateToEpoch } from './fifo';
import { normalizeText } from './warehouseRules';

export const DEFAULT_SPREADSHEET_ID =
  import.meta.env.VITE_GOOGLE_SPREADSHEET_ID ||
  '19D1RyDKNT4mt1FtMUPmZCO9eBmUCMamHk7cl58Zne0M';

export const DEFAULT_SPREADSHEET_NAME = 'Picking_Altura_2.7';

export const SHEET_TABS = {
  baseDatos: 'Base de Datos',
  articulos: 'Articulos',
  posiciones: 'Posiciones',
  reposicionProgramada: 'Reposicion_Programada',
  registroBajadas: 'Registro_Bajadas',
} as const;

export interface FullWorkbookPayload {
  items: InventoryItem[];
  positions: PositionCatalogSlot[];
  articleCatalog: Map<string, ArticleCatalogEntry>;
  scheduledReplenishments: ScheduledReplenishment[];
  externalReplenisherRules: ExternalReplenisherRule[];
  bajadasLog: BajadaLogEntry[];
}

function cleanStr(val: unknown): string {
  const s = String(val ?? '').trim();
  if (s === '#N/D' || s === '#N/A' || s === 'None') return '';
  return s;
}

function cleanCode(val: unknown): string {
  const s = cleanStr(val);
  if (!s) return '';
  if (/e\+/i.test(s) || /^\d+\.0$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n) && Math.floor(n) === n) {
      return String(Math.round(n));
    }
  }
  return s;
}

function cleanNum(val: unknown, fallback = 0): number {
  const s = cleanStr(val).replace(',', '.');
  if (!s) return fallback;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function cleanOptNum(val: unknown): number | null {
  const s = cleanStr(val).replace(',', '.');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function normalizeSheetDate(val: unknown, includeTime = false): string {
  const s = cleanStr(val);
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return includeTime ? s.slice(0, 19) : s.slice(0, 10);
  }
  const epoch = parseISODateToEpoch(s);
  if (epoch === null) return s;
  const dt = new Date(epoch);
  if (!includeTime) return formatDateISO(dt);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${formatDateISO(dt)} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(
    dt.getSeconds()
  )}`;
}

export function parseWorkbookValues(ranges: {
  baseDatos: string[][];
  articulos: string[][];
  posiciones: string[][];
  reposicionProgramada: string[][];
  registroBajadas: string[][];
}): FullWorkbookPayload {
  // 1. Posiciones
  const positions: PositionCatalogSlot[] = [];
  const posNivelMap = new Map<string, number | null>();
  for (const r of (ranges.posiciones || []).slice(1)) {
    const pos = cleanStr(r[0]).toUpperCase();
    const ub = cleanStr(r[1]).toUpperCase();
    const niv = cleanOptNum(r[2]);
    if (!pos || !ub) continue;
    positions.push({ posicion: pos, ubicacion: ub, nivel: niv });
    posNivelMap.set(`${normalizeText(ub)}||${normalizeText(pos)}`, niv);
  }

  // 2. Articulos
  const articleCatalog = new Map<string, ArticleCatalogEntry>();
  for (const r of (ranges.articulos || []).slice(1)) {
    const code = cleanCode(r[0]);
    if (!code) continue;
    const upb = cleanOptNum(r[6]);
    articleCatalog.set(code, {
      codigo: code,
      descripcion: cleanStr(r[1]),
      rubro: cleanStr(r[2]),
      subRubro: cleanStr(r[3]),
      marca: cleanStr(r[4]),
      submarca: cleanStr(r[5]) === '0' ? '' : cleanStr(r[5]),
      unidadesPorBulto: upb && upb > 0 ? upb : null,
    });
  }

  // 3. Base de Datos
  const bdHeader = (ranges.baseDatos?.[0] || []).map((h) => normalizeText(h));
  const vencColIdx = bdHeader.findIndex((h) => h.includes('VENCIMIENTO'));
  const items: InventoryItem[] = [];
  for (let i = 1; i < (ranges.baseDatos || []).length; i++) {
    const r = ranges.baseDatos[i];
    if (!r || r.length === 0) continue;
    const rawId = cleanCode(r[0]) || `row-${i + 1}`;
    const ub = cleanStr(r[1]).toUpperCase() || 'SIN UBICACION';
    const pos = cleanStr(r[2]).toUpperCase();
    const code = cleanCode(r[3]);
    const desc = cleanStr(r[4]);
    if (!code && !desc) continue;

    const art = articleCatalog.get(code);
    const niv = posNivelMap.get(`${normalizeText(ub)}||${normalizeText(pos)}`) ?? null;
    const alertaRaw = normalizeText(r[8]);

    items.push({
      id: rawId,
      sheetRow: i + 1,
      Ubicación: ub,
      Posicion: pos,
      nivel: niv,
      Código: code,
      Descripción: desc || art?.descripcion || `PRODUCTO ${code}`,
      'Fecha de Ingreso': normalizeSheetDate(r[5], false),
      'Fecha de Vencimiento': vencColIdx >= 0 ? normalizeSheetDate(r[vencColIdx], false) : '',
      'Última Actualizacion': normalizeSheetDate(r[6], true),
      'Stock Actual': cleanNum(r[7], 0),
      unidadesPorBulto: art?.unidadesPorBulto ?? null,
      RUBRO: art?.rubro ?? '',
      'SUB RUBRO': art?.subRubro ?? '',
      MARCA: art?.marca ?? '',
      SUBMARCA: art?.submarca ?? '',
      alertaActiva: ['SI', 'TRUE', '1', 'ACTIVA'].includes(alertaRaw),
      alertaMotivo: cleanStr(r[9]),
      alertaFecha: normalizeSheetDate(r[10], true),
    });
  }

  // 4. Reposicion_Programada
  const scheduledReplenishments: ScheduledReplenishment[] = [];
  const externalReplenisherRules: ExternalReplenisherRule[] = [];
  for (const r of (ranges.reposicionProgramada || []).slice(1)) {
    const tipoReg = normalizeText(r[0]);
    const recId = cleanStr(r[1]);
    if (!recId) continue;
    if (tipoReg === 'EXTERNO_FIJO') {
      const days = (cleanStr(r[3]).match(/\d+/g) || []).map(Number);
      externalReplenisherRules.push({
        id: recId,
        diasSemana: days,
        turno: normalizeText(r[4]) || 'MANANA',
        responsable: cleanStr(r[6]),
        marca: cleanStr(r[7]),
        submarca: cleanStr(r[8]),
        rubro: cleanStr(r[9]),
        subRubro: cleanStr(r[10]),
        activo: normalizeText(r[13]) !== 'INACTIVO',
        notas: cleanStr(r[16]),
      });
    } else {
      scheduledReplenishments.push({
        id: recId,
        fechaProgramada: normalizeSheetDate(r[2], false),
        turno: normalizeText(r[4]) || 'MANANA',
        tipoRepositor: normalizeText(r[5]) || 'INTERNO',
        responsable: cleanStr(r[6]),
        marca: cleanStr(r[7]),
        submarca: cleanStr(r[8]),
        rubro: cleanStr(r[9]),
        subRubro: cleanStr(r[10]),
        soloEnFalta: ['SI', 'TRUE', '1'].includes(normalizeText(r[11])),
        codigosEspecificos: cleanStr(r[12])
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        estado: normalizeText(r[13]) || 'PROGRAMADA',
        urgente: ['SI', 'TRUE', '1'].includes(normalizeText(r[14])),
        bajadasConfirmadas: cleanStr(r[15])
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        notas: cleanStr(r[16]),
        creadaEn: normalizeSheetDate(r[17], true),
        bajadasCanceladas: cleanStr(r[18])
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      });
    }
  }

  // 5. Registro_Bajadas
  const bajadasLog: BajadaLogEntry[] = [];
  for (const r of (ranges.registroBajadas || []).slice(1)) {
    if (!r || r.every((c) => !cleanStr(c))) continue;
    bajadasLog.push({
      fecha: normalizeSheetDate(r[0], false),
      hora: cleanStr(r[1]),
      accion: cleanStr(r[2]),
      usuario: cleanStr(r[3]),
      cuentaGoogle: cleanStr(r[4]),
      ubicacion: cleanStr(r[5]),
      posicion: cleanStr(r[6]),
      nivel: cleanStr(r[7]),
      codigo: cleanCode(r[8]),
      descripcion: cleanStr(r[9]),
      cantidad: cleanNum(r[10], 0),
      fechaProgramada: normalizeSheetDate(r[11], false),
      turno: cleanStr(r[12]),
      tipoRepositor: cleanStr(r[13]),
      responsable: cleanStr(r[14]),
      motivo: cleanStr(r[15]),
    });
  }

  return {
    items,
    positions,
    articleCatalog,
    scheduledReplenishments,
    externalReplenisherRules,
    bajadasLog,
  };
}

export function itemToSheetRow(item: InventoryItem): (string | number)[] {
  return [
    item.id,
    item.Ubicación,
    item.Posicion,
    item.Código,
    item.Descripción,
    item['Fecha de Ingreso'],
    item['Última Actualizacion'],
    item['Stock Actual'],
    item.alertaActiva ? 'SI' : '',
    item.alertaMotivo || '',
    item.alertaFecha || '',
  ];
}

export async function fetchWorkbookViaOAuth(
  spreadsheetId: string,
  accessToken: string
): Promise<FullWorkbookPayload> {
  const ranges = [
    `'${SHEET_TABS.baseDatos}'!A:L`,
    `'${SHEET_TABS.articulos}'!A:G`,
    `'${SHEET_TABS.posiciones}'!A:C`,
    `'${SHEET_TABS.reposicionProgramada}'!A:S`,
    `'${SHEET_TABS.registroBajadas}'!A:P`,
  ];

  const params = new URLSearchParams();
  for (const r of ranges) params.append('ranges', r);
  params.set('valueRenderOption', 'FORMATTED_VALUE');

  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId
    )}/values:batchGet?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Error Google Sheets (${res.status}): ${errText.slice(0, 200)}`);
  }

  const json = await res.json();
  const vr = json.valueRanges || [];
  return parseWorkbookValues({
    baseDatos: vr[0]?.values || [],
    articulos: vr[1]?.values || [],
    posiciones: vr[2]?.values || [],
    reposicionProgramada: vr[3]?.values || [],
    registroBajadas: vr[4]?.values || [],
  });
}

export async function upsertItemsViaOAuth(
  spreadsheetId: string,
  accessToken: string,
  itemsToWrite: InventoryItem[]
): Promise<void> {
  const updates: Array<{ range: string; values: (string | number)[][] }> = [];
  const appends: (string | number)[][] = [];

  for (const item of itemsToWrite) {
    const row = itemToSheetRow(item);
    if (item.sheetRow && item.sheetRow >= 2) {
      updates.push({
        range: `'${SHEET_TABS.baseDatos}'!A${item.sheetRow}:K${item.sheetRow}`,
        values: [row],
      });
    } else {
      appends.push(row);
    }
  }

  if (updates.length > 0) {
    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values:batchUpdate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          valueInputOption: 'USER_ENTERED',
          data: updates,
        }),
      }
    );
    if (!res.ok) {
      throw new Error(`No se pudieron actualizar filas en Google Sheets (${res.status})`);
    }
  }

  if (appends.length > 0) {
    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
        spreadsheetId
      )}/values/${encodeURIComponent(`'${SHEET_TABS.baseDatos}'!A:K`)}:append?valueInputOption=USER_ENTERED`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ values: appends }),
      }
    );
    if (!res.ok) {
      throw new Error(`No se pudieron agregar filas en Google Sheets (${res.status})`);
    }
  }
}

export async function appendBajadaLogViaOAuth(
  spreadsheetId: string,
  accessToken: string,
  entry: BajadaLogEntry
): Promise<void> {
  const row = [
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
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId
    )}/values/${encodeURIComponent(`'${SHEET_TABS.registroBajadas}'!A:P`)}:append?valueInputOption=USER_ENTERED`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values: [row] }),
    }
  );
  if (!res.ok) {
    throw new Error(`No se pudo registrar la bajada en Google Sheets (${res.status})`);
  }
}

export async function fetchWorkbookViaVercelApi(
  spreadsheetId: string
): Promise<FullWorkbookPayload | null> {
  try {
    const res = await fetch(
      `/api/sheets?action=read&spreadsheetId=${encodeURIComponent(spreadsheetId)}`
    );
    if (!res.ok) return null;
    const json = await res.json();
    if (!json.configured || !json.ranges) return null;
    return parseWorkbookValues(json.ranges);
  } catch {
    return null;
  }
}

export async function upsertItemsViaVercelApi(
  spreadsheetId: string,
  itemsToWrite: InventoryItem[]
): Promise<boolean> {
  try {
    const res = await fetch('/api/sheets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'upsertItems',
        spreadsheetId,
        items: itemsToWrite.map((item) => ({
          sheetRow: item.sheetRow ?? null,
          values: itemToSheetRow(item),
        })),
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function appendBajadaLogViaVercelApi(
  spreadsheetId: string,
  entry: BajadaLogEntry
): Promise<boolean> {
  try {
    const res = await fetch('/api/sheets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'appendBajada',
        spreadsheetId,
        values: [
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
        ],
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
