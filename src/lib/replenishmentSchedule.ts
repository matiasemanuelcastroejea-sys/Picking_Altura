import * as XLSX from 'xlsx';
import type {
  ExternalReplenisherRule,
  InventoryItem,
  ReplenishmentActorType,
  ReplenishmentPlanStatus,
  ReplenishmentShift,
  ScheduledReplenishment,
} from '../types';
import { compareFefoFifo, formatDateISO, parseISODateToEpoch } from './fifo';
import {
  classifyWarehouseZone,
  extractPasilloNumber,
  getEffectiveNivel,
  getNivelDisplayInfo,
  isProvisionalPosition,
  normalizeZoneText,
} from './warehouseRules';

export const SCHEDULE_SHEET_TITLE = 'Reposicion_Programada';
export const LOWERING_LOG_SHEET_TITLE = 'Registro_Bajadas';

export const LOWERING_LOG_HEADERS = [
  'Fecha',
  'Hora',
  'Acción',
  'Usuario',
  'Cuenta Google',
  'Ubicación',
  'Posición',
  'Nivel',
  'Código',
  'Descripción',
  'Cantidad',
  'Fecha Programada',
  'Turno',
  'Tipo Repositor',
  'Responsable',
  'Motivo / Notas',
] as const;

export const SCHEDULE_SHEET_HEADERS = [
  'TipoRegistro',
  'ID',
  'FechaProgramada',
  'DiasSemana',
  'Turno',
  'TipoRepositor',
  'Responsable',
  'Marca',
  'Submarca',
  'Rubro',
  'SubRubro',
  'SoloEnFalta',
  'CodigosEspecificos',
  'Estado',
  'Urgente',
  'BajadasConfirmadas',
  'Notas',
  'CreadaEn',
  'BajadasCanceladas',
  'PosicionesEspecificas',
] as const;

export const WEEKDAY_OPTIONS: Array<{ day: number; short: string; label: string }> = [
  { day: 1, short: 'Lun', label: 'Lunes' },
  { day: 2, short: 'Mar', label: 'Martes' },
  { day: 3, short: 'Mié', label: 'Miércoles' },
  { day: 4, short: 'Jue', label: 'Jueves' },
  { day: 5, short: 'Vie', label: 'Viernes' },
  { day: 6, short: 'Sáb', label: 'Sábado' },
  { day: 0, short: 'Dom', label: 'Domingo' },
];

export interface ReplenishmentScope {
  marca: string;
  submarca: string;
  rubro: string;
  subrubro: string;
  onlyRestockAlerts?: boolean;
  codigosEspecificos?: string[];
  posicionesEspecificas?: string[];
}

export interface ScopeProductSummary {
  codigo: string;
  descripcion: string;
  marca: string;
  submarca: string;
  rubro: string;
  subrubro: string;
  activePositions: InventoryItem[];
  totalStock: number;
  isRestockAlert?: boolean;
  earliestIngresoEpoch?: number | null;
  requiresLevel2: boolean;
  level2Positions: Array<{
    item: InventoryItem;
    nivel: number;
    isPrimaryFifo: boolean;
    onlyHighStock: boolean;
    reasonText: string;
  }>;
}

export interface Level2MuleroAlert {
  alertKey: string;
  source: 'PROGRAMADA' | 'EXTERNO_PREVISTO';
  planId: string;
  ruleId?: string;
  fechaProgramada: string;
  turno: ReplenishmentShift;
  tipoRepositor: ReplenishmentActorType;
  responsable: string;
  scopeLabel: string;
  item: InventoryItem;
  nivel: number;
  isPrimaryFifo: boolean;
  onlyHighStock: boolean;
  reasonText: string;
  esUrgente: boolean;
  confirmada: boolean;
  cancelada: boolean;
  notas: string;
}

export interface ProjectedExternalVisit {
  rule: ExternalReplenisherRule;
  fechaProgramada: string;
  relativeLabel: string;
  matchingProductsCount: number;
  level2PositionsCount: number;
  alreadyScheduled: boolean;
}

export function getTodayISO(referenceDate: Date = new Date()): string {
  return formatDateISO(referenceDate);
}

export function getTomorrowISO(referenceDate: Date = new Date()): string {
  const next = new Date(referenceDate);
  next.setDate(next.getDate() + 1);
  return formatDateISO(next);
}

export function getWeekdayForISO(isoDate: string): number | null {
  const m = isoDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCDay();
}

export function getShiftLabel(shift: ReplenishmentShift): string {
  switch (shift) {
    case 'MANANA':
      return 'Turno Mañana';
    case 'TARDE':
      return 'Turno Tarde';
    case 'TODO_EL_DIA':
      return 'Todo el día';
  }
}

export function getShiftOrder(shift: ReplenishmentShift): number {
  if (shift === 'MANANA') return 0;
  if (shift === 'TODO_EL_DIA') return 1;
  return 2;
}

export function getRelativeDateLabel(isoDate: string, referenceDate: Date = new Date()): string {
  const today = getTodayISO(referenceDate);
  const tomorrow = getTomorrowISO(referenceDate);
  if (isoDate === today) return 'Hoy';
  if (isoDate === tomorrow) return 'Mañana';
  const wd = getWeekdayForISO(isoDate);
  const wdLabel = WEEKDAY_OPTIONS.find((w) => w.day === wd)?.short;
  return wdLabel ? `${wdLabel} ${isoDate}` : isoDate;
}

export function formatWeekdaysShort(days: number[]): string {
  const ordered = WEEKDAY_OPTIONS.filter((w) => days.includes(w.day));
  return ordered.map((w) => w.short).join(' · ') || 'Sin días';
}

export function buildItemPositionSpecKey(ubicacion: string, posicion: string): string {
  return `${normalizeZoneText(ubicacion)}||${normalizeZoneText(posicion)}`;
}

export function normalizePositionSpecKey(rawSpec: string): string | null {
  const trimmed = String(rawSpec ?? '').trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s*(?:\|\||\||·)\s*/).filter(Boolean);
  if (parts.length < 2) return null;
  return buildItemPositionSpecKey(parts[0], parts.slice(1).join(' '));
}

/**
 * Devuelve las posiciones específicas del plan.
 * Incluye retrocompatibilidad con pedidos urgentes creados antes de guardar `posicionesEspecificas`,
 * extrayendo "Ubicación · Posición" desde el campo `notas` si corresponde.
 */
export function resolveEffectivePlanPositions(plan: ScheduledReplenishment): string[] {
  if (plan.posicionesEspecificas && plan.posicionesEspecificas.length > 0) {
    return plan.posicionesEspecificas.map((p) => p.trim()).filter(Boolean);
  }
  if (plan.esUrgente && plan.notas) {
    const match = plan.notas.match(
      /Bajada urgente solicitada para\s+(.+?)\s*·\s*([^\s(]+)/i
    );
    if (match?.[1] && match?.[2]) {
      return [`${match[1].trim()} · ${match[2].trim()}`];
    }
  }
  return [];
}

export function formatScopeLabel(scope: {
  marca?: string;
  submarca?: string;
  rubro?: string;
  subrubro?: string;
  onlyRestockAlerts?: boolean;
  codigosEspecificos?: string[];
  posicionesEspecificas?: string[];
}): string {
  const parts = [
    scope.marca === '__SIN_CLASIFICAR__' ? 'Sin clasificar' : scope.marca,
    scope.submarca,
    scope.rubro,
    scope.subrubro,
  ].filter(Boolean);

  if (scope.posicionesEspecificas && scope.posicionesEspecificas.length > 0) {
    const posText =
      scope.posicionesEspecificas.length === 1
        ? scope.posicionesEspecificas[0]
        : `${scope.posicionesEspecificas.length} posiciones`;
    const codeText =
      scope.codigosEspecificos && scope.codigosEspecificos.length === 1
        ? ` · SKU ${scope.codigosEspecificos[0]}`
        : '';
    return `${posText}${codeText}`;
  }

  if (scope.codigosEspecificos && scope.codigosEspecificos.length > 0) {
    const base = parts.length > 0 ? `${parts.join(' · ')} · ` : '';
    return `${base}${
      scope.codigosEspecificos.length === 1
        ? `SKU ${scope.codigosEspecificos[0]}`
        : `${scope.codigosEspecificos.length} SKUs`
    }`;
  }

  if (parts.length === 0) {
    return scope.onlyRestockAlerts ? 'Solo productos en falta' : 'Todo el depósito';
  }
  return scope.onlyRestockAlerts ? `${parts.join(' · ')} (En falta)` : parts.join(' · ');
}

function getLocationSortRank(ubicacion: string): number {
  const zone = classifyWarehouseZone(ubicacion);
  const pasillo = extractPasilloNumber(ubicacion);
  if (zone === 'PASILLO_1_7' && pasillo !== null) return pasillo;
  if (zone === 'PASILLO_8_11' && pasillo !== null) return 10 + pasillo;
  if (zone === 'DEPOSITO') return 100;
  return 200;
}

/**
 * Analiza qué productos activos coinciden con el alcance de una reposición programada o regla de externo,
 * y detecta exactamente qué posiciones en Nivel 2+ (altura que requiere tercero/mulero) serán necesarias.
 */
export function evaluateScopeProductsAndLevel2(
  items: InventoryItem[],
  scope: ReplenishmentScope,
  recentDays = 7
): ScopeProductSummary[] {
  const byCode = new Map<string, InventoryItem[]>();
  let maxIngresoEpoch = 0;

  for (const item of items) {
    const code = item.Código?.trim();
    const key =
      code && code !== 'NO DISPONIBLE' && code !== 'ADMIN'
        ? code
        : `DESC::${(item.Descripción || item.id).trim().toUpperCase()}`;

    let list = byCode.get(key);
    if (!list) {
      list = [];
      byCode.set(key, list);
    }
    list.push(item);

    if (item['Stock Actual'] > 0) {
      const e = parseISODateToEpoch(item['Fecha de Ingreso']);
      if (e !== null && e > maxIngresoEpoch) maxIngresoEpoch = e;
    }
  }

  const now = new Date();
  const referenceEpoch =
    maxIngresoEpoch > 0
      ? maxIngresoEpoch
      : Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const windowMs = recentDays * 86_400_000;

  const targetCodesSet =
    scope.codigosEspecificos && scope.codigosEspecificos.length > 0
      ? new Set(scope.codigosEspecificos.map((c) => c.trim()))
      : null;

  const targetPositionsSet =
    scope.posicionesEspecificas && scope.posicionesEspecificas.length > 0
      ? new Set(
          scope.posicionesEspecificas
            .map((p) => normalizePositionSpecKey(p))
            .filter((k): k is string => Boolean(k))
        )
      : null;

  const summaries: ScopeProductSummary[] = [];

  for (const [, records] of byCode.entries()) {
    const activePositions = records
      .filter((r) => r['Stock Actual'] > 0)
      .sort(compareFefoFifo);
    if (activePositions.length === 0) continue;

    const firstActive = activePositions[0];
    const codigo = firstActive.Código?.trim() || '';
    const descripcion =
      records.find((r) => r.Descripción?.trim())?.Descripción?.trim() || 'Sin descripción';
    const marca = records.find((r) => r.MARCA?.trim())?.MARCA?.trim() || '';
    const submarca = records.find((r) => r.SUBMARCA?.trim())?.SUBMARCA?.trim() || '';
    const rubro = records.find((r) => r.RUBRO?.trim())?.RUBRO?.trim() || '';
    const subrubro = records.find((r) => r['SUB RUBRO']?.trim())?.['SUB RUBRO']?.trim() || '';

    if (targetCodesSet) {
      if (!codigo || !targetCodesSet.has(codigo)) continue;
    } else {
      if (scope.marca === '__SIN_CLASIFICAR__') {
        if (marca) continue;
      } else if (scope.marca && normalizeZoneText(marca) !== normalizeZoneText(scope.marca)) {
        continue;
      }
      if (scope.submarca && normalizeZoneText(submarca) !== normalizeZoneText(scope.submarca)) {
        continue;
      }
      if (scope.rubro && normalizeZoneText(rubro) !== normalizeZoneText(scope.rubro)) {
        continue;
      }
      if (scope.subrubro && normalizeZoneText(subrubro) !== normalizeZoneText(scope.subrubro)) {
        continue;
      }
    }

    let earliestActiveEpoch: number | null = null;
    for (const pos of activePositions) {
      const e = parseISODateToEpoch(pos['Fecha de Ingreso']);
      if (e !== null && (earliestActiveEpoch === null || e < earliestActiveEpoch)) {
        earliestActiveEpoch = e;
      }
    }
    const hasOlderActive = activePositions.some((pos) => {
      const e = parseISODateToEpoch(pos['Fecha de Ingreso']);
      return e !== null && referenceEpoch - e > windowMs;
    });
    const isEarliestRecent =
      earliestActiveEpoch !== null &&
      referenceEpoch - earliestActiveEpoch >= 0 &&
      referenceEpoch - earliestActiveEpoch <= windowMs;
    const isRestockAlert = isEarliestRecent && !hasOlderActive;

    if (scope.onlyRestockAlerts && !targetCodesSet && !isRestockAlert) {
      continue;
    }

    const totalStock = activePositions.reduce((s, r) => s + r['Stock Actual'], 0);

    // Determinar si el producto tiene stock accesible a nivel del piso (Nivel 0) fuera de provisorias
    const hasAccessibleFloor = activePositions.some((pos) => {
      if (isProvisionalPosition(pos.Posicion)) return false;
      const eff = getEffectiveNivel(pos.nivel, pos.Posicion);
      return eff !== null && eff === 0;
    });

    const level2Positions: ScopeProductSummary['level2Positions'] = [];
    activePositions.forEach((pos, idx) => {
      if (isProvisionalPosition(pos.Posicion)) return;
      const effNivel = getEffectiveNivel(pos.nivel, pos.Posicion);
      if (effNivel === null || effNivel < 1) return;

      const isPrimaryFifo = idx === 0;
      const onlyHighStock = !hasAccessibleFloor;

      if (targetPositionsSet && targetPositionsSet.size > 0) {
        const posKey = buildItemPositionSpecKey(pos.Ubicación, pos.Posicion);
        if (!targetPositionsSet.has(posKey)) return;

        const nivelName = getNivelDisplayInfo(effNivel, pos.Posicion).shortLabel;
        level2Positions.push({
          item: pos,
          nivel: effNivel,
          isPrimaryFifo,
          onlyHighStock,
          reasonText: `Bajada puntual solicitada (${pos.Ubicación} · ${pos.Posicion} · ${nivelName})`,
        });
        return;
      }

      const isExplicitRequest = Boolean(targetCodesSet);

      if (isPrimaryFifo || onlyHighStock || isExplicitRequest) {
        const nivelName = getNivelDisplayInfo(effNivel, pos.Posicion).shortLabel;
        const reasonText = isPrimaryFifo
          ? onlyHighStock
            ? `Prioridad #1 FIFO y único stock en altura (${nivelName})`
            : `Prioridad #1 FIFO en ${nivelName} (requiere bajada para respetar antigüedad)`
          : onlyHighStock
          ? `Todo el stock activo de este producto está en altura (${nivelName})`
          : `Solicitado específicamente desde ${nivelName}`;

        level2Positions.push({
          item: pos,
          nivel: effNivel,
          isPrimaryFifo,
          onlyHighStock,
          reasonText,
        });
      }
    });

    summaries.push({
      codigo,
      descripcion,
      marca,
      submarca,
      rubro,
      subrubro,
      activePositions,
      totalStock,
      isRestockAlert,
      earliestIngresoEpoch: earliestActiveEpoch,
      requiresLevel2: level2Positions.length > 0,
      level2Positions,
    });
  }

  summaries.sort((a, b) => {
    if (Boolean(a.isRestockAlert) !== Boolean(b.isRestockAlert)) {
      return a.isRestockAlert ? -1 : 1;
    }
    if (a.isRestockAlert && b.isRestockAlert) {
      const ea = a.earliestIngresoEpoch ?? 0;
      const eb = b.earliestIngresoEpoch ?? 0;
      if (ea !== eb) return eb - ea;
    }
    return a.descripcion.localeCompare(b.descripcion);
  });

  return summaries;
}

/**
 * Proyecta las visitas de repositores externos para Hoy y Mañana según sus días fijos de la semana.
 */
export function buildProjectedExternalVisits(
  items: InventoryItem[],
  externalRules: ExternalReplenisherRule[],
  scheduledPlans: ScheduledReplenishment[],
  referenceDate: Date = new Date()
): ProjectedExternalVisit[] {
  const datesToProject = [
    { iso: getTodayISO(referenceDate), label: 'Hoy' },
    { iso: getTomorrowISO(referenceDate), label: 'Mañana' },
  ];

  const visits: ProjectedExternalVisit[] = [];

  for (const { iso, label } of datesToProject) {
    const wd = getWeekdayForISO(iso);
    if (wd === null) continue;

    for (const rule of externalRules) {
      if (!rule.activo) continue;
      if (!rule.diasSemana.includes(wd)) continue;

      const alreadyScheduled = scheduledPlans.some(
        (p) =>
          p.estado !== 'COMPLETADA' &&
          p.fechaProgramada === iso &&
          p.tipoRepositor === 'EXTERNO' &&
          normalizeZoneText(p.marca) === normalizeZoneText(rule.marca) &&
          normalizeZoneText(p.submarca) === normalizeZoneText(rule.submarca) &&
          normalizeZoneText(p.rubro) === normalizeZoneText(rule.rubro)
      );

      const evaluated = evaluateScopeProductsAndLevel2(items, {
        marca: rule.marca,
        submarca: rule.submarca,
        rubro: rule.rubro,
        subrubro: rule.subrubro,
      });
      const level2Count = evaluated.reduce((s, p) => s + p.level2Positions.length, 0);

      visits.push({
        rule,
        fechaProgramada: iso,
        relativeLabel: label,
        matchingProductsCount: evaluated.length,
        level2PositionsCount: level2Count,
        alreadyScheduled,
      });
    }
  }

  return visits.sort((a, b) => {
    const dCmp = a.fechaProgramada.localeCompare(b.fechaProgramada);
    if (dCmp !== 0) return dCmp;
    const sCmp = getShiftOrder(a.rule.turno) - getShiftOrder(b.rule.turno);
    if (sCmp !== 0) return sCmp;
    return a.rule.nombreProveedor.localeCompare(b.rule.nombreProveedor, 'es');
  });
}

/**
 * Construye el listado consolidado de Alertas de Bajada Nivel 2 para la pestaña Control (Mulero / Encargado):
 * - Incluye todas las reposiciones programadas activas (internas o externas confirmadas) con stock en Nivel >= 2.
 * - Incluye las pre-alertas proyectadas para Hoy y Mañana de repositores externos con días fijos.
 */
export function buildLevel2MuleroAlerts(
  items: InventoryItem[],
  scheduledPlans: ScheduledReplenishment[],
  externalRules: ExternalReplenisherRule[],
  referenceDate: Date = new Date()
): Level2MuleroAlert[] {
  const alerts: Level2MuleroAlert[] = [];

  // 1. Reposiciones programadas activas (PROGRAMADA o EN_CURSO)
  for (const plan of scheduledPlans) {
    if (plan.estado === 'COMPLETADA') continue;

    const effectivePositions = resolveEffectivePlanPositions(plan);
    const evaluated = evaluateScopeProductsAndLevel2(items, {
      marca: plan.marca,
      submarca: plan.submarca,
      rubro: plan.rubro,
      subrubro: plan.subrubro,
      onlyRestockAlerts: plan.onlyRestockAlerts,
      codigosEspecificos: plan.codigosEspecificos,
      posicionesEspecificas: effectivePositions,
    });

    const scopeLabel = formatScopeLabel({
      ...plan,
      posicionesEspecificas: effectivePositions,
    });
    const confirmedSet = new Set(plan.bajadasConfirmadas);
    const cancelledSet = new Set(plan.bajadasCanceladas ?? []);

    for (const prod of evaluated) {
      for (const lv of prod.level2Positions) {
        const isConfirmed = confirmedSet.has(lv.item.id);
        const isCancelled = !isConfirmed && cancelledSet.has(lv.item.id);
        alerts.push({
          alertKey: `plan:${plan.id}:${lv.item.id}`,
          source: 'PROGRAMADA',
          planId: plan.id,
          fechaProgramada: plan.fechaProgramada,
          turno: plan.turno,
          tipoRepositor: plan.tipoRepositor,
          responsable:
            plan.responsable.trim() ||
            (plan.tipoRepositor === 'INTERNO' ? 'Repositor interno' : 'Repositor externo'),
          scopeLabel,
          item: lv.item,
          nivel: lv.nivel,
          isPrimaryFifo: lv.isPrimaryFifo,
          onlyHighStock: lv.onlyHighStock,
          reasonText: lv.reasonText,
          esUrgente: Boolean(plan.esUrgente),
          confirmada: isConfirmed,
          cancelada: isCancelled,
          notas: plan.notas,
        });
      }
    }
  }

  // 2. Pre-alertas proyectadas para Hoy y Mañana de repositores externos (días fijos)
  const projectedVisits = buildProjectedExternalVisits(
    items,
    externalRules,
    scheduledPlans,
    referenceDate
  );

  for (const visit of projectedVisits) {
    if (visit.alreadyScheduled) continue;
    const rule = visit.rule;
    const evaluated = evaluateScopeProductsAndLevel2(items, {
      marca: rule.marca,
      submarca: rule.submarca,
      rubro: rule.rubro,
      subrubro: rule.subrubro,
    });
    const scopeLabel = formatScopeLabel(rule);

    for (const prod of evaluated) {
      for (const lv of prod.level2Positions) {
        alerts.push({
          alertKey: `ext:${rule.id}:${visit.fechaProgramada}:${lv.item.id}`,
          source: 'EXTERNO_PREVISTO',
          planId: `ext-preview-${rule.id}-${visit.fechaProgramada}`,
          ruleId: rule.id,
          fechaProgramada: visit.fechaProgramada,
          turno: rule.turno,
          tipoRepositor: 'EXTERNO',
          responsable: rule.nombreProveedor || 'Repositor externo',
          scopeLabel,
          item: lv.item,
          nivel: lv.nivel,
          isPrimaryFifo: lv.isPrimaryFifo,
          onlyHighStock: lv.onlyHighStock,
          reasonText: `Visita externa prevista (${visit.relativeLabel}) · ${lv.reasonText}`,
          esUrgente: false,
          confirmada: false,
          cancelada: false,
          notas: rule.notas,
        });
      }
    }
  }

  const getStatusOrder = (a: Level2MuleroAlert) =>
    a.confirmada ? 1 : a.cancelada ? 2 : 0;

  // Ordenar: pendientes primero -> urgentes -> fecha -> turno -> bajadas -> canceladas -> recorrido pasillo/posición
  alerts.sort((a, b) => {
    const stA = getStatusOrder(a);
    const stB = getStatusOrder(b);
    if (stA !== stB) return stA - stB;
    if (a.esUrgente !== b.esUrgente) return a.esUrgente ? -1 : 1;
    const dCmp = a.fechaProgramada.localeCompare(b.fechaProgramada);
    if (dCmp !== 0) return dCmp;
    const tCmp = getShiftOrder(a.turno) - getShiftOrder(b.turno);
    if (tCmp !== 0) return tCmp;
    if (a.source !== b.source) return a.source === 'PROGRAMADA' ? -1 : 1;

    const rankA = getLocationSortRank(a.item.Ubicación);
    const rankB = getLocationSortRank(b.item.Ubicación);
    if (rankA !== rankB) return rankA - rankB;

    const posCmp = a.item.Posicion.localeCompare(b.item.Posicion, 'es', { numeric: true });
    if (posCmp !== 0) return posCmp;
    return a.item.Descripción.localeCompare(b.item.Descripción, 'es');
  });

  return alerts;
}

export interface GroupedMuleroAlert {
  groupKey: string;
  primaryAlert: Level2MuleroAlert;
  alerts: Level2MuleroAlert[];
  ubicacion: string;
  posicion: string;
  nivel: number;
  totalUnits: number;
  distinctCodesCount: number;
  hasPrimaryFifo: boolean;
  esUrgente: boolean;
  confirmada: boolean;
  cancelada: boolean;
  fechaProgramada: string;
  turno: ReplenishmentShift;
  tipoRepositor: ReplenishmentActorType;
  responsable: string;
  scopeLabel: string;
  source: 'PROGRAMADA' | 'EXTERNO_PREVISTO';
  planId: string;
  ruleId?: string;
  notas: string;
}

/**
 * Agrupa las alertas de bajada en altura por posición física (Ubicación + Posición)
 * dentro de cada reposición/turno/estado para que el mulero no vea repetida la misma
 * posición cuando contiene múltiples códigos o lotes.
 */
export function groupLevel2AlertsByPosition(
  alerts: Level2MuleroAlert[]
): GroupedMuleroAlert[] {
  const groupsMap = new Map<string, Level2MuleroAlert[]>();
  const orderedKeys: string[] = [];

  for (const alert of alerts) {
    const statusKey = alert.confirmada
      ? 'BAJADO'
      : alert.cancelada
      ? 'CANCELADO'
      : 'PENDIENTE';
    const ubNorm = normalizeZoneText(alert.item.Ubicación);
    const posNorm = normalizeZoneText(alert.item.Posicion);
    const groupKey = `${alert.source}|${alert.planId}|${alert.fechaProgramada}|${alert.turno}|${statusKey}|${ubNorm}|${posNorm}`;

    let bucket = groupsMap.get(groupKey);
    if (!bucket) {
      bucket = [];
      groupsMap.set(groupKey, bucket);
      orderedKeys.push(groupKey);
    }
    bucket.push(alert);
  }

  return orderedKeys.map((groupKey) => {
    const bucket = groupsMap.get(groupKey)!;
    // Priorizar el SKU #1 FIFO y luego orden FEFO/FIFO dentro de la misma posición física
    const sortedBucket = [...bucket].sort((a, b) => {
      if (a.isPrimaryFifo !== b.isPrimaryFifo) return a.isPrimaryFifo ? -1 : 1;
      return compareFefoFifo(a.item, b.item);
    });

    const primary = sortedBucket[0];
    const distinctCodes = new Set(
      sortedBucket.map((a) => String(a.item.Código ?? '').trim()).filter(Boolean)
    );
    const totalUnits = sortedBucket.reduce((sum, a) => sum + a.item['Stock Actual'], 0);
    const maxNivel = sortedBucket.reduce((max, a) => Math.max(max, a.nivel), primary.nivel);

    return {
      groupKey,
      primaryAlert: primary,
      alerts: sortedBucket,
      ubicacion: primary.item.Ubicación,
      posicion: primary.item.Posicion,
      nivel: maxNivel,
      totalUnits,
      distinctCodesCount: Math.max(1, distinctCodes.size),
      hasPrimaryFifo: sortedBucket.some((a) => a.isPrimaryFifo),
      esUrgente: sortedBucket.some((a) => a.esUrgente),
      confirmada: primary.confirmada,
      cancelada: primary.cancelada,
      fechaProgramada: primary.fechaProgramada,
      turno: primary.turno,
      tipoRepositor: primary.tipoRepositor,
      responsable: primary.responsable,
      scopeLabel: primary.scopeLabel,
      source: primary.source,
      planId: primary.planId,
      ruleId: primary.ruleId,
      notas: primary.notas,
    };
  });
}

export function exportMuleroLevel2Excel(alerts: Level2MuleroAlert[]): void {
  const grouped = groupLevel2AlertsByPosition(alerts);
  const summaryRows = grouped.map((g) => {
    const isMulti = g.alerts.length > 1;
    const isMultiCode = g.distinctCodesCount > 1;
    const primary = g.primaryAlert;
    const uniqueDescs = Array.from(
      new Set(g.alerts.map((a) => a.item.Descripción.trim()).filter(Boolean))
    );
    const descripcion = isMultiCode
      ? `Posición completa (${g.distinctCodesCount} códigos): ${uniqueDescs
          .slice(0, 2)
          .join(' / ')}${uniqueDescs.length > 2 ? ` (+${uniqueDescs.length - 2} más)` : ''}`
      : isMulti
      ? `${primary.item.Descripción} (${g.alerts.length} lotes)`
      : primary.item.Descripción;

    return {
      Fecha: g.fechaProgramada,
      Turno: getShiftLabel(g.turno),
      Origen:
        g.source === 'EXTERNO_PREVISTO'
          ? 'Externo (Previsto)'
          : g.esUrgente
          ? 'URGENTE'
          : g.tipoRepositor === 'INTERNO'
          ? 'Interno Programado'
          : 'Externo Confirmado',
      Responsable: g.responsable,
      Posición: `${g.ubicacion} · ${g.posicion}`,
      Nivel: getNivelDisplayInfo(g.nivel, g.posicion).shortLabel,
      Código: isMultiCode ? `VARIOS (${g.distinctCodesCount} cód.)` : String(primary.item.Código ?? ''),
      Descripción: descripcion,
      'Líneas en Posición': g.alerts.length,
      Cantidad: g.totalUnits,
      Estado: g.confirmada ? 'BAJADO' : g.cancelada ? 'CANCELADO' : 'PENDIENTE',
      Motivo: isMulti
        ? `${g.notas || primary.reasonText} · ${g.alerts.length} líneas agrupadas`
        : primary.reasonText,
    };
  });

  const detailRows = alerts.map((a) => ({
    Fecha: a.fechaProgramada,
    Turno: getShiftLabel(a.turno),
    Origen:
      a.source === 'EXTERNO_PREVISTO'
        ? 'Externo (Previsto)'
        : a.esUrgente
        ? 'URGENTE'
        : a.tipoRepositor === 'INTERNO'
        ? 'Interno Programado'
        : 'Externo Confirmado',
    Responsable: a.responsable,
    Posición: `${a.item.Ubicación} · ${a.item.Posicion}`,
    Nivel: getNivelDisplayInfo(a.item.nivel, a.item.Posicion).shortLabel,
    Código: String(a.item.Código ?? ''),
    Descripción: a.item.Descripción,
    Cantidad: a.item['Stock Actual'],
    Estado: a.confirmada ? 'BAJADO' : a.cancelada ? 'CANCELADO' : 'PENDIENTE',
    Motivo: a.reasonText,
  }));

  const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
  for (let r = 1; r <= summaryRows.length; r++) {
    const cellRef = XLSX.utils.encode_cell({ r, c: 6 });
    const cell = wsSummary[cellRef];
    if (cell) {
      cell.t = 's';
      cell.v = String(cell.v ?? '');
      cell.z = '@';
    }
  }
  const summaryKeys = Object.keys(summaryRows[0] || {});
  wsSummary['!cols'] = summaryKeys.map((k) => ({
    wch: k === 'Descripción' || k === 'Motivo' ? 42 : 18,
  }));

  const wsDetail = XLSX.utils.json_to_sheet(detailRows);
  for (let r = 1; r <= detailRows.length; r++) {
    const cellRef = XLSX.utils.encode_cell({ r, c: 6 });
    const cell = wsDetail[cellRef];
    if (cell) {
      cell.t = 's';
      cell.v = String(cell.v ?? '');
      cell.z = '@';
    }
  }
  const detailKeys = Object.keys(detailRows[0] || {});
  wsDetail['!cols'] = detailKeys.map((k) => ({
    wch: k === 'Descripción' || k === 'Motivo' ? 38 : 18,
  }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Bajadas_Altura');
  XLSX.utils.book_append_sheet(wb, wsDetail, 'Detalle_Lineas');
  XLSX.writeFile(wb, `bajadas_mulero_altura_${formatDateISO()}.xlsx`);
}

// ======================= PERSISTENCIA GOOGLE SHEETS & LOCAL =======================

export function serializeScheduleToSheetRows(
  plans: ScheduledReplenishment[],
  externalRules: ExternalReplenisherRule[]
): Array<Array<string | number>> {
  const rows: Array<Array<string | number>> = [[...SCHEDULE_SHEET_HEADERS]];

  for (const p of plans) {
    rows.push([
      'PROGRAMADA',
      p.id,
      p.fechaProgramada,
      '',
      p.turno,
      p.tipoRepositor,
      p.responsable,
      p.marca,
      p.submarca,
      p.rubro,
      p.subrubro,
      p.onlyRestockAlerts ? 'SI' : '',
      p.codigosEspecificos.join(','),
      p.estado,
      p.esUrgente ? 'SI' : '',
      p.bajadasConfirmadas.join(','),
      p.notas,
      p.creadaEn,
      (p.bajadasCanceladas ?? []).join(','),
      (p.posicionesEspecificas ?? []).join(','),
    ]);
  }

  for (const r of externalRules) {
    rows.push([
      'EXTERNO_FIJO',
      r.id,
      '',
      r.diasSemana.join(','),
      r.turno,
      'EXTERNO',
      r.nombreProveedor,
      r.marca,
      r.submarca,
      r.rubro,
      r.subrubro,
      '',
      '',
      r.activo ? 'ACTIVO' : 'PAUSADO',
      '',
      '',
      r.notas,
      '',
      '',
      '',
    ]);
  }

  return rows;
}

function parseShift(raw: unknown): ReplenishmentShift {
  const s = String(raw ?? '').trim().toUpperCase();
  if (s === 'TARDE') return 'TARDE';
  if (s === 'TODO_EL_DIA') return 'TODO_EL_DIA';
  return 'MANANA';
}

function parseActor(raw: unknown): ReplenishmentActorType {
  return String(raw ?? '').trim().toUpperCase() === 'EXTERNO' ? 'EXTERNO' : 'INTERNO';
}

function parseStatus(raw: unknown): ReplenishmentPlanStatus {
  const s = String(raw ?? '').trim().toUpperCase();
  if (s === 'COMPLETADA') return 'COMPLETADA';
  if (s === 'EN_CURSO') return 'EN_CURSO';
  return 'PROGRAMADA';
}

export function parseScheduleFromSheetMatrix(matrix: unknown[][]): {
  plans: ScheduledReplenishment[];
  externalRules: ExternalReplenisherRule[];
} {
  const plans: ScheduledReplenishment[] = [];
  const externalRules: ExternalReplenisherRule[] = [];
  if (!matrix || matrix.length < 2) return { plans, externalRules };

  for (let r = 1; r < matrix.length; r++) {
    const row = matrix[r];
    if (!row || row.length === 0) continue;
    const tipo = String(row[0] ?? '').trim().toUpperCase();
    const id = String(row[1] ?? '').trim();
    if (!id) continue;

    if (tipo === 'PROGRAMADA') {
      const codigosRaw = String(row[12] ?? '').trim();
      const bajadasRaw = String(row[15] ?? '').trim();
      const canceladasRaw = String(row[18] ?? '').trim();
      const posicionesRaw = String(row[19] ?? '').trim();
      plans.push({
        id,
        fechaProgramada: String(row[2] ?? '').trim() || getTodayISO(),
        turno: parseShift(row[4]),
        tipoRepositor: parseActor(row[5]),
        responsable: String(row[6] ?? '').trim(),
        marca: String(row[7] ?? '').trim(),
        submarca: String(row[8] ?? '').trim(),
        rubro: String(row[9] ?? '').trim(),
        subrubro: String(row[10] ?? '').trim(),
        onlyRestockAlerts: String(row[11] ?? '').trim().toUpperCase() === 'SI',
        codigosEspecificos: codigosRaw
          ? codigosRaw.split(',').map((c) => c.trim()).filter(Boolean)
          : [],
        posicionesEspecificas: posicionesRaw
          ? posicionesRaw.split(',').map((p) => p.trim()).filter(Boolean)
          : [],
        estado: parseStatus(row[13]),
        esUrgente: String(row[14] ?? '').trim().toUpperCase() === 'SI',
        bajadasConfirmadas: bajadasRaw
          ? bajadasRaw.split(',').map((c) => c.trim()).filter(Boolean)
          : [],
        bajadasCanceladas: canceladasRaw
          ? canceladasRaw.split(',').map((c) => c.trim()).filter(Boolean)
          : [],
        notas: String(row[16] ?? '').trim(),
        creadaEn: String(row[17] ?? '').trim(),
      });
    } else if (tipo === 'EXTERNO_FIJO') {
      const diasRaw = String(row[3] ?? '').trim();
      const diasSemana = diasRaw
        ? diasRaw
            .split(',')
            .map((d) => Number.parseInt(d.trim(), 10))
            .filter((n) => Number.isFinite(n) && n >= 0 && n <= 6)
        : [];
      externalRules.push({
        id,
        nombreProveedor: String(row[6] ?? '').trim() || 'Repositor externo',
        diasSemana,
        turno: parseShift(row[4]),
        marca: String(row[7] ?? '').trim(),
        submarca: String(row[8] ?? '').trim(),
        rubro: String(row[9] ?? '').trim(),
        subrubro: String(row[10] ?? '').trim(),
        activo: String(row[13] ?? '').trim().toUpperCase() !== 'PAUSADO',
        notas: String(row[16] ?? '').trim(),
      });
    }
  }

  return { plans, externalRules };
}

function getLocalStorageKey(spreadsheetId: string): string {
  return `picking_altura_replenishment_schedule_v1:${spreadsheetId}`;
}

export function loadLocalSchedule(spreadsheetId: string): {
  plans: ScheduledReplenishment[];
  externalRules: ExternalReplenisherRule[];
} {
  try {
    const raw = window.localStorage.getItem(getLocalStorageKey(spreadsheetId));
    if (!raw) return { plans: [], externalRules: [] };
    const parsed = JSON.parse(raw) as {
      plans?: ScheduledReplenishment[];
      externalRules?: ExternalReplenisherRule[];
    };
    return {
      plans: Array.isArray(parsed.plans) ? parsed.plans : [],
      externalRules: Array.isArray(parsed.externalRules) ? parsed.externalRules : [],
    };
  } catch {
    return { plans: [], externalRules: [] };
  }
}

export function saveLocalSchedule(
  spreadsheetId: string,
  plans: ScheduledReplenishment[],
  externalRules: ExternalReplenisherRule[]
): void {
  try {
    window.localStorage.setItem(
      getLocalStorageKey(spreadsheetId),
      JSON.stringify({ plans, externalRules })
    );
  } catch {
    // Ignore storage quota errors
  }
}
