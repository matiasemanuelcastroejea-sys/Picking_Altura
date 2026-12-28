import type { InventoryItem, PositionCatalogSlot } from '../types';
import type { ArticleCatalogEntry } from './csv';
import { compareFefoFifo } from './fifo';
import { buildAisleAuditReport } from './aisleAudit';
import {
  getEffectiveNivel,
  getNicheKey,
  getNicheLabel,
  isDepositoLocation,
  isP17Aisle,
  isP811Aisle,
  normalizeText,
} from './warehouseRules';

export interface PutawayRequestItem {
  rowId: string;
  codigo: string;
  cantidad: number;
  descripcionExcel?: string;
  fechaVencimiento?: string;
  mergedCount?: number;
}

export interface PutawayCandidate {
  ubicacion: string;
  posicion: string;
  nivel: number | null;
  stageLabel: string;
  reasonLabel: string;
  detailText: string;
  isProvisional?: boolean;
  totalUnitsInPosition: number;
  distinctSkusInPosition: number;
}

export interface PutawayPlanRow {
  rowId: string;
  codigo: string;
  descripcion: string;
  cantidad: number;
  fechaVencimiento: string;
  isKnownInDb: boolean;
  hasPriorHeightPosition: boolean;
  isProvisionalSuggestion: boolean;
  totalWarehouseStock: number;
  nicheSummary: string;
  newestActiveSummary: string;
  candidates: PutawayCandidate[];
}

export function generatePutawayPlan(
  requests: PutawayRequestItem[],
  items: InventoryItem[],
  _strategy: 'nicho_cascada' | 'libre_rapido' = 'nicho_cascada',
  preferredAisle = 'TODAS',
  positionCatalog: PositionCatalogSlot[] = [],
  articleCatalog?: Map<string, ArticleCatalogEntry>
): { plan: PutawayPlanRow[] } {
  const activeItems = items.filter((i) => i['Stock Actual'] > 0);
  const audit = buildAisleAuditReport(items, positionCatalog);
  const prefNorm = normalizeText(preferredAisle);
  const hasPreferred = prefNorm !== '' && prefNorm !== 'TODAS';

  // Position occupancy map
  const posStats = new Map<
    string,
    { units: number; skus: Set<string>; items: InventoryItem[] }
  >();
  for (const item of activeItems) {
    const key = `${normalizeText(item.Ubicación)}||${normalizeText(item.Posicion)}`;
    const entry = posStats.get(key) ?? { units: 0, skus: new Set<string>(), items: [] };
    entry.units += item['Stock Actual'];
    entry.skus.add(item.Código.trim());
    entry.items.push(item);
    posStats.set(key, entry);
  }

  const freeSlots = positionCatalog.filter((slot) => {
    const key = `${normalizeText(slot.ubicacion)}||${normalizeText(slot.posicion)}`;
    return !posStats.has(key);
  });

  const plan: PutawayPlanRow[] = requests.map((req) => {
    const code = req.codigo.trim();
    const existingForSku = items.filter((i) => i.Código.trim() === code);
    const activeForSku = existingForSku
      .filter((i) => i['Stock Actual'] > 0)
      .sort(compareFefoFifo);
    const catalogEntry = articleCatalog?.get(code);
    const referenceItem = activeForSku[0] ?? existingForSku[0];

    const descripcion =
      referenceItem?.Descripción ||
      catalogEntry?.descripcion ||
      req.descripcionExcel ||
      `PRODUCTO ${code}`;

    const rubro = referenceItem?.RUBRO || catalogEntry?.rubro || '';
    const marca = referenceItem?.MARCA || catalogEntry?.marca || '';
    const submarca = referenceItem?.SUBMARCA || catalogEntry?.submarca || '';
    const nicheKey = getNicheKey({ RUBRO: rubro, MARCA: marca, SUBMARCA: submarca });
    const nicheLabel = getNicheLabel({ RUBRO: rubro, MARCA: marca, SUBMARCA: submarca });
    const homeAisleP17 = nicheKey ? audit.nicheHomeAisleP17.get(nicheKey) ?? null : null;

    const totalWarehouseStock = activeForSku.reduce((a, b) => a + b['Stock Actual'], 0);
    const newestActive = activeForSku[activeForSku.length - 1] ?? null;
    const hasPriorHeightPosition = existingForSku.some((i) => {
      const n = getEffectiveNivel(i.nivel, i.Posicion);
      return n !== null && n >= 1;
    });

    const candidates: PutawayCandidate[] = [];
    const seenKeys = new Set<string>();
    const addCandidate = (c: PutawayCandidate) => {
      const k = `${normalizeText(c.ubicacion)}||${normalizeText(c.posicion)}`;
      if (seenKeys.has(k)) return;
      seenKeys.add(k);
      candidates.push(c);
    };

    const matchesPreferred = (ub: string) => !hasPreferred || normalizeText(ub) === prefNorm;

    // Stage 1: Free slots in home aisle P1-7 (prefer height levels 1-2 for new stock so FIFO stays intact)
    if (homeAisleP17 && matchesPreferred(homeAisleP17)) {
      const homeFree = freeSlots
        .filter((s) => normalizeText(s.ubicacion) === normalizeText(homeAisleP17))
        .sort((a, b) => (a.nivel ?? 9) - (b.nivel ?? 9));
      for (const slot of homeFree.slice(0, 2)) {
        addCandidate({
          ubicacion: slot.ubicacion,
          posicion: slot.posicion,
          nivel: slot.nivel,
          stageLabel: 'Etapa 1 · Nicho Hogar P1-7',
          reasonLabel: `Posición libre en pasillo hogar (${homeAisleP17})`,
          detailText: `Mantiene la cohesión del nicho ${nicheLabel} sin mezclar lotes previos.`,
          totalUnitsInPosition: 0,
          distinctSkusInPosition: 0,
        });
      }
    }

    // Stage 2: Consolidate with existing SKU position (newest lot in height or same aisle)
    if (newestActive && matchesPreferred(newestActive.Ubicación)) {
      const key = `${normalizeText(newestActive.Ubicación)}||${normalizeText(
        newestActive.Posicion
      )}`;
      const stats = posStats.get(key);
      addCandidate({
        ubicacion: newestActive.Ubicación,
        posicion: newestActive.Posicion,
        nivel: getEffectiveNivel(newestActive.nivel, newestActive.Posicion),
        stageLabel: 'Etapa 2 · Consolidación de SKU',
        reasonLabel: 'Misma posición del lote más reciente',
        detailText: `Ya tiene ${newestActive['Stock Actual']} u. (Ing. ${newestActive['Fecha de Ingreso']}). Se crea lote separado para respetar FIFO.`,
        totalUnitsInPosition: stats?.units ?? newestActive['Stock Actual'],
        distinctSkusInPosition: stats?.skus.size ?? 1,
      });
    }

    // Stage 3: Free slots in preferred aisle or P8-11
    const stage3Free = freeSlots
      .filter((s) => {
        if (hasPreferred) return normalizeText(s.ubicacion) === prefNorm;
        return isP17Aisle(s.ubicacion) || isP811Aisle(s.ubicacion);
      })
      .sort((a, b) => (a.nivel ?? 9) - (b.nivel ?? 9));

    for (const slot of stage3Free.slice(0, 2)) {
      addCandidate({
        ubicacion: slot.ubicacion,
        posicion: slot.posicion,
        nivel: slot.nivel,
        stageLabel: isP811Aisle(slot.ubicacion)
          ? 'Etapa 3 · Respaldo P8-11'
          : 'Etapa 3 · Posición Libre Salón',
        reasonLabel: `Slot vacío disponible en ${slot.ubicacion}`,
        detailText: 'Posición del catálogo sin stock activo actual.',
        totalUnitsInPosition: 0,
        distinctSkusInPosition: 0,
      });
    }

    // Stage 4: Free slots in Depósito
    const depFree = freeSlots
      .filter((s) => isDepositoLocation(s.ubicacion) && matchesPreferred(s.ubicacion))
      .sort((a, b) => (a.nivel ?? 9) - (b.nivel ?? 9));

    for (const slot of depFree.slice(0, 2)) {
      addCandidate({
        ubicacion: slot.ubicacion,
        posicion: slot.posicion,
        nivel: slot.nivel,
        stageLabel: 'Etapa 4 · Pulmón Depósito',
        reasonLabel: 'Posición libre en Depósito',
        detailText: 'Ideal para stock de respaldo o ingresos de alto volumen.',
        totalUnitsInPosition: 0,
        distinctSkusInPosition: 0,
      });
    }

    // Stage 5: Provisional fallback
    let isProvisionalSuggestion = false;
    if (candidates.length === 0) {
      isProvisionalSuggestion = true;
      const fallbackUb = hasPreferred
        ? preferredAisle.toUpperCase()
        : homeAisleP17 || 'DEPOSITO';
      addCandidate({
        ubicacion: fallbackUb,
        posicion: 'PROVISORIA',
        nivel: null,
        stageLabel: 'Etapa 5 · Provisoria',
        reasonLabel: 'Sin slots libres en catálogo para el filtro',
        detailText: 'Asignación provisoria hasta liberar una posición definitiva.',
        isProvisional: true,
        totalUnitsInPosition: 0,
        distinctSkusInPosition: 0,
      });
    }

    return {
      rowId: req.rowId,
      codigo: code,
      descripcion,
      cantidad: req.cantidad,
      fechaVencimiento: req.fechaVencimiento || '',
      isKnownInDb: existingForSku.length > 0 || Boolean(catalogEntry),
      hasPriorHeightPosition,
      isProvisionalSuggestion,
      totalWarehouseStock,
      nicheSummary: nicheLabel,
      newestActiveSummary: newestActive
        ? `${newestActive.Ubicación} · ${newestActive.Posicion} (${newestActive['Stock Actual']} u., Ing. ${newestActive['Fecha de Ingreso']})`
        : '',
      candidates: candidates.slice(0, 6),
    };
  });

  return { plan };
}
