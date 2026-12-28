import type { InventoryItem, PositionCatalogSlot } from '../types';
import { compareFefoFifo, parseISODateToEpoch } from './fifo';
import {
  getEffectiveNivel,
  getNicheKey,
  getNicheLabel,
  isDepositoLocation,
  isP17Aisle,
  isP811Aisle,
  isProvisionalPosition,
  normalizeText,
} from './warehouseRules';

export type FifoViolationType =
  | 'OLD_IN_DEPOSITO'
  | 'OLD_IN_P811'
  | 'INVERTED_LEVEL'
  | 'ONLY_IN_DEPOSITO';

export interface FifoViolation {
  id: string;
  type: FifoViolationType;
  severity: 'ALTA' | 'MEDIA';
  codigo: string;
  descripcion: string;
  nicheLabel: string;
  oldestLot: InventoryItem;
  newerLot: InventoryItem | null;
  daysDifference: number;
  recommendation: string;
}

export interface OutOfNicheViolation {
  item: InventoryItem;
  nicheKey: string;
  nicheLabel: string;
  currentAisle: string;
  expectedAisle: string;
  recommendation: string;
}

export interface ScatteredP811Violation {
  nicheKey: string;
  nicheLabel: string;
  dominantAisle: string;
  aisles: Array<{ aisle: string; lots: number; units: number }>;
  recommendation: string;
}

export interface AisleSummary {
  ubicacion: string;
  activeLots: number;
  totalUnits: number;
  distinctSkus: number;
  occupiedPositions: number;
  totalCatalogPositions: number;
  emptyPositions: number;
  cohesionPct: number | null;
  provisionalLots: number;
  outOfNicheLots: number;
  fifoIssuesCount: number;
  topNiches: Array<{ label: string; lots: number; units: number }>;
}

export interface AisleAuditReport {
  stats: {
    oldInDepositoCount: number;
    oldInP811Count: number;
    invertedLevelCount: number;
    onlyInDepositoCount: number;
    outOfNicheP17Count: number;
    scatteredP811Count: number;
    p17CohesionPct: number | null;
  };
  fifoViolations: FifoViolation[];
  outOfNicheViolations: OutOfNicheViolation[];
  scatteredP811Violations: ScatteredP811Violation[];
  aisleSummaries: AisleSummary[];
  nicheHomeAisleP17: Map<string, string>;
}

export function getFifoViolationLabel(type: FifoViolationType): string {
  switch (type) {
    case 'OLD_IN_DEPOSITO':
      return 'Lote más viejo en Depósito';
    case 'OLD_IN_P811':
      return 'Lote más viejo en Pasillos 8-11';
    case 'INVERTED_LEVEL':
      return 'Nivel invertido (viejo en altura)';
    case 'ONLY_IN_DEPOSITO':
      return 'Stock únicamente en Depósito';
  }
}

export function buildAisleAuditReport(
  items: InventoryItem[],
  positionCatalog: PositionCatalogSlot[]
): AisleAuditReport {
  const activeItems = items.filter((i) => i['Stock Actual'] > 0);

  // 1. Determine home aisle in P1-7 for each niche (Rubro + Marca)
  const nicheP17Counts = new Map<string, Map<string, number>>();
  for (const item of activeItems) {
    if (!isP17Aisle(item.Ubicación)) continue;
    const key = getNicheKey(item);
    if (!key) continue;
    const aisle = item.Ubicación.trim().toUpperCase();
    const map = nicheP17Counts.get(key) ?? new Map<string, number>();
    map.set(aisle, (map.get(aisle) ?? 0) + 1);
    nicheP17Counts.set(key, map);
  }

  const nicheHomeAisleP17 = new Map<string, string>();
  for (const [nicheKey, aisleMap] of nicheP17Counts.entries()) {
    let bestAisle = '';
    let bestCount = -1;
    for (const [aisle, count] of aisleMap.entries()) {
      if (count > bestCount) {
        bestCount = count;
        bestAisle = aisle;
      }
    }
    if (bestAisle && bestCount >= 2) {
      nicheHomeAisleP17.set(nicheKey, bestAisle);
    }
  }

  // 2. Out-of-niche in P1-7 & cohesion %
  const outOfNicheViolations: OutOfNicheViolation[] = [];
  let p17ClassifiedTotal = 0;
  let p17CohesiveTotal = 0;

  for (const item of activeItems) {
    if (!isP17Aisle(item.Ubicación)) continue;
    const key = getNicheKey(item);
    if (!key) continue;
    const home = nicheHomeAisleP17.get(key);
    if (!home) continue;
    p17ClassifiedTotal += 1;
    const current = item.Ubicación.trim().toUpperCase();
    if (current === home) {
      p17CohesiveTotal += 1;
    } else {
      outOfNicheViolations.push({
        item,
        nicheKey: key,
        nicheLabel: getNicheLabel(item),
        currentAisle: current,
        expectedAisle: home,
        recommendation: `Reubicar ${item.Posicion} hacia ${home} para consolidar el nicho ${getNicheLabel(
          item
        )}.`,
      });
    }
  }

  const p17CohesionPct =
    p17ClassifiedTotal > 0 ? Math.round((p17CohesiveTotal / p17ClassifiedTotal) * 100) : null;

  // 3. Scattered niches in P8-11
  const nicheP811Map = new Map<
    string,
    { label: string; aisles: Map<string, { lots: number; units: number }> }
  >();
  for (const item of activeItems) {
    if (!isP811Aisle(item.Ubicación)) continue;
    const key = getNicheKey(item);
    if (!key) continue;
    const aisle = item.Ubicación.trim().toUpperCase();
    const bucket = nicheP811Map.get(key) ?? {
      label: getNicheLabel(item),
      aisles: new Map(),
    };
    const cur = bucket.aisles.get(aisle) ?? { lots: 0, units: 0 };
    cur.lots += 1;
    cur.units += item['Stock Actual'];
    bucket.aisles.set(aisle, cur);
    nicheP811Map.set(key, bucket);
  }

  const scatteredP811Violations: ScatteredP811Violation[] = [];
  for (const [nicheKey, data] of nicheP811Map.entries()) {
    if (data.aisles.size <= 1) continue;
    const aisleList = Array.from(data.aisles.entries())
      .map(([aisle, v]) => ({ aisle, ...v }))
      .sort((a, b) => b.lots - a.lots || b.units - a.units);
    const dominant = aisleList[0];
    scatteredP811Violations.push({
      nicheKey,
      nicheLabel: data.label,
      dominantAisle: dominant.aisle,
      aisles: aisleList,
      recommendation: `Consolidar ${data.label} en ${dominant.aisle} (${aisleList.length} pasillos dispersos).`,
    });
  }
  scatteredP811Violations.sort((a, b) => b.aisles.length - a.aisles.length);

  // 4. FIFO Violations per SKU
  const bySku = new Map<string, InventoryItem[]>();
  for (const item of activeItems) {
    const sku = item.Código.trim();
    if (!sku) continue;
    const list = bySku.get(sku) ?? [];
    list.push(item);
    bySku.set(sku, list);
  }

  const fifoViolations: FifoViolation[] = [];
  const fifoIssueCountByAisle = new Map<string, number>();

  const bumpAisleFifo = (ub: string) => {
    const key = ub.trim().toUpperCase();
    fifoIssueCountByAisle.set(key, (fifoIssueCountByAisle.get(key) ?? 0) + 1);
  };

  for (const [codigo, lots] of bySku.entries()) {
    const sorted = [...lots].sort(compareFefoFifo);
    const oldest = sorted[0];
    const oldestMs = parseISODateToEpoch(oldest['Fecha de Ingreso']);

    const p17Lots = sorted.filter((l) => isP17Aisle(l.Ubicación));
    const depLots = sorted.filter((l) => isDepositoLocation(l.Ubicación));

    // Only in Depósito
    if (depLots.length === sorted.length && depLots.length > 0) {
      fifoViolations.push({
        id: `only-dep-${codigo}`,
        type: 'ONLY_IN_DEPOSITO',
        severity: 'MEDIA',
        codigo,
        descripcion: oldest.Descripción,
        nicheLabel: getNicheLabel(oldest),
        oldestLot: oldest,
        newerLot: null,
        daysDifference: 0,
        recommendation: `Todo el stock activo (${oldest['Stock Actual']} u.) está en Depósito (${oldest.Posicion}). Evaluar bajada a salón.`,
      });
      bumpAisleFifo(oldest.Ubicación);
      continue;
    }

    // Oldest in Depósito while newer is in P1-7
    if (isDepositoLocation(oldest.Ubicación) && p17Lots.length > 0) {
      const newerP17 = p17Lots[p17Lots.length - 1];
      const newerMs = parseISODateToEpoch(newerP17['Fecha de Ingreso']);
      const diffDays =
        oldestMs && newerMs ? Math.max(0, Math.round((newerMs - oldestMs) / 86400000)) : 0;
      if (diffDays > 0 || oldestMs !== newerMs) {
        fifoViolations.push({
          id: `old-dep-${codigo}`,
          type: 'OLD_IN_DEPOSITO',
          severity: 'ALTA',
          codigo,
          descripcion: oldest.Descripción,
          nicheLabel: getNicheLabel(oldest),
          oldestLot: oldest,
          newerLot: newerP17,
          daysDifference: diffDays,
          recommendation: `Bajar lote ${oldest['Fecha de Ingreso']} de DEPOSITO · ${oldest.Posicion} antes de consumir ${newerP17.Ubicación} · ${newerP17.Posicion}.`,
        });
        bumpAisleFifo(oldest.Ubicación);
      }
    }

    // Oldest in P8-11 while newer is in P1-7
    if (isP811Aisle(oldest.Ubicación) && p17Lots.length > 0) {
      const newerP17 = p17Lots[p17Lots.length - 1];
      const newerMs = parseISODateToEpoch(newerP17['Fecha de Ingreso']);
      const diffDays =
        oldestMs && newerMs ? Math.max(0, Math.round((newerMs - oldestMs) / 86400000)) : 0;
      if (diffDays > 0) {
        fifoViolations.push({
          id: `old-p811-${codigo}`,
          type: 'OLD_IN_P811',
          severity: 'ALTA',
          codigo,
          descripcion: oldest.Descripción,
          nicheLabel: getNicheLabel(oldest),
          oldestLot: oldest,
          newerLot: newerP17,
          daysDifference: diffDays,
          recommendation: `Priorizar extracción desde ${oldest.Ubicación} · ${oldest.Posicion} (${diffDays}d más antiguo que ${newerP17.Ubicación}).`,
        });
        bumpAisleFifo(oldest.Ubicación);
      }
    }

    // Inverted levels: oldest in level >= 2 while a newer lot is in level <= 1
    const oldestNiv = getEffectiveNivel(oldest.nivel, oldest.Posicion);
    if (oldestNiv !== null && oldestNiv >= 2) {
      const newerLow = sorted.find((l) => {
        if (l.id === oldest.id) return false;
        const n = getEffectiveNivel(l.nivel, l.Posicion);
        if (n === null || n > 1) return false;
        const lMs = parseISODateToEpoch(l['Fecha de Ingreso']);
        return oldestMs !== null && lMs !== null && lMs > oldestMs;
      });
      if (newerLow) {
        const newerMs = parseISODateToEpoch(newerLow['Fecha de Ingreso']);
        const diffDays =
          oldestMs && newerMs ? Math.max(0, Math.round((newerMs - oldestMs) / 86400000)) : 0;
        fifoViolations.push({
          id: `inv-lvl-${codigo}`,
          type: 'INVERTED_LEVEL',
          severity: 'ALTA',
          codigo,
          descripcion: oldest.Descripción,
          nicheLabel: getNicheLabel(oldest),
          oldestLot: oldest,
          newerLot: newerLow,
          daysDifference: diffDays,
          recommendation: `Bajar lote antiguo (${oldest.Ubicación} · ${oldest.Posicion}, Nivel ${oldestNiv}) por encima del más nuevo en ${newerLow.Ubicación} · ${newerLow.Posicion}.`,
        });
        bumpAisleFifo(oldest.Ubicación);
      }
    }
  }

  fifoViolations.sort((a, b) => {
    const sevScore = (s: string) => (s === 'ALTA' ? 0 : 1);
    return sevScore(a.severity) - sevScore(b.severity) || b.daysDifference - a.daysDifference;
  });

  // 5. Aisle Summaries
  const catalogByAisle = new Map<string, Set<string>>();
  for (const slot of positionCatalog) {
    const ub = slot.ubicacion.trim().toUpperCase();
    const set = catalogByAisle.get(ub) ?? new Set<string>();
    set.add(normalizeText(slot.posicion));
    catalogByAisle.set(ub, set);
  }

  const allAisles = new Set<string>(catalogByAisle.keys());
  for (const item of activeItems) {
    allAisles.add(item.Ubicación.trim().toUpperCase());
  }

  const outOfNicheByAisle = new Map<string, number>();
  for (const v of outOfNicheViolations) {
    outOfNicheByAisle.set(v.currentAisle, (outOfNicheByAisle.get(v.currentAisle) ?? 0) + 1);
  }

  const aisleSummaries: AisleSummary[] = Array.from(allAisles)
    .filter((ub) => ub && ub !== '#N/A' && ub !== 'SIN UBICACION')
    .sort((a, b) => a.localeCompare(b, 'es', { numeric: true }))
    .map((ub) => {
      const aisleItems = activeItems.filter((i) => i.Ubicación.trim().toUpperCase() === ub);
      const occupiedSet = new Set(aisleItems.map((i) => normalizeText(i.Posicion)));
      const catalogSet = catalogByAisle.get(ub) ?? new Set<string>();
      let emptyCount = 0;
      for (const pos of catalogSet) {
        if (!occupiedSet.has(pos)) emptyCount += 1;
      }

      const nicheMap = new Map<string, { label: string; lots: number; units: number }>();
      let classified = 0;
      let cohesive = 0;
      for (const item of aisleItems) {
        const label = getNicheLabel(item);
        const nBucket = nicheMap.get(label) ?? { label, lots: 0, units: 0 };
        nBucket.lots += 1;
        nBucket.units += item['Stock Actual'];
        nicheMap.set(label, nBucket);

        if (isP17Aisle(ub)) {
          const nk = getNicheKey(item);
          const home = nk ? nicheHomeAisleP17.get(nk) : undefined;
          if (home) {
            classified += 1;
            if (home === ub) cohesive += 1;
          }
        }
      }

      const topNiches = Array.from(nicheMap.values())
        .sort((a, b) => b.lots - a.lots || b.units - a.units)
        .slice(0, 5);

      return {
        ubicacion: ub,
        activeLots: aisleItems.length,
        totalUnits: aisleItems.reduce((acc, i) => acc + i['Stock Actual'], 0),
        distinctSkus: new Set(aisleItems.map((i) => i.Código.trim())).size,
        occupiedPositions: occupiedSet.size,
        totalCatalogPositions: catalogSet.size,
        emptyPositions: emptyCount,
        cohesionPct: classified > 0 ? Math.round((cohesive / classified) * 100) : null,
        provisionalLots: aisleItems.filter((i) => isProvisionalPosition(i.Posicion)).length,
        outOfNicheLots: outOfNicheByAisle.get(ub) ?? 0,
        fifoIssuesCount: fifoIssueCountByAisle.get(ub) ?? 0,
        topNiches,
      };
    });

  return {
    stats: {
      oldInDepositoCount: fifoViolations.filter((v) => v.type === 'OLD_IN_DEPOSITO').length,
      oldInP811Count: fifoViolations.filter((v) => v.type === 'OLD_IN_P811').length,
      invertedLevelCount: fifoViolations.filter((v) => v.type === 'INVERTED_LEVEL').length,
      onlyInDepositoCount: fifoViolations.filter((v) => v.type === 'ONLY_IN_DEPOSITO').length,
      outOfNicheP17Count: outOfNicheViolations.length,
      scatteredP811Count: scatteredP811Violations.length,
      p17CohesionPct,
    },
    fifoViolations,
    outOfNicheViolations,
    scatteredP811Violations,
    aisleSummaries,
    nicheHomeAisleP17,
  };
}
