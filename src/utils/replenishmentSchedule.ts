import type {
  ExternalReplenisherRule,
  InventoryItem,
  ScheduledReplenishment,
} from '../types';
import { compareFefoFifo, formatDateISO } from './fifo';
import { getEffectiveNivel, getNivelDisplayInfo, normalizeText } from './warehouseRules';

export interface Level2MuleroAlert {
  id: string;
  source: 'PROGRAMADA' | 'EXTERNO_PREVISTO';
  scheduleId: string;
  fechaProgramada: string;
  turno: string;
  tipoRepositor: string;
  responsable: string;
  scopeLabel: string;
  urgente: boolean;
  item: InventoryItem;
  nivel: number;
  motivoBajada: string;
  confirmada: boolean;
  cancelada: boolean;
}

function matchesScope(
  item: InventoryItem,
  scope: {
    marca?: string;
    submarca?: string;
    rubro?: string;
    subRubro?: string;
    codigosEspecificos?: string[];
  }
): boolean {
  if (scope.codigosEspecificos && scope.codigosEspecificos.length > 0) {
    return scope.codigosEspecificos.includes(item.Código.trim());
  }
  const m = normalizeText(scope.marca);
  const sm = normalizeText(scope.submarca);
  const r = normalizeText(scope.rubro);
  const sr = normalizeText(scope.subRubro);

  if (!m && !sm && !r && !sr) return false;

  const itemM = normalizeText(item.MARCA);
  const itemSM = normalizeText(item.SUBMARCA);
  const itemR = normalizeText(item.RUBRO);
  const itemSR = normalizeText(item['SUB RUBRO']);
  const itemDesc = normalizeText(item.Descripción);

  if (m && !itemM.includes(m) && !itemDesc.includes(m)) return false;
  if (sm && !itemSM.includes(sm) && !itemDesc.includes(sm)) return false;
  if (r && !itemR.includes(r) && !itemSR.includes(r)) return false;
  if (sr && !itemSR.includes(sr)) return false;

  return true;
}

function buildScopeLabel(scope: {
  marca?: string;
  submarca?: string;
  rubro?: string;
  subRubro?: string;
  codigosEspecificos?: string[];
}): string {
  const parts = [scope.marca, scope.submarca, scope.rubro, scope.subRubro]
    .map((s) => (s || '').trim())
    .filter(Boolean);
  if (parts.length > 0) return parts.join(' · ');
  if (scope.codigosEspecificos?.length) {
    return `${scope.codigosEspecificos.length} código(s) específicos`;
  }
  return 'Alcance general';
}

function getNextDateForWeekdays(days: number[], refDate: Date = new Date()): string {
  if (!days || days.length === 0) return formatDateISO(refDate);
  // JS getDay(): 0=Sun..6=Sat; sheet uses 1=Mon..7=Sun (or 0=Sun)
  for (let offset = 0; offset < 7; offset++) {
    const candidate = new Date(refDate);
    candidate.setDate(refDate.getDate() + offset);
    const jsDay = candidate.getDay();
    const isoDay = jsDay === 0 ? 7 : jsDay;
    if (days.includes(isoDay) || days.includes(jsDay)) {
      return formatDateISO(candidate);
    }
  }
  return formatDateISO(refDate);
}

export function buildLevel2MuleroAlerts(
  items: InventoryItem[],
  scheduledReplenishments: ScheduledReplenishment[],
  externalReplenisherRules: ExternalReplenisherRule[]
): Level2MuleroAlert[] {
  const activeItems = items.filter((i) => i['Stock Actual'] > 0);
  const bySku = new Map<string, InventoryItem[]>();
  for (const item of activeItems) {
    const sku = item.Código.trim();
    const list = bySku.get(sku) ?? [];
    list.push(item);
    bySku.set(sku, list);
  }
  for (const list of bySku.values()) {
    list.sort(compareFefoFifo);
  }

  const alerts: Level2MuleroAlert[] = [];
  const emittedPairs = new Set<string>();

  const evaluateScope = (params: {
    source: 'PROGRAMADA' | 'EXTERNO_PREVISTO';
    scheduleId: string;
    fechaProgramada: string;
    turno: string;
    tipoRepositor: string;
    responsable: string;
    urgente: boolean;
    confirmadas: Set<string>;
    canceladas: Set<string>;
    scope: {
      marca?: string;
      submarca?: string;
      rubro?: string;
      subRubro?: string;
      codigosEspecificos?: string[];
    };
  }) => {
    const scopeLabel = buildScopeLabel(params.scope);
    const matched = activeItems.filter((item) => matchesScope(item, params.scope));

    // Only items in height (nivel >= 2) need lowering by mulero
    const heightItems = matched
      .map((item) => ({ item, nivel: getEffectiveNivel(item.nivel, item.Posicion) }))
      .filter((entry): entry is { item: InventoryItem; nivel: number } => {
        return entry.nivel !== null && entry.nivel >= 2;
      })
      .sort((a, b) => compareFefoFifo(a.item, b.item));

    for (const { item, nivel } of heightItems) {
      const pairKey = `${params.scheduleId}::${item.id}`;
      if (emittedPairs.has(pairKey)) continue;
      emittedPairs.add(pairKey);

      const skuLots = bySku.get(item.Código.trim()) ?? [item];
      const hasLowStock = skuLots.some((l) => {
        const n = getEffectiveNivel(l.nivel, l.Posicion);
        return n !== null && n <= 1;
      });
      const isFifoFirst = skuLots[0]?.id === item.id;
      const nivelLabel = getNivelDisplayInfo(nivel, item.Posicion).label;

      const motivoBajada = !hasLowStock
        ? `Todo el stock activo de este producto está en altura (${nivelLabel})`
        : isFifoFirst
        ? `Prioridad #1 FIFO en altura (${nivelLabel})`
        : `Respaldo en altura (${nivelLabel})`;

      alerts.push({
        id: pairKey,
        source: params.source,
        scheduleId: params.scheduleId,
        fechaProgramada: params.fechaProgramada,
        turno: params.turno === 'TARDE' ? 'Turno Tarde' : 'Turno Mañana',
        tipoRepositor: params.tipoRepositor === 'EXTERNO' ? 'Externo' : 'Interno',
        responsable: params.responsable || 'Sin asignar',
        scopeLabel,
        urgente: params.urgente,
        item,
        nivel,
        motivoBajada,
        confirmada: params.confirmadas.has(item.id),
        cancelada: params.canceladas.has(item.id),
      });
    }
  };

  for (const rep of scheduledReplenishments) {
    if (normalizeText(rep.estado) === 'CANCELADA') continue;
    evaluateScope({
      source: 'PROGRAMADA',
      scheduleId: rep.id,
      fechaProgramada: rep.fechaProgramada,
      turno: rep.turno,
      tipoRepositor: rep.tipoRepositor,
      responsable: rep.responsable,
      urgente: rep.urgente,
      confirmadas: new Set(rep.bajadasConfirmadas || []),
      canceladas: new Set(rep.bajadasCanceladas || []),
      scope: {
        marca: rep.marca,
        submarca: rep.submarca,
        rubro: rep.rubro,
        subRubro: rep.subRubro,
        codigosEspecificos: rep.codigosEspecificos,
      },
    });
  }

  for (const rule of externalReplenisherRules) {
    if (!rule.activo) continue;
    // Skip if already covered by an explicit scheduled replenishment for the same responsable+marca
    const alreadyScheduled = scheduledReplenishments.some(
      (r) =>
        normalizeText(r.responsable) === normalizeText(rule.responsable) &&
        normalizeText(r.marca) === normalizeText(rule.marca) &&
        normalizeText(r.rubro) === normalizeText(rule.rubro)
    );
    if (alreadyScheduled) continue;

    evaluateScope({
      source: 'EXTERNO_PREVISTO',
      scheduleId: rule.id,
      fechaProgramada: getNextDateForWeekdays(rule.diasSemana),
      turno: rule.turno,
      tipoRepositor: 'EXTERNO',
      responsable: rule.responsable,
      urgente: false,
      confirmadas: new Set(),
      canceladas: new Set(),
      scope: {
        marca: rule.marca,
        submarca: rule.submarca,
        rubro: rule.rubro,
        subRubro: rule.subRubro,
      },
    });
  }

  return alerts;
}
