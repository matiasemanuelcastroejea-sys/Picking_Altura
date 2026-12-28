import * as XLSX from 'xlsx';
import type { InventoryItem, PositionCatalogSlot } from '../types';
import { formatDateISO, parseISODateToEpoch } from './fifo';
import {
  classifyWarehouseZone,
  extractPasilloNumber,
  getEffectiveNivel,
  getNivelDisplayInfo,
  isProvisionalPosition,
  normalizeZoneText,
  type WarehouseZone,
} from './warehouseRules';

export type FifoViolationType =
  | 'MAS_VIEJO_EN_DEPOSITO'
  | 'MAS_VIEJO_EN_P8_11'
  | 'NIVEL_INVERTIDO'
  | 'SOLO_EN_DEPOSITO';

export type AuditSeverity = 'critico' | 'alto' | 'medio' | 'atencion';

export interface FifoZoneViolation {
  id: string;
  codigo: string;
  descripcion: string;
  nicheLabel: string;
  type: FifoViolationType;
  severity: AuditSeverity;
  oldestLot: InventoryItem;
  newerLot?: InventoryItem;
  totalSkuUnits: number;
  activeLotsCount: number;
  daysDifference: number | null;
  recommendation: string;
}

export interface OutOfNicheViolation {
  id: string;
  type: 'FUERA_DE_NICHO_P1_7';
  severity: 'alto';
  item: InventoryItem;
  nicheKey: string;
  nicheLabel: string;
  currentAisle: string;
  expectedAisle: string;
  homeLots: number;
  totalP17Lots: number;
  homeSharePct: number;
  recommendation: string;
}

export interface ScatteredP811NicheViolation {
  id: string;
  type: 'NICHO_DISPERSO_P8_11';
  severity: 'medio';
  nicheKey: string;
  nicheLabel: string;
  dominantAisle: string;
  aisles: Array<{
    ubicacion: string;
    lots: number;
    units: number;
  }>;
  totalLots: number;
  totalUnits: number;
  sampleItem: InventoryItem;
  recommendation: string;
}

export interface AislePositionAuditItem {
  item: InventoryItem;
  nicheLabel: string;
  isProvisional: boolean;
  isOutOfNiche: boolean;
  expectedAisle: string | null;
  fifoIssueType: FifoViolationType | null;
  fifoIssueText: string | null;
}

export interface AisleAuditSummary {
  ubicacion: string;
  zone: WarehouseZone;
  pasilloNumber: number | null;
  activeLots: number;
  totalUnits: number;
  distinctSkus: number;
  provisionalLots: number;
  outOfNicheLots: number;
  fifoIssuesCount: number;
  occupiedPositions: number;
  totalCatalogPositions: number;
  emptyPositions: number;
  cohesionPct: number | null;
  topNiches: Array<{
    nicheKey: string;
    label: string;
    lots: number;
    units: number;
    isHomeHere: boolean;
  }>;
  items: AislePositionAuditItem[];
}

export interface AisleAuditStats {
  oldInDepositoCount: number;
  oldInP811Count: number;
  invertedLevelCount: number;
  onlyInDepositoCount: number;
  outOfNicheP17Count: number;
  scatteredP811Count: number;
  p17CohesionPct: number | null;
  totalActionableIssues: number;
  totalActiveLots: number;
  totalActiveUnits: number;
}

export interface AisleAuditReport {
  generatedAt: string;
  fifoViolations: FifoZoneViolation[];
  outOfNicheViolations: OutOfNicheViolation[];
  scatteredP811Violations: ScatteredP811NicheViolation[];
  aisleSummaries: AisleAuditSummary[];
  stats: AisleAuditStats;
}

function isOperationalActiveItem(item: InventoryItem): boolean {
  if (item['Stock Actual'] <= 0) return false;
  const code = normalizeZoneText(item.Código);
  const desc = normalizeZoneText(item.Descripción);
  if (!code || code === 'NO DISPONIBLE' || desc === 'NO DISPONIBLE') return false;
  return true;
}

function getCoreNiche(item: InventoryItem): { key: string; label: string } | null {
  const rubroRaw = item.RUBRO.trim();
  const marcaRaw = item.MARCA.trim();
  const rubroNorm = normalizeZoneText(rubroRaw);
  const marcaNorm = normalizeZoneText(marcaRaw);
  if (!rubroNorm || !marcaNorm) return null;
  return {
    key: `${rubroNorm}||${marcaNorm}`,
    label: `${rubroRaw} · ${marcaRaw}`,
  };
}

function getNicheDisplayLabel(item: InventoryItem): string {
  const parts = [item.RUBRO.trim(), item.MARCA.trim()].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'Sin rubro/marca';
}

function getCanonicalLocationName(ubicacion: string): string {
  const pasillo = extractPasilloNumber(ubicacion);
  if (pasillo !== null) return `PASILLO ${pasillo}`;
  const zone = classifyWarehouseZone(ubicacion);
  if (zone === 'DEPOSITO') return 'DEPOSITO';
  return ubicacion.trim().toUpperCase() || 'SIN UBICACIÓN';
}

function zoneRankForDisplay(ubicacion: string): number {
  const zone = classifyWarehouseZone(ubicacion);
  const pasillo = extractPasilloNumber(ubicacion);
  if (zone === 'PASILLO_1_7' && pasillo !== null) return pasillo; // 1..7
  if (zone === 'PASILLO_8_11' && pasillo !== null) return 10 + pasillo; // 18..21
  if (zone === 'DEPOSITO') return 100;
  return 200;
}

function getDateEpochOrNull(item: InventoryItem): number | null {
  return parseISODateToEpoch(item['Fecha de Ingreso']);
}

function getDaysBetween(olderEpoch: number | null, newerEpoch: number | null): number | null {
  if (olderEpoch === null || newerEpoch === null) return null;
  return Math.max(0, Math.round((newerEpoch - olderEpoch) / 86_400_000));
}

function severityWeight(severity: AuditSeverity): number {
  switch (severity) {
    case 'critico':
      return 0;
    case 'alto':
      return 1;
    case 'medio':
      return 2;
    case 'atencion':
      return 3;
  }
}

export function getFifoViolationLabel(type: FifoViolationType): string {
  switch (type) {
    case 'MAS_VIEJO_EN_DEPOSITO':
      return 'Más viejo en Depósito';
    case 'MAS_VIEJO_EN_P8_11':
      return 'Más viejo en Pasillo 8–11';
    case 'NIVEL_INVERTIDO':
      return 'Nivel invertido (viejo arriba)';
    case 'SOLO_EN_DEPOSITO':
      return 'Stock solo en Depósito';
  }
}

export function buildAisleAuditReport(
  items: InventoryItem[],
  positionCatalog: PositionCatalogSlot[] = []
): AisleAuditReport {
  const activeItems = items.filter(isOperationalActiveItem);

  // 1. Determinar pasillo hogar (PASILLO 1-7) por cada nicho RUBRO + MARCA
  const p17NicheCounts = new Map<
    string,
    { label: string; totalLots: number; byAisle: Map<string, { lots: number; units: number }> }
  >();
  const p811NicheCounts = new Map<
    string,
    {
      label: string;
      totalLots: number;
      totalUnits: number;
      byAisle: Map<string, { lots: number; units: number }>;
      sampleItem: InventoryItem;
    }
  >();

  for (const item of activeItems) {
    const niche = getCoreNiche(item);
    if (!niche) continue;
    const zone = classifyWarehouseZone(item.Ubicación);
    const aisle = getCanonicalLocationName(item.Ubicación);

    if (zone === 'PASILLO_1_7') {
      let entry = p17NicheCounts.get(niche.key);
      if (!entry) {
        entry = { label: niche.label, totalLots: 0, byAisle: new Map() };
        p17NicheCounts.set(niche.key, entry);
      }
      entry.totalLots += 1;
      const cur = entry.byAisle.get(aisle) ?? { lots: 0, units: 0 };
      cur.lots += 1;
      cur.units += item['Stock Actual'];
      entry.byAisle.set(aisle, cur);
    } else if (zone === 'PASILLO_8_11') {
      let entry = p811NicheCounts.get(niche.key);
      if (!entry) {
        entry = {
          label: niche.label,
          totalLots: 0,
          totalUnits: 0,
          byAisle: new Map(),
          sampleItem: item,
        };
        p811NicheCounts.set(niche.key, entry);
      }
      entry.totalLots += 1;
      entry.totalUnits += item['Stock Actual'];
      const cur = entry.byAisle.get(aisle) ?? { lots: 0, units: 0 };
      cur.lots += 1;
      cur.units += item['Stock Actual'];
      entry.byAisle.set(aisle, cur);
    }
  }

  // Mapa nicheKey -> pasillo hogar dominante en P1-7 (evita falsos positivos en empates 1 vs 1)
  const nicheHomeAisle = new Map<
    string,
    { aisle: string; homeLots: number; totalLots: number; sharePct: number }
  >();

  for (const [nicheKey, data] of p17NicheCounts.entries()) {
    const ranked = Array.from(data.byAisle.entries()).sort((a, b) => {
      if (b[1].lots !== a[1].lots) return b[1].lots - a[1].lots;
      if (b[1].units !== a[1].units) return b[1].units - a[1].units;
      return zoneRankForDisplay(a[0]) - zoneRankForDisplay(b[0]);
    });
    if (ranked.length === 0) continue;
    const [topAisle, topStats] = ranked[0];
    const secondLots = ranked[1]?.[1].lots ?? 0;
    const sharePct = Math.round((topStats.lots / data.totalLots) * 100);

    // Es hogar claro si tiene >= 2 lotes y al menos 60% o le saca >= 2 lotes al segundo
    if (
      topStats.lots >= 2 &&
      (sharePct >= 60 || topStats.lots - secondLots >= 2)
    ) {
      nicheHomeAisle.set(nicheKey, {
        aisle: topAisle,
        homeLots: topStats.lots,
        totalLots: data.totalLots,
        sharePct,
      });
    } else if (ranked.length === 1) {
      // Un solo pasillo en P1-7 -> es su único hogar actual (100% cohesión, sin desvíos)
      nicheHomeAisle.set(nicheKey, {
        aisle: topAisle,
        homeLots: topStats.lots,
        totalLots: data.totalLots,
        sharePct: 100,
      });
    }
  }

  // 2. Detectar desvíos de nicho en P1-7 y nichos dispersos en P8-11
  const outOfNicheViolations: OutOfNicheViolation[] = [];
  const itemExpectedAisleMap = new Map<string, string>();

  for (const item of activeItems) {
    const zone = classifyWarehouseZone(item.Ubicación);
    if (zone !== 'PASILLO_1_7') continue;
    const niche = getCoreNiche(item);
    if (!niche) continue;
    const home = nicheHomeAisle.get(niche.key);
    if (!home) continue;

    const currentAisle = getCanonicalLocationName(item.Ubicación);
    if (currentAisle !== home.aisle) {
      itemExpectedAisleMap.set(item.id, home.aisle);
      outOfNicheViolations.push({
        id: `niche-p17-${item.id}`,
        type: 'FUERA_DE_NICHO_P1_7',
        severity: 'alto',
        item,
        nicheKey: niche.key,
        nicheLabel: niche.label,
        currentAisle,
        expectedAisle: home.aisle,
        homeLots: home.homeLots,
        totalP17Lots: home.totalLots,
        homeSharePct: home.sharePct,
        recommendation: `Reubicar hacia ${home.aisle} (concentra ${home.homeLots}/${home.totalLots} posiciones de ${niche.label} en P1–7) o enviar excedente a P8–11.`,
      });
    }
  }

  outOfNicheViolations.sort((a, b) => {
    const aisleCmp =
      zoneRankForDisplay(a.currentAisle) - zoneRankForDisplay(b.currentAisle);
    if (aisleCmp !== 0) return aisleCmp;
    return b.item['Stock Actual'] - a.item['Stock Actual'];
  });

  const scatteredP811Violations: ScatteredP811NicheViolation[] = [];
  for (const [nicheKey, data] of p811NicheCounts.entries()) {
    if (data.byAisle.size < 2) continue;
    const aisles = Array.from(data.byAisle.entries())
      .map(([ubicacion, stats]) => ({
        ubicacion,
        lots: stats.lots,
        units: stats.units,
      }))
      .sort((a, b) => {
        if (b.lots !== a.lots) return b.lots - a.lots;
        if (b.units !== a.units) return b.units - a.units;
        return zoneRankForDisplay(a.ubicacion) - zoneRankForDisplay(b.ubicacion);
      });

    const dominantAisle = aisles[0].ubicacion;
    scatteredP811Violations.push({
      id: `niche-p811-${nicheKey}`,
      type: 'NICHO_DISPERSO_P8_11',
      severity: 'medio',
      nicheKey,
      nicheLabel: data.label,
      dominantAisle,
      aisles,
      totalLots: data.totalLots,
      totalUnits: data.totalUnits,
      sampleItem: data.sampleItem,
      recommendation: `Agrupar el rebalse de ${data.label} en ${dominantAisle} para mantener el nicho unificado en P8–11.`,
    });
  }

  scatteredP811Violations.sort((a, b) => {
    if (b.aisles.length !== a.aisles.length) return b.aisles.length - a.aisles.length;
    return b.totalLots - a.totalLots;
  });

  // 3. Auditoría de orden FIFO / antigüedad por zona y nivel
  const activeByCode = new Map<string, InventoryItem[]>();
  for (const item of activeItems) {
    if (isProvisionalPosition(item.Posicion)) continue;
    const code = item.Código.trim();
    if (!code) continue;
    let list = activeByCode.get(code);
    if (!list) {
      list = [];
      activeByCode.set(code, list);
    }
    list.push(item);
  }

  const fifoViolations: FifoZoneViolation[] = [];
  const itemFifoIssueMap = new Map<
    string,
    { type: FifoViolationType; text: string }
  >();

  const markItemFifoIssue = (
    itemId: string,
    type: FifoViolationType,
    text: string
  ) => {
    const existing = itemFifoIssueMap.get(itemId);
    const rank = (t: FifoViolationType) =>
      t === 'MAS_VIEJO_EN_DEPOSITO'
        ? 0
        : t === 'MAS_VIEJO_EN_P8_11'
        ? 1
        : t === 'NIVEL_INVERTIDO'
        ? 2
        : 3;
    if (!existing || rank(type) < rank(existing.type)) {
      itemFifoIssueMap.set(itemId, { type, text });
    }
  };

  for (const [codigo, lots] of activeByCode.entries()) {
    const totalSkuUnits = lots.reduce((sum, l) => sum + l['Stock Actual'], 0);
    const p17Lots = lots.filter(
      (l) => classifyWarehouseZone(l.Ubicación) === 'PASILLO_1_7'
    );
    const p811Lots = lots.filter(
      (l) => classifyWarehouseZone(l.Ubicación) === 'PASILLO_8_11'
    );
    const depLots = lots.filter(
      (l) => classifyWarehouseZone(l.Ubicación) === 'DEPOSITO'
    );
    const aisleLots = [...p17Lots, ...p811Lots];

    // Helper: lote más antiguo de una lista (con fecha válida)
    const sortOldestFirst = (arr: InventoryItem[]) =>
      [...arr]
        .filter((l) => getDateEpochOrNull(l) !== null)
        .sort((a, b) => {
          const ea = getDateEpochOrNull(a)!;
          const eb = getDateEpochOrNull(b)!;
          if (ea !== eb) return ea - eb;
          const na = getEffectiveNivel(a.nivel, a.Posicion) ?? -1;
          const nb = getEffectiveNivel(b.nivel, b.Posicion) ?? -1;
          return nb - na; // más alto primero para detectar peor accesibilidad
        });

    const sortNewestFirst = (arr: InventoryItem[]) =>
      [...arr]
        .filter((l) => getDateEpochOrNull(l) !== null)
        .sort((a, b) => {
          const ea = getDateEpochOrNull(a)!;
          const eb = getDateEpochOrNull(b)!;
          if (ea !== eb) return eb - ea;
          const na = getEffectiveNivel(a.nivel, a.Posicion) ?? 99;
          const nb = getEffectiveNivel(b.nivel, b.Posicion) ?? 99;
          return na - nb; // más accesible primero
        });

    // 3A. Más viejo en DEPOSITO mientras hay lote MÁS NUEVO en Pasillos 1-11
    if (depLots.length > 0 && aisleLots.length > 0) {
      const oldestDep = sortOldestFirst(depLots)[0];
      const newestAisle = sortNewestFirst(aisleLots)[0];
      if (oldestDep && newestAisle) {
        const depEpoch = getDateEpochOrNull(oldestDep)!;
        const aisleEpoch = getDateEpochOrNull(newestAisle)!;
        if (depEpoch < aisleEpoch) {
          const daysDiff = getDaysBetween(depEpoch, aisleEpoch);
          const rec = `Bajar el lote antiguo de ${oldestDep.Ubicación} · ${oldestDep.Posicion} (${oldestDep['Fecha de Ingreso']}) hacia pasillos antes de consumir el lote más nuevo en ${newestAisle.Ubicación} · ${newestAisle.Posicion} (${newestAisle['Fecha de Ingreso']}).`;
          fifoViolations.push({
            id: `fifo-dep-${codigo}`,
            codigo,
            descripcion: oldestDep.Descripción,
            nicheLabel: getNicheDisplayLabel(oldestDep),
            type: 'MAS_VIEJO_EN_DEPOSITO',
            severity: 'critico',
            oldestLot: oldestDep,
            newerLot: newestAisle,
            totalSkuUnits,
            activeLotsCount: lots.length,
            daysDifference: daysDiff,
            recommendation: rec,
          });
          markItemFifoIssue(oldestDep.id, 'MAS_VIEJO_EN_DEPOSITO', rec);
          markItemFifoIssue(newestAisle.id, 'MAS_VIEJO_EN_DEPOSITO', rec);
        }
      }
    }

    // 3B. Stock SOLO en DEPOSITO (sin stock activo en Pasillos 1-11)
    if (depLots.length > 0 && aisleLots.length === 0) {
      const oldestDep = sortOldestFirst(depLots)[0] ?? depLots[0];
      const rec = `No hay stock activo en Pasillos 1–11; todo el stock (${totalSkuUnits.toLocaleString('es-AR')} u.) está en Depósito. Reubicar a su pasillo nicho cuando se libere lugar.`;
      fifoViolations.push({
        id: `fifo-onlydep-${codigo}`,
        codigo,
        descripcion: oldestDep.Descripción,
        nicheLabel: getNicheDisplayLabel(oldestDep),
        type: 'SOLO_EN_DEPOSITO',
        severity: 'atencion',
        oldestLot: oldestDep,
        totalSkuUnits,
        activeLotsCount: lots.length,
        daysDifference: null,
        recommendation: rec,
      });
      for (const dl of depLots) {
        markItemFifoIssue(dl.id, 'SOLO_EN_DEPOSITO', rec);
      }
    }

    // 3C. Más viejo en PASILLO 8-11 mientras hay lote MÁS NUEVO en PASILLO 1-7
    if (p811Lots.length > 0 && p17Lots.length > 0) {
      const oldestP811 = sortOldestFirst(p811Lots)[0];
      const newestP17 = sortNewestFirst(p17Lots)[0];
      if (oldestP811 && newestP17) {
        const p811Epoch = getDateEpochOrNull(oldestP811)!;
        const p17Epoch = getDateEpochOrNull(newestP17)!;
        if (p811Epoch < p17Epoch) {
          const daysDiff = getDaysBetween(p811Epoch, p17Epoch);
          const rec = `El lote en ${oldestP811.Ubicación} · ${oldestP811.Posicion} (${oldestP811['Fecha de Ingreso']}) es más viejo que el que está en ${newestP17.Ubicación} · ${newestP17.Posicion} (${newestP17['Fecha de Ingreso']}). Priorizar su salida en Reposición o rotar a P1–7.`;
          fifoViolations.push({
            id: `fifo-p811-${codigo}`,
            codigo,
            descripcion: oldestP811.Descripción,
            nicheLabel: getNicheDisplayLabel(oldestP811),
            type: 'MAS_VIEJO_EN_P8_11',
            severity: 'alto',
            oldestLot: oldestP811,
            newerLot: newestP17,
            totalSkuUnits,
            activeLotsCount: lots.length,
            daysDifference: daysDiff,
            recommendation: rec,
          });
          markItemFifoIssue(oldestP811.id, 'MAS_VIEJO_EN_P8_11', rec);
          markItemFifoIssue(newestP17.id, 'MAS_VIEJO_EN_P8_11', rec);
        }
      }
    }

    // 3D. Nivel invertido dentro de la misma zona (lote más viejo arriba de un lote más nuevo)
    const zonesToCheck: Array<{ zoneName: string; group: InventoryItem[] }> = [
      { zoneName: 'Pasillos 1–7', group: p17Lots },
      { zoneName: 'Pasillos 8–11', group: p811Lots },
      { zoneName: 'Depósito', group: depLots },
    ];

    let bestInversion: {
      older: InventoryItem;
      newer: InventoryItem;
      olderNivel: number;
      newerNivel: number;
      daysDiff: number;
      zoneName: string;
    } | null = null;

    for (const { zoneName, group } of zonesToCheck) {
      if (group.length < 2) continue;
      for (let i = 0; i < group.length; i++) {
        const a = group[i];
        const ea = getDateEpochOrNull(a);
        const na = getEffectiveNivel(a.nivel, a.Posicion);
        if (ea === null || na === null) continue;

        for (let j = i + 1; j < group.length; j++) {
          const b = group[j];
          const eb = getDateEpochOrNull(b);
          const nb = getEffectiveNivel(b.nivel, b.Posicion);
          if (eb === null || nb === null || ea === eb) continue;

          const older = ea < eb ? a : b;
          const newer = ea < eb ? b : a;
          const olderNivel = ea < eb ? na : nb;
          const newerNivel = ea < eb ? nb : na;
          const daysDiff = getDaysBetween(Math.min(ea, eb), Math.max(ea, eb)) ?? 0;

          if (olderNivel > newerNivel) {
            if (
              !bestInversion ||
              olderNivel - newerNivel > bestInversion.olderNivel - bestInversion.newerNivel ||
              daysDiff > bestInversion.daysDiff
            ) {
              bestInversion = {
                older,
                newer,
                olderNivel,
                newerNivel,
                daysDiff,
                zoneName,
              };
            }
          }
        }
      }
    }

    if (bestInversion) {
      const oldNivLabel = getNivelDisplayInfo(
        bestInversion.older.nivel,
        bestInversion.older.Posicion
      ).shortLabel;
      const newNivLabel = getNivelDisplayInfo(
        bestInversion.newer.nivel,
        bestInversion.newer.Posicion
      ).shortLabel;
      const rec = `En ${bestInversion.zoneName}, el lote más viejo (${bestInversion.older['Fecha de Ingreso']}) está en ${oldNivLabel} (${bestInversion.older.Ubicación} · ${bestInversion.older.Posicion}) mientras un lote más nuevo (${bestInversion.newer['Fecha de Ingreso']}) quedó más accesible en ${newNivLabel} (${bestInversion.newer.Ubicación} · ${bestInversion.newer.Posicion}).`;
      fifoViolations.push({
        id: `fifo-lvl-${codigo}`,
        codigo,
        descripcion: bestInversion.older.Descripción,
        nicheLabel: getNicheDisplayLabel(bestInversion.older),
        type: 'NIVEL_INVERTIDO',
        severity: 'medio',
        oldestLot: bestInversion.older,
        newerLot: bestInversion.newer,
        totalSkuUnits,
        activeLotsCount: lots.length,
        daysDifference: bestInversion.daysDiff,
        recommendation: rec,
      });
      markItemFifoIssue(bestInversion.older.id, 'NIVEL_INVERTIDO', rec);
      markItemFifoIssue(bestInversion.newer.id, 'NIVEL_INVERTIDO', rec);
    }
  }

  fifoViolations.sort((a, b) => {
    const sevCmp = severityWeight(a.severity) - severityWeight(b.severity);
    if (sevCmp !== 0) return sevCmp;
    const daysA = a.daysDifference ?? -1;
    const daysB = b.daysDifference ?? -1;
    if (daysB !== daysA) return daysB - daysA;
    return b.totalSkuUnits - a.totalSkuUnits;
  });

  // 4. Armar resumen por pasillo (Pasillos 1..7, Pasillos 8..11, DEPOSITO + extras activos)
  const catalogPositionsByAisle = new Map<string, Set<string>>();
  for (const slot of positionCatalog) {
    const aisle = getCanonicalLocationName(slot.ubicacion);
    const pos = normalizeZoneText(slot.posicion);
    if (!pos || isProvisionalPosition(pos)) continue;
    let set = catalogPositionsByAisle.get(aisle);
    if (!set) {
      set = new Set();
      catalogPositionsByAisle.set(aisle, set);
    }
    set.add(pos);
  }
  // También incluir posiciones conocidas desde `items` (incluso stock 0) para reflejar huecos reales
  for (const item of items) {
    const aisle = getCanonicalLocationName(item.Ubicación);
    const pos = normalizeZoneText(item.Posicion);
    if (!pos || isProvisionalPosition(pos)) continue;
    let set = catalogPositionsByAisle.get(aisle);
    if (!set) {
      set = new Set();
      catalogPositionsByAisle.set(aisle, set);
    }
    set.add(pos);
  }

  const allAislesSet = new Set<string>();
  for (const slot of positionCatalog) {
    const aisle = getCanonicalLocationName(slot.ubicacion);
    if (aisle && aisle !== 'SIN UBICACIÓN') {
      allAislesSet.add(aisle);
    }
  }
  for (const item of items) {
    const aisle = getCanonicalLocationName(item.Ubicación);
    if (aisle && aisle !== 'SIN UBICACIÓN') {
      allAislesSet.add(aisle);
    }
  }
  for (const item of activeItems) {
    const aisle = getCanonicalLocationName(item.Ubicación);
    if (aisle) {
      allAislesSet.add(aisle);
    }
  }

  const itemsByAisle = new Map<string, InventoryItem[]>();
  for (const item of activeItems) {
    const aisle = getCanonicalLocationName(item.Ubicación);
    let list = itemsByAisle.get(aisle);
    if (!list) {
      list = [];
      itemsByAisle.set(aisle, list);
    }
    list.push(item);
  }

  let p17ClassifiedTotal = 0;
  let p17ClassifiedAligned = 0;

  const aisleSummaries: AisleAuditSummary[] = Array.from(allAislesSet)
    .sort((a, b) => {
      const ra = zoneRankForDisplay(a);
      const rb = zoneRankForDisplay(b);
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b, undefined, { numeric: true });
    })
    .map((ubicacion) => {
      const zone = classifyWarehouseZone(ubicacion);
      const pasilloNumber = extractPasilloNumber(ubicacion);
      const aisleItems = itemsByAisle.get(ubicacion) ?? [];

      const skuSet = new Set<string>();
      const occupiedPosSet = new Set<string>();
      const nicheMap = new Map<
        string,
        { label: string; lots: number; units: number }
      >();

      let totalUnits = 0;
      let provisionalLots = 0;
      let outOfNicheLots = 0;
      let fifoIssuesCount = 0;
      let classifiedLots = 0;
      let alignedLots = 0;

      const auditItems: AislePositionAuditItem[] = aisleItems.map((item) => {
        totalUnits += item['Stock Actual'];
        if (item.Código.trim()) skuSet.add(item.Código.trim());
        const provisional = isProvisionalPosition(item.Posicion);
        if (provisional) {
          provisionalLots += 1;
        } else {
          const normPos = normalizeZoneText(item.Posicion);
          if (normPos) occupiedPosSet.add(normPos);
        }

        const niche = getCoreNiche(item);
        if (niche) {
          const cur = nicheMap.get(niche.key) ?? {
            label: niche.label,
            lots: 0,
            units: 0,
          };
          cur.lots += 1;
          cur.units += item['Stock Actual'];
          nicheMap.set(niche.key, cur);

          if (zone === 'PASILLO_1_7' && nicheHomeAisle.has(niche.key)) {
            classifiedLots += 1;
            p17ClassifiedTotal += 1;
            const home = nicheHomeAisle.get(niche.key)!;
            if (home.aisle === ubicacion) {
              alignedLots += 1;
              p17ClassifiedAligned += 1;
            }
          }
        }

        const expectedAisle = itemExpectedAisleMap.get(item.id) ?? null;
        const isOutOfNiche = expectedAisle !== null;
        if (isOutOfNiche) outOfNicheLots += 1;

        const fifoIssue = itemFifoIssueMap.get(item.id) ?? null;
        if (fifoIssue) fifoIssuesCount += 1;

        return {
          item,
          nicheLabel: getNicheDisplayLabel(item),
          isProvisional: provisional,
          isOutOfNiche,
          expectedAisle,
          fifoIssueType: fifoIssue?.type ?? null,
          fifoIssueText: fifoIssue?.text ?? null,
        };
      });

      // Ordenar ítems dentro del pasillo: primero los que tienen desvíos, luego por posición
      auditItems.sort((a, b) => {
        const scoreA =
          (a.fifoIssueType ? 0 : 2) + (a.isOutOfNiche ? 0 : 1);
        const scoreB =
          (b.fifoIssueType ? 0 : 2) + (b.isOutOfNiche ? 0 : 1);
        if (scoreA !== scoreB) return scoreA - scoreB;
        return a.item.Posicion.localeCompare(b.item.Posicion, undefined, {
          numeric: true,
        });
      });

      const topNiches = Array.from(nicheMap.entries())
        .map(([nicheKey, stats]) => ({
          nicheKey,
          label: stats.label,
          lots: stats.lots,
          units: stats.units,
          isHomeHere: nicheHomeAisle.get(nicheKey)?.aisle === ubicacion,
        }))
        .sort((a, b) => {
          if (b.lots !== a.lots) return b.lots - a.lots;
          return b.units - a.units;
        })
        .slice(0, 6);

      const totalCatalogPositions = catalogPositionsByAisle.get(ubicacion)?.size ?? occupiedPosSet.size;
      const occupiedPositions = occupiedPosSet.size;
      const emptyPositions = Math.max(0, totalCatalogPositions - occupiedPositions);

      const cohesionPct =
        zone === 'PASILLO_1_7' && classifiedLots > 0
          ? Math.round((alignedLots / classifiedLots) * 100)
          : null;

      return {
        ubicacion,
        zone,
        pasilloNumber,
        activeLots: aisleItems.length,
        totalUnits,
        distinctSkus: skuSet.size,
        provisionalLots,
        outOfNicheLots,
        fifoIssuesCount,
        occupiedPositions,
        totalCatalogPositions,
        emptyPositions,
        cohesionPct,
        topNiches,
        items: auditItems,
      };
    });

  const oldInDepositoCount = fifoViolations.filter(
    (v) => v.type === 'MAS_VIEJO_EN_DEPOSITO'
  ).length;
  const oldInP811Count = fifoViolations.filter(
    (v) => v.type === 'MAS_VIEJO_EN_P8_11'
  ).length;
  const invertedLevelCount = fifoViolations.filter(
    (v) => v.type === 'NIVEL_INVERTIDO'
  ).length;
  const onlyInDepositoCount = fifoViolations.filter(
    (v) => v.type === 'SOLO_EN_DEPOSITO'
  ).length;

  const p17CohesionPct =
    p17ClassifiedTotal > 0
      ? Math.round((p17ClassifiedAligned / p17ClassifiedTotal) * 100)
      : null;

  const totalActionableIssues =
    oldInDepositoCount +
    oldInP811Count +
    invertedLevelCount +
    outOfNicheViolations.length;

  return {
    generatedAt: formatDateISO(),
    fifoViolations,
    outOfNicheViolations,
    scatteredP811Violations,
    aisleSummaries,
    stats: {
      oldInDepositoCount,
      oldInP811Count,
      invertedLevelCount,
      onlyInDepositoCount,
      outOfNicheP17Count: outOfNicheViolations.length,
      scatteredP811Count: scatteredP811Violations.length,
      p17CohesionPct,
      totalActionableIssues,
      totalActiveLots: activeItems.length,
      totalActiveUnits: activeItems.reduce((s, i) => s + i['Stock Actual'], 0),
    },
  };
}

export function exportAisleAuditExcel(report: AisleAuditReport): void {
  const wb = XLSX.utils.book_new();

  const resumenRows = report.aisleSummaries.map((a) => ({
    Ubicación: a.ubicacion,
    Zona:
      a.zone === 'PASILLO_1_7'
        ? 'Pasillos 1–7 (Nichos)'
        : a.zone === 'PASILLO_8_11'
        ? 'Pasillos 8–11 (Rebalse)'
        : a.zone === 'DEPOSITO'
        ? 'Depósito'
        : 'Otra',
    'Posiciones Ocupadas': a.occupiedPositions,
    'Posiciones Libres': a.emptyPositions,
    'Lotes Activos': a.activeLots,
    'SKUs Distintos': a.distinctSkus,
    'Unidades Totales': a.totalUnits,
    Provisorias: a.provisionalLots,
    'Fuera de Nicho': a.outOfNicheLots,
    'Desvíos FIFO': a.fifoIssuesCount,
    'Cohesión Nicho %': a.cohesionPct !== null ? `${a.cohesionPct}%` : '—',
    'Nichos Principales': a.topNiches
      .slice(0, 3)
      .map((n) => `${n.label} (${n.lots})`)
      .join(' | '),
  }));

  const fifoRows = report.fifoViolations.map((v) => ({
    Severidad: v.severity.toUpperCase(),
    Tipo: getFifoViolationLabel(v.type),
    Código: v.codigo,
    Descripción: v.descripcion,
    Nicho: v.nicheLabel,
    'Lote Viejo Ubicación': `${v.oldestLot.Ubicación} · ${v.oldestLot.Posicion}`,
    'Lote Viejo Nivel': getNivelDisplayInfo(
      v.oldestLot.nivel,
      v.oldestLot.Posicion
    ).shortLabel,
    'Lote Viejo Fecha': v.oldestLot['Fecha de Ingreso'],
    'Lote Viejo Stock': v.oldestLot['Stock Actual'],
    'Lote Nuevo Ubicación': v.newerLot
      ? `${v.newerLot.Ubicación} · ${v.newerLot.Posicion}`
      : '—',
    'Lote Nuevo Nivel': v.newerLot
      ? getNivelDisplayInfo(v.newerLot.nivel, v.newerLot.Posicion).shortLabel
      : '—',
    'Lote Nuevo Fecha': v.newerLot ? v.newerLot['Fecha de Ingreso'] : '—',
    'Diferencia Días': v.daysDifference ?? '—',
    Acción: v.recommendation,
  }));

  const nicheRows = [
    ...report.outOfNicheViolations.map((v) => ({
      Tipo: 'Fuera de Nicho (P1–7)',
      Nicho: v.nicheLabel,
      Código: v.item.Código,
      Descripción: v.item.Descripción,
      'Ubicación Actual': `${v.currentAisle} · ${v.item.Posicion}`,
      'Pasillo Correspondiente': v.expectedAisle,
      Stock: v.item['Stock Actual'],
      Acción: v.recommendation,
    })),
    ...report.scatteredP811Violations.map((v) => ({
      Tipo: 'Nicho Disperso (P8–11)',
      Nicho: v.nicheLabel,
      Código: '—',
      Descripción: `${v.totalLots} lotes en ${v.aisles.length} pasillos`,
      'Ubicación Actual': v.aisles
        .map((a) => `${a.ubicacion} (${a.lots})`)
        .join(' · '),
      'Pasillo Correspondiente': v.dominantAisle,
      Stock: v.totalUnits,
      Acción: v.recommendation,
    })),
  ];

  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(resumenRows.length ? resumenRows : [{ Info: 'Sin datos' }]),
    'Resumen_Pasillos'
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(fifoRows.length ? fifoRows : [{ Info: 'Sin desvíos FIFO' }]),
    'Desvios_FIFO'
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet(nicheRows.length ? nicheRows : [{ Info: 'Sin desvíos de nicho' }]),
    'Desvios_Nichos'
  );

  XLSX.writeFile(wb, `Control_Pasillos_${report.generatedAt}.xlsx`);
}
