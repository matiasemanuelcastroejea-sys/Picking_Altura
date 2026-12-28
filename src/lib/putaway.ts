import * as XLSX from 'xlsx';
import type { InventoryItem, PositionCatalogSlot } from '../types';
import { lookupArticleCatalogEntry, type ArticleCatalogEntry } from './csv';
import { formatDateISO, formatTimestamp, parseISODateToEpoch } from './fifo';
import {
  classifyWarehouseZone,
  extractPasilloNumber,
  getEffectiveNivel,
  getNivelDisplayInfo,
  getSortableNivel,
  isProvisionalPosition,
  PROVISIONAL_POSITION_NAME,
  type WarehouseZone,
} from './warehouseRules';

export interface IncomingExcelRow {
  rowId: string;
  codigo: string;
  cantidad: number;
  descripcionExcel: string;
  fechaVencimiento: string;
  mergedCount: number;
}

export type SuggestionReason =
  | 'POSICION_PROVISORIA'
  | 'NICHO_PASILLO_1_7'
  | 'PASILLO_1_7_LIBRE'
  | 'REBALSE_PASILLO_8_11'
  | 'DEPOSITO_NIVEL'
  | 'MISMO_PRODUCTO_ACTIVO'
  | 'MISMO_PRODUCTO_HISTORICO'
  | 'POSICION_VACIA'
  | 'BAJA_OCUPACION'
  | 'NUEVA_POSICION';

export interface PositionCandidate {
  key: string; // `${ubicacion}||${posicion}`
  ubicacion: string;
  posicion: string;
  nivel: number | null;
  zone: WarehouseZone;
  stageLabel: string;
  reason: SuggestionReason;
  reasonLabel: string;
  detailText: string;
  isProvisional?: boolean;
  currentStockInSlot: number;
  sameCodeRecordId?: string;
  existingExpiry?: string;
  totalUnitsInPosition: number;
  distinctSkusInPosition: number;
}

export interface PutawayPlanRow {
  rowId: string;
  codigo: string;
  cantidad: number;
  descripcion: string;
  fechaVencimiento: string;
  isKnownInDb: boolean;
  hasPriorHeightPosition: boolean;
  isProvisionalSuggestion: boolean;
  totalWarehouseStock: number;
  mergedCount: number;
  nicheSummary?: string;
  newestActiveSummary?: string;
  candidates: PositionCandidate[];
  selectedCandidateKey: string; // key of chosen PositionCandidate, or 'CUSTOM'
  customUbicacion: string;
  customPosicion: string;
  applied: boolean;
  appliedTimestamp?: string;
  appliedSummary?: string;
}

export type PutawayStrategy = 'nicho_cascada' | 'solo_vacia';

export interface ParsedExcelSheetResult {
  rows: IncomingExcelRow[];
  sheetName: string;
  detectedColumns: {
    codigoCol: string;
    cantidadCol: string;
    isBultosColumn?: boolean;
    descripcionCol?: string;
    vencimientoCol?: string;
  };
  skippedRows: number;
  rawHeaders: string[];
}

function normalizeHeader(h: unknown): string {
  return String(h ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function cleanBarcodeCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '';
    return Math.trunc(val).toString();
  }
  const str = String(val).trim();
  if (!str) return '';
  if (/^\d+[.,]\d+e\+\d+$/i.test(str)) {
    const n = Number(str.replace(',', '.'));
    if (Number.isFinite(n)) return Math.round(n).toString();
  }
  return str.replace(/\s+/g, '');
}

function parseQtyCell(val: unknown): number {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? Math.max(0, Math.round(val)) : 0;
  }
  const str = String(val ?? '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/,/g, '');
  if (!str) return 0;
  const num = Number.parseInt(str, 10);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function parseDateCell(val: unknown): string {
  if (!val) return '';
  if (typeof val === 'number' && val > 20000 && val < 80000) {
    const parsed = XLSX.SSF.parse_date_code(val);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return `${parsed.y}-${String(parsed.m).padStart(2, '0')}-${String(parsed.d).padStart(2, '0')}`;
    }
  }
  const s = String(val).trim();
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (dmy) {
    let d = Number(dmy[1]);
    let m = Number(dmy[2]);
    let y = Number(dmy[3]);
    if (y < 100) y += 2000;
    if (m > 12 && d <= 12) {
      const tmp = d;
      d = m;
      m = tmp;
    }
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  return '';
}

export async function parsePutawayExcelFile(file: File): Promise<ParsedExcelSheetResult> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array', raw: true });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error('El archivo no contiene hojas válidas.');
  }

  const sheet = workbook.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
  const nonEmptyMatrix = matrix.filter(
    (row) => Array.isArray(row) && row.some((cell) => String(cell ?? '').trim() !== '')
  );

  if (nonEmptyMatrix.length === 0) {
    throw new Error('La hoja de Excel está vacía.');
  }

  const firstRow = nonEmptyMatrix[0];
  const normFirst = firstRow.map(normalizeHeader);

  const findHeaderIndex = (patterns: RegExp[]): number => {
    for (let i = 0; i < normFirst.length; i++) {
      if (patterns.some((p) => p.test(normFirst[i]))) return i;
    }
    return -1;
  };

  const detectedCodeIdx = findHeaderIndex([
    /^cod/,
    /codigo/,
    /ean/,
    /barra/,
    /barcode/,
    /sku/,
    /upc/,
  ]);
  const detectedQtyIdx = findHeaderIndex([
    /^cant/,
    /cantidad/,
    /qty/,
    /unidad/,
    /stock/,
    /bulto/,
    /ingreso/,
    /total/,
  ]);
  const detectedDescIdx = findHeaderIndex([/desc/, /prod/, /nombre/, /articulo/, /item/]);
  const detectedVencIdx = findHeaderIndex([/venc/, /vto/, /expir/, /caduc/]);

  const hasHeaderRow = detectedCodeIdx !== -1 || detectedQtyIdx !== -1 || detectedDescIdx !== -1;

  const codeIdx = detectedCodeIdx !== -1 ? detectedCodeIdx : 0;
  const qtyIdx = detectedQtyIdx !== -1 ? detectedQtyIdx : codeIdx === 0 ? 1 : 0;
  const descIdx = detectedDescIdx;
  const vencIdx = detectedVencIdx;

  const startRow = hasHeaderRow ? 1 : 0;
  const rawHeaders = firstRow.map((cell, idx) =>
    hasHeaderRow && String(cell ?? '').trim() ? String(cell).trim() : `Columna ${idx + 1}`
  );

  const consolidated = new Map<string, IncomingExcelRow>();
  let skippedRows = 0;

  for (let r = startRow; r < nonEmptyMatrix.length; r++) {
    const row = nonEmptyMatrix[r];
    const codigo = cleanBarcodeCell(row[codeIdx]);
    const cantidad = parseQtyCell(row[qtyIdx]);
    const descripcionExcel = descIdx !== -1 ? String(row[descIdx] ?? '').trim() : '';
    const fechaVencimiento = vencIdx !== -1 ? parseDateCell(row[vencIdx]) : '';

    if (!codigo || cantidad <= 0) {
      skippedRows++;
      continue;
    }

    const dedupeKey = `${codigo}||${fechaVencimiento}`;
    const existing = consolidated.get(dedupeKey);
    if (existing) {
      existing.cantidad += cantidad;
      existing.mergedCount += 1;
      if (!existing.descripcionExcel && descripcionExcel) {
        existing.descripcionExcel = descripcionExcel;
      }
    } else {
      consolidated.set(dedupeKey, {
        rowId: `xl-${r}-${codigo}`,
        codigo,
        cantidad,
        descripcionExcel,
        fechaVencimiento,
        mergedCount: 1,
      });
    }
  }

  const detectedQtyNorm = qtyIdx >= 0 && qtyIdx < normFirst.length ? normFirst[qtyIdx] : '';
  const isBultosColumn =
    hasHeaderRow &&
    /bulto|caja|pack/.test(detectedQtyNorm) &&
    !/por bulto|x bulto|unidad/.test(detectedQtyNorm);

  return {
    rows: Array.from(consolidated.values()),
    sheetName,
    detectedColumns: {
      codigoCol: rawHeaders[codeIdx] || `Columna ${codeIdx + 1}`,
      cantidadCol: rawHeaders[qtyIdx] || `Columna ${qtyIdx + 1}`,
      isBultosColumn,
      descripcionCol: descIdx !== -1 ? rawHeaders[descIdx] : undefined,
      vencimientoCol: vencIdx !== -1 ? rawHeaders[vencIdx] : undefined,
    },
    skippedRows,
    rawHeaders,
  };
}

interface AisleNicheProfile {
  codes: Set<string>;
  activeCodes: Set<string>;
  fullNiche: Map<string, number>; // rubro||subrubro||marca||submarca -> weight
  rubroMarca: Map<string, number>; // rubro||marca -> weight (definición núcleo de nicho)
  rubroSubrubro: Map<string, number>; // rubro||subrubro -> weight
  rubros: Map<string, number>; // rubro -> weight
  brandSubbrands: Map<string, number>; // marca||submarca -> weight
  brands: Map<string, number>; // marca -> weight
}

interface ProductNiche {
  codigo: string;
  rubro: string;
  subrubro: string;
  marca: string;
  submarca: string;
}

interface NicheMatch {
  rank: number; // 1 = Rubro+Subrubro+Marca+Submarca, 2 = Rubro+Marca, 3 = Rubro+Subrubro, 4 = Rubro, 5 = Marca / mismo código sin taxonomía, 6 = sin nicho
  weight: number;
  label: string;
}

function createEmptyNicheProfile(): AisleNicheProfile {
  return {
    codes: new Set(),
    activeCodes: new Set(),
    fullNiche: new Map(),
    rubroMarca: new Map(),
    rubroSubrubro: new Map(),
    rubros: new Map(),
    brandSubbrands: new Map(),
    brands: new Map(),
  };
}

function addWeight(map: Map<string, number>, key: string, delta: number): void {
  map.set(key, (map.get(key) ?? 0) + delta);
}

function evaluateAisleNicheMatch(
  profile: AisleNicheProfile | undefined,
  niche: ProductNiche
): NicheMatch {
  if (!profile) {
    return { rank: 6, weight: 0, label: 'Sin coincidencia de nicho' };
  }

  if (niche.rubro && niche.subrubro && niche.marca && niche.submarca) {
    const key = `${niche.rubro}||${niche.subrubro}||${niche.marca}||${niche.submarca}`;
    const w = profile.fullNiche.get(key) ?? 0;
    if (w > 0) {
      return {
        rank: 1,
        weight: w,
        label: `Nicho exacto · ${niche.rubro} / ${niche.marca} (${niche.submarca})`,
      };
    }
  }

  if (niche.rubro && niche.marca) {
    const key = `${niche.rubro}||${niche.marca}`;
    const w = profile.rubroMarca.get(key) ?? 0;
    if (w > 0) {
      return {
        rank: 2,
        weight: w,
        label: `Nicho · ${niche.rubro} / ${niche.marca}`,
      };
    }
  }

  if (niche.rubro && niche.subrubro) {
    const key = `${niche.rubro}||${niche.subrubro}`;
    const w = profile.rubroSubrubro.get(key) ?? 0;
    if (w > 0) {
      return {
        rank: 3,
        weight: w,
        label: `Nicho · ${niche.rubro} / ${niche.subrubro}`,
      };
    }
  }

  if (niche.rubro) {
    const w = profile.rubros.get(niche.rubro) ?? 0;
    if (w > 0) {
      return {
        rank: 4,
        weight: w,
        label: `Nicho · Rubro ${niche.rubro}`,
      };
    }
  }

  if (niche.marca && niche.submarca) {
    const key = `${niche.marca}||${niche.submarca}`;
    const w = profile.brandSubbrands.get(key) ?? 0;
    if (w > 0) {
      return {
        rank: 5,
        weight: w,
        label: `Nicho · Marca ${niche.marca} / ${niche.submarca}`,
      };
    }
  }

  if (niche.marca) {
    const w = profile.brands.get(niche.marca) ?? 0;
    if (w > 0) {
      return {
        rank: 5,
        weight: w,
        label: `Nicho · Marca ${niche.marca}`,
      };
    }
  }

  // Respaldo: si el producto no trae taxonomía cargada pero ese código ya estuvo en este pasillo
  if (niche.codigo && profile.codes.has(niche.codigo)) {
    return {
      rank: 5,
      weight: profile.activeCodes.has(niche.codigo) ? 2 : 1,
      label: 'Nicho · Mismo artículo en pasillo',
    };
  }

  return { rank: 6, weight: 0, label: 'Sin coincidencia de nicho' };
}

/**
 * Orden de prioridad diferenciado para INGRESO DE MERCADERÍA:
 * - Nicho = Rubro -> Subrubro -> Marca -> Submarca (núcleo: mismo Rubro + misma Marca).
 * - Caso A (producto SIN posición previa en altura):
 *     Se crea una posición nueva "PROVISORIA" en el pasillo de su nicho (Pasillos 1 al 7),
 *     sin ocupar una posición vacía real, para que figure en Reposición y quede visible
 *     al encargado de depósito para subirlo y asignarle posición definitiva luego.
 * - Caso B (producto CON posición previa en altura):
 *     Etapa 1 (Pasillos 1 al 7 — SOLO dentro de su nicho, sin invadir pasillos ajenos):
 *       Si ya tiene stock activo más viejo, prioriza niveles MÁS ALTOS primero (Nivel 2 -> 1 -> 0)
 *       para que lo viejo quede abajo/accesible. Si su nicho en 1–7 está lleno, salta a Etapa 2.
 *     Etapa 2 (Pasillos 8, 9, 10 y 11):
 *       Primero agrupa con mercadería de su mismo nicho en 8–11.
 *       Si este producto específico YA tiene stock activo en 8–11 -> niveles altos primero (2 -> 1 -> 0).
 *       Si NO tiene stock activo en 8–11 -> niveles bajos primero (0 -> 1 -> 2) y sube a medida que se llenan.
 *     Etapa 3 (DEPÓSITO):
 *       Cuando Pasillos 1–11 están completos, llena en orden Nivel 0 -> 1 -> 2 -> 3 para que lo viejo
 *       quede abajo y lo más nuevo que siga ingresando vaya subiendo hacia arriba.
 */
export function generatePutawayPlan(
  incomingRows: IncomingExcelRow[],
  inventory: InventoryItem[],
  strategy: PutawayStrategy = 'nicho_cascada',
  preferredUbicacion = 'TODAS',
  positionCatalog: PositionCatalogSlot[] = [],
  articleCatalog?: Map<string, ArticleCatalogEntry>
): {
  plan: PutawayPlanRow[];
  stats: {
    emptySlotsTotal: number;
    emptySlotsUsed: number;
    matchedSameProduct: number;
    assignedProvisional: number;
    matchedNicheP17: number;
    assignedOverflowP811: number;
    assignedDeposito: number;
    assignedEmpty: number;
    newCodesCount: number;
    lowOccupancyFallback: number;
  };
} {
  interface SlotMeta {
    key: string;
    ubicacion: string;
    posicion: string;
    nivel: number | null;
    zone: WarehouseZone;
    pasilloNum: number | null;
    totalUnits: number;
    activeRecords: number;
    distinctSkus: Set<string>;
    records: InventoryItem[];
  }

  const slotsMap = new Map<string, SlotMeta>();
  const byCodeMap = new Map<string, InventoryItem[]>();
  const nicheByPasillo17 = new Map<number, AisleNicheProfile>();
  const nicheByPasillo811 = new Map<number, AisleNicheProfile>();

  const ensureSlot = (ubRaw: string, posRaw: string, nivelHint: number | null | undefined): SlotMeta => {
    const ub = ubRaw.trim().toUpperCase() || 'SIN UBICACION';
    const pos = posRaw.trim().toUpperCase() || 'SIN POSICION';
    const key = `${ub}||${pos}`;
    const effNivel = getEffectiveNivel(nivelHint, pos);
    let slot = slotsMap.get(key);
    if (!slot) {
      slot = {
        key,
        ubicacion: ub,
        posicion: pos,
        nivel: effNivel,
        zone: classifyWarehouseZone(ub),
        pasilloNum: extractPasilloNumber(ub),
        totalUnits: 0,
        activeRecords: 0,
        distinctSkus: new Set<string>(),
        records: [],
      };
      slotsMap.set(key, slot);
    } else if (slot.nivel === null && effNivel !== null) {
      slot.nivel = effNivel;
    }
    return slot;
  };

  // Seed empty positions from Google Sheets Posiciones catalog (if present), excluding PROVISORIA
  for (const catSlot of positionCatalog) {
    if (!catSlot.ubicacion || !catSlot.posicion) continue;
    if (isProvisionalPosition(catSlot.posicion)) continue;
    ensureSlot(catSlot.ubicacion, catSlot.posicion, catSlot.nivel);
  }

  const recordNicheIntoProfile = (
    targetMap: Map<number, AisleNicheProfile>,
    pasilloNum: number,
    item: InventoryItem,
    code: string
  ) => {
    let profile = targetMap.get(pasilloNum);
    if (!profile) {
      profile = createEmptyNicheProfile();
      targetMap.set(pasilloNum, profile);
    }
    const weight = item['Stock Actual'] > 0 ? 3 : 1;
    if (code && code !== 'NO DISPONIBLE' && code !== 'ADMIN') {
      profile.codes.add(code);
      if (item['Stock Actual'] > 0) {
        profile.activeCodes.add(code);
      }
    }
    const rubro = (item.RUBRO || '').trim().toUpperCase();
    const subrubro = (item['SUB RUBRO'] || '').trim().toUpperCase();
    const marca = (item.MARCA || '').trim().toUpperCase();
    const submarca = (item.SUBMARCA || '').trim().toUpperCase();

    if (rubro) {
      addWeight(profile.rubros, rubro, weight);
      if (subrubro) addWeight(profile.rubroSubrubro, `${rubro}||${subrubro}`, weight);
      if (marca) addWeight(profile.rubroMarca, `${rubro}||${marca}`, weight);
      if (subrubro && marca && submarca) {
        addWeight(profile.fullNiche, `${rubro}||${subrubro}||${marca}||${submarca}`, weight);
      }
    }
    if (marca) {
      addWeight(profile.brands, marca, weight);
      if (submarca) addWeight(profile.brandSubbrands, `${marca}||${submarca}`, weight);
    }
  };

  // Index all inventory rows + build niche profiles for Pasillos 1..7 and Pasillos 8..11
  for (const item of inventory) {
    const slot = ensureSlot(item.Ubicación, item.Posicion, item.nivel);
    slot.records.push(item);
    slot.totalUnits += item['Stock Actual'];
    if (item['Stock Actual'] > 0) {
      slot.activeRecords += 1;
      slot.distinctSkus.add(item.Código.trim());
    }

    const code = item.Código.trim();
    if (code) {
      let list = byCodeMap.get(code);
      if (!list) {
        list = [];
        byCodeMap.set(code, list);
      }
      list.push(item);
    }

    if (slot.pasilloNum !== null) {
      if (slot.zone === 'PASILLO_1_7') {
        recordNicheIntoProfile(nicheByPasillo17, slot.pasilloNum, item, code);
      } else if (slot.zone === 'PASILLO_8_11') {
        recordNicheIntoProfile(nicheByPasillo811, slot.pasilloNum, item, code);
      }
    }
  }

  const allSlots = Array.from(slotsMap.values()).filter(
    (s) =>
      s.ubicacion !== 'SIN UBICACION' &&
      s.posicion !== 'SIN POSICION' &&
      !isProvisionalPosition(s.posicion)
  );
  const allEmptySlots = allSlots.filter((s) => s.totalUnits === 0);
  const allOccupiedSlots = allSlots.filter((s) => s.totalUnits > 0);

  const reservedEmptyKeys = new Set<string>();
  const reservedFallbackKeys = new Set<string>();

  let matchedSameProduct = 0;
  let assignedProvisional = 0;
  let matchedNicheP17 = 0;
  let assignedOverflowP811 = 0;
  let assignedDeposito = 0;
  let assignedEmpty = 0;
  let newCodesCount = 0;
  let lowOccupancyFallback = 0;

  /**
   * Nivel ordenable descendente (más alto primero: 3 -> 2 -> 1 -> 0; sin nivel al final).
   * Se usa cuando ya existe stock viejo del producto para que lo más nuevo quede arriba/inaccesible.
   */
  const getHighFirstNivelRank = (nivel: number | null | undefined, posicion: string): number => {
    const eff = getEffectiveNivel(nivel, posicion);
    if (eff === null) return 99;
    return 10 - eff; // Nivel 3 -> 7, Nivel 2 -> 8, Nivel 1 -> 9, Nivel 0 -> 10
  };

  const getZoneDepthForPutaway = (zone: WarehouseZone): number => {
    if (zone === 'DEPOSITO') return 2;
    if (zone === 'PASILLO_8_11') return 1;
    if (zone === 'PASILLO_1_7') return 0;
    return -1;
  };

  interface PutawaySlotCompareOpts {
    preferHighInP17: boolean;
    preferHighInP811: boolean;
    minStageFloor: number; // 0 = P1-7, 1 = P8-11, 2 = DEPOSITO (no retroceder hacia zonas anteriores al lote más nuevo)
    newestActiveZone: WarehouseZone | null;
    newestActivePasilloNum: number | null;
    newestActiveLabel?: string;
  }

  /**
   * Determina la etapa natural del slot en la cascada:
   * - 0: Pasillos 1–7 SOLO SI coincide con el nicho del producto (NUNCA invade pasillos ajenos del 1–7)
   * - 1: Pasillos 8–11 (agrupando con nicho si existe)
   * - 2: DEPÓSITO (Nivel 0 -> 1 -> 2 -> 3)
   * - 3: Pasillos 1–7 de otro nicho (solo último recurso)
   * - 4: Otras ubicaciones
   */
  const getNaturalSlotStage = (slot: SlotMeta, niche: ProductNiche): number => {
    if (slot.zone === 'PASILLO_1_7') {
      const m = evaluateAisleNicheMatch(
        slot.pasilloNum !== null ? nicheByPasillo17.get(slot.pasilloNum) : undefined,
        niche
      );
      return m.rank <= 5 ? 0 : 3;
    }
    if (slot.zone === 'PASILLO_8_11') return 1;
    if (slot.zone === 'DEPOSITO') return 2;
    return 4;
  };

  /**
   * Etapa efectiva aplicando el piso estricto del lote más nuevo (minStageFloor):
   * Si el último ingreso activo está en PASILLO 8 (minStageFloor = 1), cualquier slot vacío de P1–7
   * se relega al final (etapa 5) para NO saltear el orden cronológico hacia atrás.
   */
  const getSlotStagePriority = (
    slot: SlotMeta,
    niche: ProductNiche,
    minStageFloor: number
  ): number => {
    const natural = getNaturalSlotStage(slot, niche);
    if (natural < minStageFloor) {
      return 5 + natural;
    }
    return natural;
  };

  const comparePutawaySlot = (
    a: SlotMeta,
    b: SlotMeta,
    niche: ProductNiche,
    opts: PutawaySlotCompareOpts
  ): number => {
    if (preferredUbicacion !== 'TODAS') {
      const aPref = a.ubicacion === preferredUbicacion ? 0 : 1;
      const bPref = b.ubicacion === preferredUbicacion ? 0 : 1;
      if (aPref !== bPref) return aPref - bPref;
    }

    const stageA = getSlotStagePriority(a, niche, opts.minStageFloor);
    const stageB = getSlotStagePriority(b, niche, opts.minStageFloor);
    if (stageA !== stageB) return stageA - stageB;

    // Etapa 1: Pasillos 1 al 7 dentro de SU nicho
    if (stageA === 0 && stageB === 0) {
      const matchA = evaluateAisleNicheMatch(
        a.pasilloNum !== null ? nicheByPasillo17.get(a.pasilloNum) : undefined,
        niche
      );
      const matchB = evaluateAisleNicheMatch(
        b.pasilloNum !== null ? nicheByPasillo17.get(b.pasilloNum) : undefined,
        niche
      );
      if (matchA.rank !== matchB.rank) return matchA.rank - matchB.rank;

      // Si el último ingreso activo está en un pasillo puntual del 1–7, priorizar seguir en ese mismo pasillo
      if (opts.newestActiveZone === 'PASILLO_1_7' && opts.newestActivePasilloNum !== null) {
        const sameNewestA = a.pasilloNum === opts.newestActivePasilloNum ? 0 : 1;
        const sameNewestB = b.pasilloNum === opts.newestActivePasilloNum ? 0 : 1;
        if (sameNewestA !== sameNewestB) return sameNewestA - sameNewestB;
      }

      if (matchA.weight !== matchB.weight) return matchB.weight - matchA.weight;

      const pA = a.pasilloNum ?? 99;
      const pB = b.pasilloNum ?? 99;
      if (pA !== pB) return pA - pB;

      // Si ya existe stock más viejo del artículo, prioriza posiciones MÁS ALTAS (Nivel 2 -> 1 -> 0)
      const nivA = opts.preferHighInP17
        ? getHighFirstNivelRank(a.nivel, a.posicion)
        : getSortableNivel(a.nivel, a.posicion);
      const nivB = opts.preferHighInP17
        ? getHighFirstNivelRank(b.nivel, b.posicion)
        : getSortableNivel(b.nivel, b.posicion);
      if (nivA !== nivB) return nivA - nivB;

      return a.posicion.localeCompare(b.posicion, undefined, { numeric: true });
    }

    // Etapa 2: Pasillos 8, 9, 10 y 11
    if (stageA === 1 && stageB === 1) {
      // Si el último ingreso activo está en un pasillo puntual del 8–11, seguir primero en ese mismo pasillo
      if (opts.newestActiveZone === 'PASILLO_8_11' && opts.newestActivePasilloNum !== null) {
        const sameNewestA = a.pasilloNum === opts.newestActivePasilloNum ? 0 : 1;
        const sameNewestB = b.pasilloNum === opts.newestActivePasilloNum ? 0 : 1;
        if (sameNewestA !== sameNewestB) return sameNewestA - sameNewestB;
      }

      const matchA = evaluateAisleNicheMatch(
        a.pasilloNum !== null ? nicheByPasillo811.get(a.pasilloNum) : undefined,
        niche
      );
      const matchB = evaluateAisleNicheMatch(
        b.pasilloNum !== null ? nicheByPasillo811.get(b.pasilloNum) : undefined,
        niche
      );
      const hasNicheA = matchA.rank <= 5;
      const hasNicheB = matchB.rank <= 5;

      // Primero juntar con mercadería de su mismo nicho si existe en 8–11
      if (hasNicheA !== hasNicheB) return hasNicheA ? -1 : 1;
      if (hasNicheA && hasNicheB) {
        if (matchA.rank !== matchB.rank) return matchA.rank - matchB.rank;
        if (matchA.weight !== matchB.weight) return matchB.weight - matchA.weight;
      }

      // Nivel en 8–11:
      // - Si el producto específico YA tiene stock activo en 8–11 -> alto primero (2 -> 1 -> 0) para proteger lo viejo
      // - Si el producto específico NO está aún en 8–11 -> bajo primero (0 -> 1 -> 2) y sube al llenarse
      const nivA = opts.preferHighInP811
        ? getHighFirstNivelRank(a.nivel, a.posicion)
        : getSortableNivel(a.nivel, a.posicion);
      const nivB = opts.preferHighInP811
        ? getHighFirstNivelRank(b.nivel, b.posicion)
        : getSortableNivel(b.nivel, b.posicion);
      if (nivA !== nivB) return nivA - nivB;

      const pA = a.pasilloNum ?? 99;
      const pB = b.pasilloNum ?? 99;
      if (pA !== pB) return pA - pB;

      return a.posicion.localeCompare(b.posicion, undefined, { numeric: true });
    }

    // Etapa 3: Depósito -> Nivel 0 -> 1 -> 2 -> 3 (llena piso primero y lo más nuevo va subiendo)
    if (stageA === 2 && stageB === 2) {
      const nivA = getSortableNivel(a.nivel, a.posicion);
      const nivB = getSortableNivel(b.nivel, b.posicion);
      if (nivA !== nivB) return nivA - nivB;

      return a.posicion.localeCompare(b.posicion, undefined, { numeric: true });
    }

    // Último recurso (otro nicho o zona anterior fuera de orden)
    const nivA = getSortableNivel(a.nivel, a.posicion);
    const nivB = getSortableNivel(b.nivel, b.posicion);
    if (nivA !== nivB) return nivA - nivB;

    const ubCmp = a.ubicacion.localeCompare(b.ubicacion, undefined, { numeric: true });
    if (ubCmp !== 0) return ubCmp;
    return a.posicion.localeCompare(b.posicion, undefined, { numeric: true });
  };

  /**
   * Para Caso A (producto sin posición previa en altura): encuentra el pasillo 1–7 de su nicho
   * para crear allí la posición PROVISORIA.
   */
  const findBestProvisionalAisleP17 = (
    niche: ProductNiche
  ): { ubicacion: string; matchLabel: string } => {
    if (preferredUbicacion !== 'TODAS' && classifyWarehouseZone(preferredUbicacion) === 'PASILLO_1_7') {
      const pNum = extractPasilloNumber(preferredUbicacion);
      const m = evaluateAisleNicheMatch(
        pNum !== null ? nicheByPasillo17.get(pNum) : undefined,
        niche
      );
      return {
        ubicacion: preferredUbicacion,
        matchLabel: m.rank <= 5 ? m.label : `Pasillo seleccionado (${preferredUbicacion})`,
      };
    }

    let bestPasillo: number | null = null;
    let bestMatch: NicheMatch = { rank: 99, weight: -1, label: 'Sin nicho registrado en P1–7' };

    for (let p = 1; p <= 7; p++) {
      const profile = nicheByPasillo17.get(p);
      if (!profile) continue;
      const m = evaluateAisleNicheMatch(profile, niche);
      if (m.rank > 5) continue;
      if (
        bestPasillo === null ||
        m.rank < bestMatch.rank ||
        (m.rank === bestMatch.rank && m.weight > bestMatch.weight) ||
        (m.rank === bestMatch.rank && m.weight === bestMatch.weight && p < bestPasillo)
      ) {
        bestPasillo = p;
        bestMatch = m;
      }
    }

    if (bestPasillo !== null) {
      return {
        ubicacion: `PASILLO ${bestPasillo}`,
        matchLabel: bestMatch.label,
      };
    }

    // Fallback: primer pasillo disponible del 1 al 7 en la base (o PASILLO 1)
    const existingP17 = Array.from(nicheByPasillo17.keys()).sort((a, b) => a - b);
    const fallbackNum = existingP17[0] ?? 1;
    return {
      ubicacion: `PASILLO ${fallbackNum}`,
      matchLabel: 'Sin nicho previo en P1–7 (asignación inicial)',
    };
  };

  const buildEmptyCandidate = (
    s: SlotMeta,
    niche: ProductNiche,
    isSharedReservation: boolean,
    opts: PutawaySlotCompareOpts
  ): PositionCandidate => {
    const nivelInfo = getNivelDisplayInfo(s.nivel, s.posicion);
    const sharedNote = isSharedReservation ? ' · Compartida con otro ítem del lote' : '';
    const naturalStage = getNaturalSlotStage(s, niche);

    // Si este slot pertenece a una zona ANTERIOR al lote más nuevo, marcarlo como respaldo fuera de orden
    if (naturalStage < opts.minStageFloor) {
      return {
        key: s.key,
        ubicacion: s.ubicacion,
        posicion: s.posicion,
        nivel: s.nivel,
        zone: s.zone,
        stageLabel: `Respaldo · Zona anterior (${s.ubicacion})`,
        reason: s.zone === 'PASILLO_1_7' ? 'PASILLO_1_7_LIBRE' : 'POSICION_VACIA',
        reasonLabel: 'Respaldo (zona anterior al último lote)',
        detailText: `No se prioriza para respetar orden estricto: el último ingreso activo está en ${
          opts.newestActiveLabel || 'zona posterior'
        } (${nivelInfo.shortLabel})${sharedNote}`,
        currentStockInSlot: 0,
        totalUnitsInPosition: 0,
        distinctSkusInPosition: 0,
      };
    }

    if (s.zone === 'PASILLO_1_7') {
      const match = evaluateAisleNicheMatch(
        s.pasilloNum !== null ? nicheByPasillo17.get(s.pasilloNum) : undefined,
        niche
      );
      const isNicheHit = match.rank <= 5;
      if (isNicheHit) {
        return {
          key: s.key,
          ubicacion: s.ubicacion,
          posicion: s.posicion,
          nivel: s.nivel,
          zone: s.zone,
          stageLabel: `Etapa 1 · Nicho (${s.ubicacion})`,
          reason: 'NICHO_PASILLO_1_7',
          reasonLabel: match.label,
          detailText: `${
            opts.preferHighInP17
              ? 'Posición vacía en su nicho (prioriza altura para proteger lo viejo)'
              : 'Posición vacía en su nicho'
          } (${nivelInfo.shortLabel}) en ${s.ubicacion}${sharedNote}`,
          currentStockInSlot: 0,
          totalUnitsInPosition: 0,
          distinctSkusInPosition: 0,
        };
      }
      return {
        key: s.key,
        ubicacion: s.ubicacion,
        posicion: s.posicion,
        nivel: s.nivel,
        zone: s.zone,
        stageLabel: `Respaldo · ${s.ubicacion} (otro nicho)`,
        reason: 'PASILLO_1_7_LIBRE',
        reasonLabel: 'Pasillo 1–7 libre (otro nicho)',
        detailText: `Solo respaldo final — ${s.ubicacion} (${nivelInfo.shortLabel})${sharedNote}`,
        currentStockInSlot: 0,
        totalUnitsInPosition: 0,
        distinctSkusInPosition: 0,
      };
    }

    if (s.zone === 'PASILLO_8_11') {
      const match811 = evaluateAisleNicheMatch(
        s.pasilloNum !== null ? nicheByPasillo811.get(s.pasilloNum) : undefined,
        niche
      );
      const hasNiche811 = match811.rank <= 5;
      const sameAsNewestAisle =
        opts.newestActiveZone === 'PASILLO_8_11' &&
        opts.newestActivePasilloNum !== null &&
        s.pasilloNum === opts.newestActivePasilloNum;
      const levelStrategyText = opts.preferHighInP811
        ? 'ya hay stock en P8–11 → altura primero'
        : 'sin stock en P8–11 → piso/bajo primero y sube';
      return {
        key: s.key,
        ubicacion: s.ubicacion,
        posicion: s.posicion,
        nivel: s.nivel,
        zone: s.zone,
        stageLabel: sameAsNewestAisle
          ? `Etapa 2 · Mismo pasillo del último ingreso (${s.ubicacion})`
          : hasNiche811
          ? `Etapa 2 · Nicho P8–11 (${nivelInfo.shortLabel})`
          : `Etapa 2 · Rebalse P8–11 (${nivelInfo.shortLabel})`,
        reason: 'REBALSE_PASILLO_8_11',
        reasonLabel: sameAsNewestAisle
          ? `Continúa en ${s.ubicacion} (zona último lote) · ${nivelInfo.shortLabel}`
          : hasNiche811
          ? `Agrupa nicho en ${s.ubicacion} · ${nivelInfo.shortLabel}`
          : `Rebalse P8–11 · ${nivelInfo.shortLabel}`,
        detailText: `${
          sameAsNewestAisle
            ? `Posición vacía en el mismo pasillo del último ingreso (${opts.newestActiveLabel})`
            : hasNiche811
            ? `${match811.label} en ${s.ubicacion}`
            : `Sin lugar en nicho P1–7 → ${s.ubicacion}`
        } (${levelStrategyText})${sharedNote}`,
        currentStockInSlot: 0,
        totalUnitsInPosition: 0,
        distinctSkusInPosition: 0,
      };
    }

    if (s.zone === 'DEPOSITO') {
      return {
        key: s.key,
        ubicacion: s.ubicacion,
        posicion: s.posicion,
        nivel: s.nivel,
        zone: s.zone,
        stageLabel: `Etapa 3 · Depósito (${nivelInfo.shortLabel})`,
        reason: 'DEPOSITO_NIVEL',
        reasonLabel: `Depósito · ${nivelInfo.shortLabel}`,
        detailText: `${
          opts.minStageFloor >= 2
            ? `Continúa en Depósito junto al último ingreso (${opts.newestActiveLabel})`
            : 'Pasillos 1–11 completos → Depósito'
        } (${nivelInfo.label}, llena desde Piso hacia arriba dejando lo más nuevo arriba)${sharedNote}`,
        currentStockInSlot: 0,
        totalUnitsInPosition: 0,
        distinctSkusInPosition: 0,
      };
    }

    return {
      key: s.key,
      ubicacion: s.ubicacion,
      posicion: s.posicion,
      nivel: s.nivel,
      zone: s.zone,
      stageLabel: `Auxiliar (${s.ubicacion})`,
      reason: 'POSICION_VACIA',
      reasonLabel: 'Posición vacía',
      detailText: `Posición vacía (${nivelInfo.shortLabel})${sharedNote}`,
      currentStockInSlot: 0,
      totalUnitsInPosition: 0,
      distinctSkusInPosition: 0,
    };
  };

  const plan: PutawayPlanRow[] = incomingRows.map((row) => {
    const cleanCode = row.codigo.trim();
    const matches = byCodeMap.get(cleanCode) ?? [];
    const catalogEntry = lookupArticleCatalogEntry(articleCatalog, cleanCode);
    const isKnownInDb = matches.length > 0 || Boolean(catalogEntry);
    if (!isKnownInDb) newCodesCount++;

    const knownDesc =
      matches.find((m) => m.Descripción.trim() !== '')?.Descripción ||
      catalogEntry?.descripcion ||
      row.descripcionExcel ||
      '';
    const totalWarehouseStock = matches.reduce((sum, m) => sum + m['Stock Actual'], 0);

    // ¿Este código ya tuvo alguna posición real asignada en altura (Pasillos 1–11 o Depósito, excluyendo PROVISORIA)?
    const hasPriorHeightPosition = matches.some(
      (m) =>
        !isProvisionalPosition(m.Posicion) &&
        classifyWarehouseZone(m.Ubicación) !== 'OTRA'
    );

    // Ordenar lotes activos reales por Fecha de Ingreso MÁS NUEVA primero;
    // ante igual fecha, priorizar la zona más avanzada (DEPOSITO > P8-11 > P1-7) y el nivel más alto (N3 > N2 > N1 > N0).
    const activeRealMatches = matches
      .filter((m) => m['Stock Actual'] > 0 && !isProvisionalPosition(m.Posicion))
      .sort((a, b) => {
        const ingA = parseISODateToEpoch(a['Fecha de Ingreso']) ?? 0;
        const ingB = parseISODateToEpoch(b['Fecha de Ingreso']) ?? 0;
        if (ingA !== ingB) return ingB - ingA;

        const depthA = getZoneDepthForPutaway(classifyWarehouseZone(a.Ubicación));
        const depthB = getZoneDepthForPutaway(classifyWarehouseZone(b.Ubicación));
        if (depthA !== depthB) return depthB - depthA;

        const nivA = getHighFirstNivelRank(a.nivel, a.Posicion);
        const nivB = getHighFirstNivelRank(b.nivel, b.Posicion);
        if (nivA !== nivB) return nivA - nivB;

        if (a['Stock Actual'] !== b['Stock Actual']) {
          return b['Stock Actual'] - a['Stock Actual'];
        }
        return `${a.Ubicación}-${a.Posicion}`.localeCompare(`${b.Ubicación}-${b.Posicion}`, undefined, {
          numeric: true,
        });
      });

    const newestActiveLot = activeRealMatches[0] ?? null;
    const newestActiveZone = newestActiveLot
      ? classifyWarehouseZone(newestActiveLot.Ubicación)
      : null;
    const newestActivePasilloNum = newestActiveLot
      ? extractPasilloNumber(newestActiveLot.Ubicación)
      : null;

    // Piso estricto de zona según el último ingreso activo (NO se retrocede a zonas anteriores)
    const minStageFloor =
      newestActiveZone === 'DEPOSITO'
        ? 2
        : newestActiveZone === 'PASILLO_8_11'
        ? 1
        : 0;

    const newestActiveLabel = newestActiveLot
      ? `${newestActiveLot.Ubicación} · ${newestActiveLot.Posicion} (Ing. ${newestActiveLot['Fecha de Ingreso']})`
      : undefined;
    const newestActiveSummary = newestActiveLot
      ? `Último ingreso activo: ${newestActiveLot.Ubicación} · ${newestActiveLot.Posicion} (${newestActiveLot['Fecha de Ingreso']} · ${newestActiveLot['Stock Actual'].toLocaleString('es-AR')} u.)`
      : undefined;

    const hasActiveStockInWarehouse = activeRealMatches.length > 0;
    const hasActiveStockInPasillos811 = activeRealMatches.some(
      (m) => classifyWarehouseZone(m.Ubicación) === 'PASILLO_8_11'
    );

    const sampleWithTax = matches.find((m) => m.RUBRO || m.MARCA) ?? matches[0];
    const productNiche: ProductNiche = {
      codigo: cleanCode,
      rubro: (sampleWithTax?.RUBRO || catalogEntry?.RUBRO || '').trim().toUpperCase(),
      subrubro: (
        sampleWithTax?.['SUB RUBRO'] ||
        catalogEntry?.['SUB RUBRO'] ||
        ''
      )
        .trim()
        .toUpperCase(),
      marca: (sampleWithTax?.MARCA || catalogEntry?.MARCA || '').trim().toUpperCase(),
      submarca: (sampleWithTax?.SUBMARCA || catalogEntry?.SUBMARCA || '').trim().toUpperCase(),
    };

    const nicheParts = [
      productNiche.rubro,
      productNiche.subrubro,
      productNiche.marca,
      productNiche.submarca,
    ].filter(Boolean);
    const nicheSummary = nicheParts.length > 0 ? nicheParts.join(' · ') : undefined;

    const slotCompareOpts: PutawaySlotCompareOpts = {
      preferHighInP17: hasActiveStockInWarehouse,
      preferHighInP811: hasActiveStockInPasillos811,
      minStageFloor,
      newestActiveZone,
      newestActivePasilloNum,
      newestActiveLabel,
    };

    // Caso A: Producto sin posición previa en altura -> crea recomendación de posición PROVISORIA en su pasillo nicho (1–7)
    let provisionalCandidate: PositionCandidate | null = null;
    if (!hasPriorHeightPosition) {
      const targetAisle = findBestProvisionalAisleP17(productNiche);
      provisionalCandidate = {
        key: `${targetAisle.ubicacion}||${PROVISIONAL_POSITION_NAME}`,
        ubicacion: targetAisle.ubicacion,
        posicion: PROVISIONAL_POSITION_NAME,
        nivel: null,
        zone: classifyWarehouseZone(targetAisle.ubicacion),
        stageLabel: `Provisoria · ${targetAisle.ubicacion}`,
        reason: 'POSICION_PROVISORIA',
        reasonLabel: 'Posición PROVISORIA (pendiente subir)',
        detailText: `Sin posición previa en altura · ${targetAisle.matchLabel}. Se crea posición PROVISORIA en ${targetAisle.ubicacion} para que figure en Reposición y quede pendiente de subir a altura.`,
        isProvisional: true,
        currentStockInSlot: 0,
        totalUnitsInPosition: 0,
        distinctSkusInPosition: 0,
      };
    }

    // 1) Empty real rack slots ranked strictly respecting minStageFloor (nunca saltea hacia atrás del lote más nuevo)
    const unreservedEmpty = allEmptySlots
      .filter((s) => !reservedEmptyKeys.has(s.key))
      .sort((a, b) => comparePutawaySlot(a, b, productNiche, slotCompareOpts));

    const emptyPool =
      unreservedEmpty.length > 0
        ? unreservedEmpty
        : [...allEmptySlots].sort((a, b) =>
            comparePutawaySlot(a, b, productNiche, slotCompareOpts)
          );

    const emptyCandidates: PositionCandidate[] = emptyPool
      .slice(0, 8)
      .map((s) =>
        buildEmptyCandidate(s, productNiche, reservedEmptyKeys.has(s.key), slotCompareOpts)
      );

    // 2) Same-product candidates ordered strictly by newest Fecha de Ingreso first (and deepest zone / highest level on ties)
    const sameActiveCandidates: PositionCandidate[] = [];
    const sameHistoricalCandidates: PositionCandidate[] = [];
    const seenSlotForCode = new Set<string>();

    const sortedMatches = [...matches]
      .filter((m) => !isProvisionalPosition(m.Posicion))
      .sort((a, b) => {
        if (preferredUbicacion !== 'TODAS') {
          const aPref = a.Ubicación === preferredUbicacion ? 0 : 1;
          const bPref = b.Ubicación === preferredUbicacion ? 0 : 1;
          if (aPref !== bPref) return aPref - bPref;
        }
        if ((a['Stock Actual'] > 0 ? 0 : 1) !== (b['Stock Actual'] > 0 ? 0 : 1)) {
          return a['Stock Actual'] > 0 ? -1 : 1;
        }
        // Orden estricto: lote con Fecha de Ingreso MÁS NUEVA primero
        const ingA = parseISODateToEpoch(a['Fecha de Ingreso']) ?? 0;
        const ingB = parseISODateToEpoch(b['Fecha de Ingreso']) ?? 0;
        if (ingA !== ingB) return ingB - ingA;

        // Ante igual fecha, zona más avanzada (Depósito > P8-11 > P1-7) y nivel más alto
        const depthA = getZoneDepthForPutaway(classifyWarehouseZone(a.Ubicación));
        const depthB = getZoneDepthForPutaway(classifyWarehouseZone(b.Ubicación));
        if (depthA !== depthB) return depthB - depthA;

        const nivA = getHighFirstNivelRank(a.nivel, a.Posicion);
        const nivB = getHighFirstNivelRank(b.nivel, b.Posicion);
        if (nivA !== nivB) return nivA - nivB;

        if (a['Stock Actual'] !== b['Stock Actual']) {
          return b['Stock Actual'] - a['Stock Actual'];
        }
        return `${a.Ubicación}-${a.Posicion}`.localeCompare(`${b.Ubicación}-${b.Posicion}`, undefined, {
          numeric: true,
        });
      });

    for (const m of sortedMatches) {
      const slotKey = `${m.Ubicación.toUpperCase()}||${m.Posicion.toUpperCase()}`;
      if (seenSlotForCode.has(slotKey)) continue;
      seenSlotForCode.add(slotKey);

      const slotMeta = slotsMap.get(slotKey);
      const isWholeSlotEmpty = (slotMeta?.totalUnits ?? 0) === 0;
      const slotNivel = slotMeta?.nivel ?? getEffectiveNivel(m.nivel, m.Posicion);
      const nivelInfo = getNivelDisplayInfo(slotNivel, m.Posicion);
      const zone = slotMeta?.zone ?? classifyWarehouseZone(m.Ubicación);

      if (m['Stock Actual'] > 0) {
        const activeLotsInSlot = (slotMeta?.records ?? []).filter(
          (r) => r.Código.trim() === cleanCode && r['Stock Actual'] > 0
        );
        const totalSameCodeInSlot = activeLotsInSlot.reduce((sum, r) => sum + r['Stock Actual'], 0);
        const lotCountLabel =
          activeLotsInSlot.length > 1 ? ` en ${activeLotsInSlot.length} lotes` : '';
        const isTopNewest = sameActiveCandidates.length === 0;

        sameActiveCandidates.push({
          key: slotKey,
          ubicacion: m.Ubicación,
          posicion: m.Posicion,
          nivel: slotNivel,
          zone,
          stageLabel: isTopNewest
            ? `1° Orden estricto · Lote más nuevo (${nivelInfo.shortLabel})`
            : `Mismo producto · Lote anterior (${nivelInfo.shortLabel})`,
          reason: 'MISMO_PRODUCTO_ACTIVO',
          reasonLabel: isTopNewest
            ? 'Con el último ingreso (lote más nuevo)'
            : 'Misma mercadería (lote anterior)',
          detailText: `${
            isTopNewest ? 'Último ingreso registrado' : 'Lote previo'
          }: ${m['Fecha de Ingreso']} en ${m.Ubicación} (${nivelInfo.shortLabel}) · Tiene ${totalSameCodeInSlot.toLocaleString('es-AR')} u.${lotCountLabel}${
            m['Fecha de Vencimiento'] ? ` · Vto ${m['Fecha de Vencimiento']}` : ''
          }`,
          currentStockInSlot: totalSameCodeInSlot,
          sameCodeRecordId: m.id,
          existingExpiry: m['Fecha de Vencimiento'] || undefined,
          totalUnitsInPosition: slotMeta?.totalUnits ?? totalSameCodeInSlot,
          distinctSkusInPosition: slotMeta?.distinctSkus.size ?? 1,
        });
      } else if (!isWholeSlotEmpty) {
        sameHistoricalCandidates.push({
          key: slotKey,
          ubicacion: m.Ubicación,
          posicion: m.Posicion,
          nivel: slotNivel,
          zone,
          stageLabel: `Posición habitual (${nivelInfo.shortLabel})`,
          reason: 'MISMO_PRODUCTO_HISTORICO',
          reasonLabel: 'Posición habitual (stock 0)',
          detailText: `Este código ya figuraba aquí en 0 u. (${nivelInfo.shortLabel} · ${slotMeta?.distinctSkus.size ?? 0} otros SKU activos)`,
          currentStockInSlot: 0,
          sameCodeRecordId: m.id,
          totalUnitsInPosition: slotMeta?.totalUnits ?? 0,
          distinctSkusInPosition: slotMeta?.distinctSkus.size ?? 0,
        });
      }
    }

    // 3) Low-occupancy fallback slots ordered by the SAME Zone/Level cascade (respecting minStageFloor)
    const unreservedLow = allOccupiedSlots
      .filter((s) => !reservedFallbackKeys.has(s.key) && !seenSlotForCode.has(s.key))
      .sort((a, b) => {
        const cascadeCmp = comparePutawaySlot(a, b, productNiche, slotCompareOpts);
        if (cascadeCmp !== 0) return cascadeCmp;
        if (a.distinctSkus.size !== b.distinctSkus.size) {
          return a.distinctSkus.size - b.distinctSkus.size;
        }
        return a.totalUnits - b.totalUnits;
      });

    const lowCandidates: PositionCandidate[] = unreservedLow.slice(0, 4).map((s) => {
      const nivelInfo = getNivelDisplayInfo(s.nivel, s.posicion);
      return {
        key: s.key,
        ubicacion: s.ubicacion,
        posicion: s.posicion,
        nivel: s.nivel,
        zone: s.zone,
        stageLabel: `Baja ocupación (${nivelInfo.shortLabel})`,
        reason: 'BAJA_OCUPACION',
        reasonLabel: 'Baja ocupación (respaldo)',
        detailText: `${s.ubicacion} · ${nivelInfo.shortLabel} · Poca carga (${s.totalUnits.toLocaleString('es-AR')} u. · ${s.distinctSkus.size} SKU)`,
        currentStockInSlot: 0,
        totalUnitsInPosition: s.totalUnits,
        distinctSkusInPosition: s.distinctSkus.size,
      };
    });

    // Separar lotes activos que respetan el piso de zona (zona del último ingreso o posterior)
    // de lotes anteriores que quedaron en zonas previas (para que NUNCA salteen por delante de las vacías de la zona actual)
    const sameActiveCurrentOrForward = sameActiveCandidates.filter(
      (c) => getZoneDepthForPutaway(c.zone) >= minStageFloor
    );
    const sameActiveEarlierZone = sameActiveCandidates.filter(
      (c) => getZoneDepthForPutaway(c.zone) < minStageFloor
    );

    // Order candidates according to selected strategy & Case A / Case B
    let orderedCandidates: PositionCandidate[];
    if (provisionalCandidate) {
      // Caso A: Sin posición previa en altura -> siempre recomienda PROVISORIA en su pasillo nicho P1–7 primero
      orderedCandidates = [
        provisionalCandidate,
        ...emptyCandidates,
        ...lowCandidates,
      ];
    } else if (strategy === 'solo_vacia') {
      // Modo "Posición vacía": busca posición vacía primero, pero SIEMPRE desde la zona del último ingreso (sin retroceder)
      orderedCandidates = [
        ...emptyCandidates,
        ...sameActiveCurrentOrForward,
        ...sameActiveEarlierZone,
        ...sameHistoricalCandidates,
        ...lowCandidates,
      ];
    } else {
      // Modo por defecto ('nicho_cascada' — Orden estricto):
      // Si el artículo ya tiene stock activo -> 1° donde está su ÚLTIMO INGRESO (lote más nuevo),
      // 2° posiciones vacías desde esa zona en adelante (nunca retrocede a zonas anteriores),
      // 3° lotes previos en zonas anteriores solo como último respaldo.
      // Si NO tiene stock activo (agotado en 0) -> arranca desde Nicho P1–7 -> P8–11 -> Depósito.
      orderedCandidates =
        sameActiveCurrentOrForward.length > 0
          ? [
              ...sameActiveCurrentOrForward,
              ...emptyCandidates,
              ...sameActiveEarlierZone,
              ...sameHistoricalCandidates,
              ...lowCandidates,
            ]
          : [
              ...emptyCandidates,
              ...sameActiveEarlierZone,
              ...sameHistoricalCandidates,
              ...lowCandidates,
            ];
    }

    const dedupedCandidates: PositionCandidate[] = [];
    const usedKeys = new Set<string>();
    for (const c of orderedCandidates) {
      if (usedKeys.has(c.key)) continue;
      usedKeys.add(c.key);
      dedupedCandidates.push(c);
    }

    const best = dedupedCandidates[0];
    let selectedKey = 'CUSTOM';

    if (best) {
      selectedKey = best.key;
      if (best.reason === 'POSICION_PROVISORIA') {
        assignedProvisional++;
      } else if (best.reason === 'MISMO_PRODUCTO_ACTIVO' || best.reason === 'MISMO_PRODUCTO_HISTORICO') {
        matchedSameProduct++;
      } else if (
        best.reason === 'NICHO_PASILLO_1_7' ||
        best.reason === 'PASILLO_1_7_LIBRE' ||
        best.reason === 'REBALSE_PASILLO_8_11' ||
        best.reason === 'DEPOSITO_NIVEL' ||
        best.reason === 'POSICION_VACIA'
      ) {
        reservedEmptyKeys.add(best.key);
        assignedEmpty++;
        if (best.reason === 'NICHO_PASILLO_1_7' || best.reason === 'PASILLO_1_7_LIBRE') {
          matchedNicheP17++;
        } else if (best.reason === 'REBALSE_PASILLO_8_11') {
          assignedOverflowP811++;
        } else if (best.reason === 'DEPOSITO_NIVEL') {
          assignedDeposito++;
        }
      } else if (best.reason === 'BAJA_OCUPACION') {
        reservedFallbackKeys.add(best.key);
        lowOccupancyFallback++;
      }
    }

    return {
      rowId: row.rowId,
      codigo: cleanCode,
      cantidad: row.cantidad,
      descripcion: knownDesc,
      fechaVencimiento: row.fechaVencimiento,
      isKnownInDb,
      hasPriorHeightPosition,
      isProvisionalSuggestion: best?.reason === 'POSICION_PROVISORIA',
      totalWarehouseStock,
      mergedCount: row.mergedCount,
      nicheSummary,
      newestActiveSummary,
      candidates: dedupedCandidates,
      selectedCandidateKey: selectedKey,
      customUbicacion: preferredUbicacion !== 'TODAS' ? preferredUbicacion : 'DEPOSITO',
      customPosicion: '',
      applied: false,
    };
  });

  return {
    plan,
    stats: {
      emptySlotsTotal: allEmptySlots.length,
      emptySlotsUsed: reservedEmptyKeys.size,
      matchedSameProduct,
      assignedProvisional,
      matchedNicheP17,
      assignedOverflowP811,
      assignedDeposito,
      assignedEmpty,
      newCodesCount,
      lowOccupancyFallback,
    },
  };
}

export function downloadExampleExcelTemplate(sampleItems: InventoryItem[]): void {
  const sampleRows: Array<Record<string, string | number>> = [];
  const usedCodes = new Set<string>();

  for (const item of sampleItems) {
    if (item['Stock Actual'] > 0 && item.Código && /^\d{8,14}$/.test(item.Código) && !usedCodes.has(item.Código)) {
      usedCodes.add(item.Código);
      sampleRows.push({
        Código: item.Código,
        Cantidad: 24,
        Descripción: item.Descripción,
        'Fecha de Vencimiento': '',
      });
      if (sampleRows.length >= 4) break;
    }
  }

  sampleRows.push({
    Código: '7790001234567',
    Cantidad: 18,
    Descripción: 'PRODUCTO NUEVO EJEMPLO x12u',
    'Fecha de Vencimiento': '2027-06-30',
  });

  const ws = XLSX.utils.json_to_sheet(sampleRows);
  ws['!cols'] = [{ wch: 18 }, { wch: 12 }, { wch: 42 }, { wch: 20 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Ingreso_Mercaderia');
  XLSX.writeFile(wb, 'plantilla_ingreso_picking_de_altura.xlsx');
}

export function exportPutawayPlanExcel(plan: PutawayPlanRow[]): void {
  const rows = plan.map((row) => {
    const selected = row.candidates.find((c) => c.key === row.selectedCandidateKey);
    const ubicacion = selected ? selected.ubicacion : row.customUbicacion.trim().toUpperCase();
    const posicion = selected ? selected.posicion : row.customPosicion.trim().toUpperCase();
    const nivel = selected && selected.nivel !== null ? selected.nivel : '';
    const criterio = selected ? `${selected.stageLabel} — ${selected.reasonLabel}` : 'Nueva posición manual';
    const esProvisoria = selected?.reason === 'POSICION_PROVISORIA' || isProvisionalPosition(posicion);

    return {
      Código: row.codigo,
      Descripción: row.descripcion || 'Sin descripción',
      Nicho: row.nicheSummary || '',
      'Tipo Posición': esProvisoria ? 'PROVISORIA (pendiente asignar altura)' : 'Definitiva',
      'Estado Código': row.hasPriorHeightPosition
        ? 'Con posición previa'
        : row.isKnownInDb
        ? 'En catálogo sin posición altura'
        : 'Código nuevo',
      'Cantidad a Ubicar': row.cantidad,
      'Fecha de Vencimiento': row.fechaVencimiento || '',
      'Ubicación Sugerida': ubicacion || 'PENDIENTE',
      'Posición Sugerida': posicion || 'PENDIENTE',
      Nivel: nivel,
      Criterio: criterio,
      Detalle: selected ? selected.detailText : 'Posición nueva definida por el operario',
      Estado: row.applied ? `Cargado (${row.appliedTimestamp})` : 'Pendiente de carga',
    };
  });

  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [
    { wch: 18 },
    { wch: 42 },
    { wch: 28 },
    { wch: 30 },
    { wch: 24 },
    { wch: 16 },
    { wch: 18 },
    { wch: 18 },
    { wch: 16 },
    { wch: 10 },
    { wch: 32 },
    { wch: 48 },
    { wch: 26 },
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Plan_Ubicacion');
  const stamp = formatTimestamp().replace(/[: ]/g, '-');
  XLSX.writeFile(wb, `plan_ubicacion_mercaderia_${stamp}.xlsx`);
}

/**
 * Genera un archivo Excel (.xlsx) listo para imprimir etiquetas de ingreso de mercadería
 * con Fecha de Ingreso, Cantidad, Código, Descripción, Ubicación, Posición y Vencimiento.
 * Incluye dos hojas:
 *  1) "Etiquetas_Impresion": tarjetas estructuradas listas para imprimir/pegar en pallets o cajas.
 *  2) "Datos_Etiquetas": tabla plana (1 fila por etiqueta) ideal para impresoras de etiquetas / combinar correspondencia.
 */
export function exportPutawayLabelsExcel(
  planRows: PutawayPlanRow[],
  fechaIngreso: string = formatDateISO()
): void {
  if (planRows.length === 0) return;

  const wb = XLSX.utils.book_new();

  // Sheet 1: Printable stacked label cards
  const cardAoA: (string | number)[][] = [];
  const merges: XLSX.Range[] = [];
  const rowHeights: XLSX.RowInfo[] = [];

  planRows.forEach((row, idx) => {
    const selected = row.candidates.find((c) => c.key === row.selectedCandidateKey);
    const ubicacion = selected ? selected.ubicacion : row.customUbicacion.trim().toUpperCase() || 'A DEFINIR';
    const posicion = selected ? selected.posicion : row.customPosicion.trim().toUpperCase() || 'A DEFINIR';
    const baseRow = cardAoA.length;

    cardAoA.push([`ETIQUETA DE INGRESO #${idx + 1} — SGA - GESTIÓN DE ALMACÉN`, '', '', '']);
    cardAoA.push(['UBICACIÓN', ubicacion, 'POSICIÓN', posicion]);
    cardAoA.push(['CÓDIGO DE BARRAS', row.codigo, 'FECHA DE INGRESO', fechaIngreso]);
    cardAoA.push(['DESCRIPCIÓN', row.descripcion || 'Sin descripción', '', '']);
    cardAoA.push([
      'CANTIDAD INGRESADA',
      `${row.cantidad} UNIDADES`,
      'FECHA DE VENCIMIENTO',
      row.fechaVencimiento || 'Sin vencimiento',
    ]);
    cardAoA.push(['', '', '', '']); // spacer row between labels

    merges.push(
      { s: { r: baseRow, c: 0 }, e: { r: baseRow, c: 3 } },
      { s: { r: baseRow + 3, c: 1 }, e: { r: baseRow + 3, c: 3 } }
    );

    rowHeights.push(
      { hpt: 24 },
      { hpt: 26 },
      { hpt: 24 },
      { hpt: 28 },
      { hpt: 28 },
      { hpt: 14 }
    );
  });

  const wsCards = XLSX.utils.aoa_to_sheet(cardAoA);
  wsCards['!merges'] = merges;
  wsCards['!cols'] = [{ wch: 22 }, { wch: 28 }, { wch: 22 }, { wch: 22 }];
  wsCards['!rows'] = rowHeights;
  XLSX.utils.book_append_sheet(wb, wsCards, 'Etiquetas_Impresion');

  // Sheet 2: Flat tabular data (1 row per label for thermal/label printers)
  const flatRows = planRows.map((row) => {
    const selected = row.candidates.find((c) => c.key === row.selectedCandidateKey);
    const ubicacion = selected ? selected.ubicacion : row.customUbicacion.trim().toUpperCase() || 'A DEFINIR';
    const posicion = selected ? selected.posicion : row.customPosicion.trim().toUpperCase() || 'A DEFINIR';
    return {
      'Fecha de Ingreso': fechaIngreso,
      Cantidad: row.cantidad,
      Código: row.codigo,
      Descripción: row.descripcion || 'Sin descripción',
      Ubicación: ubicacion,
      Posición: posicion,
      'Fecha de Vencimiento': row.fechaVencimiento || '',
    };
  });

  const wsFlat = XLSX.utils.json_to_sheet(flatRows);
  wsFlat['!cols'] = [
    { wch: 18 },
    { wch: 12 },
    { wch: 18 },
    { wch: 44 },
    { wch: 16 },
    { wch: 14 },
    { wch: 20 },
  ];
  XLSX.utils.book_append_sheet(wb, wsFlat, 'Datos_Etiquetas');

  const stamp = formatTimestamp().replace(/[: ]/g, '-');
  const fileName =
    planRows.length === 1
      ? `etiqueta_${planRows[0].codigo}_${fechaIngreso}.xlsx`
      : `etiquetas_ingreso_${fechaIngreso}_${stamp}.xlsx`;
  XLSX.writeFile(wb, fileName);
}
