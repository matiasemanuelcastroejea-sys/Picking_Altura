import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpRight,
  Ban,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  FileSpreadsheet,
  Layers,
  RotateCcw,
  Truck,
  UserCheck,
  Users,
} from 'lucide-react';
import type {
  ExternalReplenisherRule,
  LoweringLogAction,
  LoweringLogEntry,
  ScheduledReplenishment,
} from '../types';
import {
  getRelativeDateLabel,
  getShiftLabel,
  getTodayISO,
  getTomorrowISO,
  groupLevel2AlertsByPosition,
  LOWERING_LOG_SHEET_TITLE,
  type GroupedMuleroAlert,
  type Level2MuleroAlert,
} from '../lib/replenishmentSchedule';
import { getNivelDisplayInfo } from '../lib/warehouseRules';
import { NivelBadge } from './NivelBadge';

interface MuleroLevel2PanelProps {
  alerts: Level2MuleroAlert[];
  scheduledReplenishments: ScheduledReplenishment[];
  externalReplenisherRules: ExternalReplenisherRule[];
  onSaveSchedule: (
    nextPlans: ScheduledReplenishment[],
    nextExternalRules: ExternalReplenisherRule[]
  ) => Promise<void>;
  onLogLoweringAction?: (
    entry: Omit<LoweringLogEntry, 'fecha' | 'hora' | 'usuario' | 'cuentaGoogle'>
  ) => Promise<void>;
  currentUser?: { name: string; email: string } | null;
  onJumpToPosition: (target: {
    ubicacion: string;
    posicion: string;
    codigo: string;
    recordId: string;
  }) => void;
  searchQuery?: string;
  ubicacionFilter?: string;
  onNotify?: (msg: string) => void;
}

type MuleroFilter =
  | 'pendientes'
  | 'hoy'
  | 'manana'
  | 'internos'
  | 'externos'
  | 'bajadas'
  | 'canceladas'
  | 'todas';

export const MuleroLevel2Panel: React.FC<MuleroLevel2PanelProps> = ({
  alerts,
  scheduledReplenishments,
  externalReplenisherRules,
  onSaveSchedule,
  onLogLoweringAction,
  currentUser,
  onJumpToPosition,
  searchQuery = '',
  ubicacionFilter = 'TODAS',
  onNotify,
}) => {
  const [filter, setFilter] = useState<MuleroFilter>('pendientes');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});

  const todayISO = getTodayISO();
  const tomorrowISO = getTomorrowISO();

  // Agrupar por posición física (1 tarjeta por Ubicación · Posición dentro de cada plan/turno/estado)
  const groupedAlerts = useMemo(() => groupLevel2AlertsByPosition(alerts), [alerts]);

  const counts = useMemo(() => {
    let pendientes = 0;
    let hoy = 0;
    let manana = 0;
    let internos = 0;
    let externos = 0;
    let bajadas = 0;
    let canceladas = 0;

    for (const g of groupedAlerts) {
      if (g.confirmada) {
        bajadas++;
      } else if (g.cancelada) {
        canceladas++;
      } else {
        pendientes++;
        if (g.fechaProgramada === todayISO) hoy++;
        if (g.fechaProgramada === tomorrowISO) manana++;
        if (g.tipoRepositor === 'INTERNO') internos++;
        else externos++;
      }
    }
    return { pendientes, hoy, manana, internos, externos, bajadas, canceladas };
  }, [groupedAlerts, todayISO, tomorrowISO]);

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const ub = ubicacionFilter !== 'TODAS' ? ubicacionFilter.trim().toUpperCase() : null;

    return groupedAlerts.filter((g) => {
      const isPending = !g.confirmada && !g.cancelada;
      if (filter === 'pendientes' && !isPending) return false;
      if (filter === 'bajadas' && !g.confirmada) return false;
      if (filter === 'canceladas' && !g.cancelada) return false;
      if (filter === 'todas' && g.cancelada) return false;
      if (filter === 'hoy' && (!isPending || g.fechaProgramada !== todayISO)) return false;
      if (filter === 'manana' && (!isPending || g.fechaProgramada !== tomorrowISO)) return false;
      if (filter === 'internos' && (!isPending || g.tipoRepositor !== 'INTERNO')) return false;
      if (filter === 'externos' && (!isPending || g.tipoRepositor !== 'EXTERNO')) return false;

      if (ub && g.ubicacion.toUpperCase() !== ub) return false;
      if (q) {
        const hay = [
          g.ubicacion,
          g.posicion,
          g.responsable,
          g.scopeLabel,
          ...g.alerts.flatMap((a) => [a.item.Código, a.item.Descripción, a.reasonText]),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [groupedAlerts, filter, todayISO, tomorrowISO, ubicacionFilter, searchQuery]);

  const handleSetGroupAction = async (
    group: GroupedMuleroAlert,
    action: LoweringLogAction
  ) => {
    setBusyKey(group.groupKey);
    const itemIds = group.alerts.map((a) => a.item.id);
    try {
      if (group.source === 'EXTERNO_PREVISTO') {
        const rule = externalReplenisherRules.find((r) => r.id === group.ruleId);
        if (!rule) return;

        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const nowTs = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
          now.getHours()
        )}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

        const newPlan: ScheduledReplenishment = {
          id: `ext-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          fechaProgramada: group.fechaProgramada,
          turno: rule.turno,
          tipoRepositor: 'EXTERNO',
          responsable: rule.nombreProveedor,
          marca: rule.marca,
          submarca: rule.submarca,
          rubro: rule.rubro,
          subrubro: rule.subrubro,
          onlyRestockAlerts: false,
          codigosEspecificos: [],
          notas: rule.notas || 'Visita externa gestionada desde Bajada en Altura',
          estado: 'PROGRAMADA',
          bajadasConfirmadas: action === 'BAJADO' ? Array.from(new Set(itemIds)) : [],
          bajadasCanceladas: action === 'CANCELADO' ? Array.from(new Set(itemIds)) : [],
          creadaEn: nowTs,
        };
        await onSaveSchedule([newPlan, ...scheduledReplenishments], externalReplenisherRules);
      } else {
        const nextPlans = scheduledReplenishments.map((plan) => {
          if (plan.id !== group.planId) return plan;
          const confirmedSet = new Set(plan.bajadasConfirmadas);
          const cancelledSet = new Set(plan.bajadasCanceladas ?? []);

          for (const id of itemIds) {
            if (action === 'BAJADO') {
              confirmedSet.add(id);
              cancelledSet.delete(id);
            } else if (action === 'CANCELADO') {
              cancelledSet.add(id);
              confirmedSet.delete(id);
            } else {
              confirmedSet.delete(id);
              cancelledSet.delete(id);
            }
          }

          return {
            ...plan,
            bajadasConfirmadas: Array.from(confirmedSet),
            bajadasCanceladas: Array.from(cancelledSet),
          };
        });
        await onSaveSchedule(nextPlans, externalReplenisherRules);
      }

      // Escribir UNA sola fila resumida en Registro_Bajadas por posición física
      let logWarning = '';
      if (onLogLoweringAction) {
        const isMulti = group.alerts.length > 1;
        const isMultiCode = group.distinctCodesCount > 1;
        const primary = group.primaryAlert;
        const uniqueDescs = Array.from(
          new Set(group.alerts.map((a) => a.item.Descripción.trim()).filter(Boolean))
        );
        const summaryDesc = isMultiCode
          ? `Posición completa (${group.distinctCodesCount} códigos): ${uniqueDescs
              .slice(0, 2)
              .join(' / ')}${uniqueDescs.length > 2 ? ` (+${uniqueDescs.length - 2} más)` : ''}`
          : isMulti
          ? `${primary.item.Descripción} (${group.alerts.length} lotes)`
          : primary.item.Descripción;
        const summaryCode = isMultiCode
          ? `VARIOS (${group.distinctCodesCount} cód.)`
          : primary.item.Código;
        const summaryReason =
          action === 'CANCELADO'
            ? isMulti
              ? `Cancelado por operador (${group.alerts.length} líneas en posición)`
              : 'Cancelado por operador (no requiere bajada)'
            : isMulti
            ? `${group.notas || primary.reasonText} · ${group.alerts.length} líneas agrupadas`
            : group.notas || primary.reasonText;

        try {
          await onLogLoweringAction({
            accion: action,
            ubicacion: group.ubicacion,
            posicion: group.posicion,
            nivel: getNivelDisplayInfo(group.nivel, group.posicion).shortLabel,
            codigo: summaryCode,
            descripcion: summaryDesc,
            cantidad: group.totalUnits,
            fechaProgramada: group.fechaProgramada,
            turno: getShiftLabel(group.turno),
            tipoRepositor: group.tipoRepositor === 'INTERNO' ? 'Interno' : 'Externo',
            responsable: group.responsable,
            motivo: summaryReason,
          });
        } catch {
          logWarning = ` (no se pudo escribir en ${LOWERING_LOG_SHEET_TITLE})`;
        }
      }

      const posLabel = `${group.ubicacion} · ${group.posicion}`;
      const multiSuffix =
        group.alerts.length > 1 ? ` (${group.distinctCodesCount} códigos agrupados)` : '';
      if (action === 'BAJADO') {
        onNotify?.(
          `Bajada registrada para ${posLabel}${multiSuffix} en la hoja ${LOWERING_LOG_SHEET_TITLE}${logWarning}.`
        );
      } else if (action === 'CANCELADO') {
        onNotify?.(`Bajada cancelada para ${posLabel}${multiSuffix}${logWarning}.`);
      } else {
        onNotify?.(`Posición ${posLabel}${multiSuffix} reabierta como pendiente${logWarning}.`);
      }
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="p-4 space-y-4 bg-slate-50/40">
      {/* Account & Google Sheet daily log banner */}
      <div className="bg-white rounded-xl border border-slate-200 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 text-slate-700 min-w-0">
          <UserCheck className="w-4 h-4 text-emerald-600 shrink-0" />
          <span className="truncate">
            Operador activo:{' '}
            <strong className="text-slate-950">
              {currentUser?.name || 'Cuenta conectada'}
            </strong>
            {currentUser?.email && (
              <span className="text-slate-500 font-mono ml-1.5">({currentUser.email})</span>
            )}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-slate-500 shrink-0">
          <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          <span>
            Agrupado por posición física · 1 registro resumido en{' '}
            <strong className="text-slate-800">{LOWERING_LOG_SHEET_TITLE}</strong>
          </span>
        </div>
      </div>

      {/* Info Strip + KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <button
          type="button"
          onClick={() => setFilter('pendientes')}
          className={`text-left bg-white rounded-2xl border p-3.5 transition-colors ${
            counts.pendientes > 0
              ? 'border-orange-300 hover:bg-orange-50/40'
              : 'border-slate-200 hover:bg-slate-50'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
              Posiciones a bajar
            </span>
            <ArrowDownToLine
              className={`w-4 h-4 ${
                counts.pendientes > 0 ? 'text-orange-600' : 'text-emerald-600'
              }`}
            />
          </div>
          <p
            className={`mt-1.5 text-2xl sm:text-3xl font-extrabold font-mono tabular-nums ${
              counts.pendientes > 0 ? 'text-orange-700' : 'text-emerald-700'
            }`}
          >
            {counts.pendientes}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Posiciones físicas únicas (sin repetir por código)
          </p>
        </button>

        <button
          type="button"
          onClick={() => setFilter('hoy')}
          className="text-left bg-white rounded-2xl border border-slate-200 hover:bg-slate-50 p-3.5 transition-colors"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
              Para Hoy
            </span>
            <Clock className="w-4 h-4 text-red-600" />
          </div>
          <p className="mt-1.5 text-2xl sm:text-3xl font-extrabold font-mono tabular-nums text-slate-900">
            {counts.hoy}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">Posiciones del día ({todayISO})</p>
        </button>

        <button
          type="button"
          onClick={() => setFilter('manana')}
          className="text-left bg-white rounded-2xl border border-slate-200 hover:bg-slate-50 p-3.5 transition-colors"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
              Para Mañana
            </span>
            <CalendarClock className="w-4 h-4 text-sky-600" />
          </div>
          <p className="mt-1.5 text-2xl sm:text-3xl font-extrabold font-mono tabular-nums text-slate-900">
            {counts.manana}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            Anticipo para el mulero ({tomorrowISO})
          </p>
        </button>

        <button
          type="button"
          onClick={() => setFilter('externos')}
          className="text-left bg-white rounded-2xl border border-slate-200 hover:bg-slate-50 p-3.5 transition-colors"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
              Externos previstos
            </span>
            <Truck className="w-4 h-4 text-violet-600" />
          </div>
          <p className="mt-1.5 text-2xl sm:text-3xl font-extrabold font-mono tabular-nums text-slate-900">
            {counts.externos}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            {counts.bajadas} bajadas completadas
          </p>
        </button>
      </div>

      {/* Filter buttons */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              { id: 'pendientes', label: `Pendientes (${counts.pendientes})` },
              { id: 'hoy', label: `Hoy (${counts.hoy})` },
              { id: 'manana', label: `Mañana (${counts.manana})` },
              { id: 'internos', label: `Internos (${counts.internos})` },
              { id: 'externos', label: `Externos (${counts.externos})` },
              { id: 'bajadas', label: `Ya bajadas (${counts.bajadas})` },
              { id: 'canceladas', label: 'Canceladas' },
              { id: 'todas', label: `Todas (${counts.pendientes + counts.bajadas})` },
            ] as Array<{ id: MuleroFilter; label: string }>
          ).map((btn) => (
            <button
              key={btn.id}
              type="button"
              onClick={() => setFilter(btn.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors tabular-nums ${
                filter === btn.id
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              {btn.label}
            </button>
          ))}
        </div>
        <span className="text-xs text-slate-500">
          Ordenado por fecha, turno y recorrido de pasillo
        </span>
      </div>

      {/* Grouped Position Alert List */}
      {filteredGroups.length === 0 ? (
        <div className="bg-white rounded-2xl border border-emerald-200 p-8 text-center space-y-2">
          <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto" />
          <h3 className="text-sm font-extrabold text-slate-900">
            {groupedAlerts.length === 0
              ? 'No hay reposiciones programadas que requieran bajada en altura'
              : 'No hay posiciones de bajada para el filtro seleccionado'}
          </h3>
          <p className="text-xs text-slate-600 max-w-lg mx-auto">
            Cuando programes una reposición para hoy o mañana desde la pestaña{' '}
            <strong>Reposición</strong> (o cargues los días fijos de repositores externos),
            cada posición en <strong>Primer nivel o superior</strong> aparecerá agrupada aquí una sola vez.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredGroups.map((group) => {
            const isBusy = busyKey === group.groupKey;
            const relDate = getRelativeDateLabel(group.fechaProgramada);
            const isPreviewExternal = group.source === 'EXTERNO_PREVISTO';
            const isPending = !group.confirmada && !group.cancelada;
            const isMulti = group.alerts.length > 1;
            const isExpanded = Boolean(expandedGroups[group.groupKey]);
            const primary = group.primaryAlert;

            return (
              <div
                key={group.groupKey}
                className={`bg-white rounded-2xl border p-4 space-y-3 transition-colors ${
                  group.confirmada
                    ? 'border-emerald-200 bg-emerald-50/30 opacity-85'
                    : group.cancelada
                    ? 'border-slate-200 bg-slate-100/70 opacity-75'
                    : group.esUrgente
                    ? 'border-red-300 bg-red-50/30'
                    : isPreviewExternal
                    ? 'border-violet-300 bg-violet-50/20'
                    : 'border-amber-300 bg-amber-50/20'
                }`}
              >
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {group.confirmada ? (
                        <span className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-extrabold uppercase tracking-wide">
                          Bajado
                        </span>
                      ) : group.cancelada ? (
                        <span className="px-2 py-0.5 rounded bg-slate-600 text-white text-[10px] font-extrabold uppercase tracking-wide inline-flex items-center gap-1">
                          <Ban className="w-3 h-3" />
                          Cancelado
                        </span>
                      ) : group.esUrgente ? (
                        <span className="px-2 py-0.5 rounded bg-red-600 text-white text-[10px] font-extrabold uppercase tracking-wide inline-flex items-center gap-1">
                          <AlertTriangle className="w-3 h-3" />
                          Urgente ahora
                        </span>
                      ) : isPreviewExternal ? (
                        <span className="px-2 py-0.5 rounded bg-violet-600 text-white text-[10px] font-extrabold uppercase tracking-wide inline-flex items-center gap-1">
                          <Truck className="w-3 h-3" />
                          Externo · Visita prevista
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded bg-orange-600 text-white text-[10px] font-extrabold uppercase tracking-wide inline-flex items-center gap-1">
                          <Users className="w-3 h-3" />
                          {group.tipoRepositor === 'INTERNO'
                            ? 'Interno · Programada'
                            : 'Externo · Confirmada'}
                        </span>
                      )}

                      <span className="px-2 py-0.5 rounded bg-slate-900 text-white font-mono text-[11px] font-bold">
                        {relDate} · {getShiftLabel(group.turno)}
                      </span>

                      <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-800 text-[11px] font-bold">
                        {group.responsable} · {group.scopeLabel}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <span className="font-mono text-sm sm:text-base font-extrabold text-slate-950">
                        {group.ubicacion} ·{' '}
                        <span className="text-orange-700">{group.posicion}</span>
                      </span>
                      <NivelBadge nivel={group.nivel} posicion={group.posicion} />
                      {group.hasPrimaryFifo && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 text-white text-[10px] font-extrabold uppercase">
                          #1 FIFO
                        </span>
                      )}
                      {isMulti && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-orange-100 text-orange-900 text-[11px] font-bold tabular-nums">
                          <Layers className="w-3 h-3" />
                          {group.distinctCodesCount > 1
                            ? `${group.distinctCodesCount} códigos en esta posición`
                            : `${group.alerts.length} lotes en esta posición`}
                        </span>
                      )}
                    </div>

                    {isMulti ? (
                      <>
                        <p
                          className={`text-sm font-extrabold leading-snug ${
                            group.cancelada ? 'text-slate-500 line-through' : 'text-slate-900'
                          }`}
                        >
                          {primary.item.Descripción}{' '}
                          <span className="font-semibold text-slate-500">
                            {group.distinctCodesCount > 1
                              ? `y ${group.distinctCodesCount - 1} ${
                                  group.distinctCodesCount - 1 === 1
                                    ? 'código más'
                                    : 'códigos más'
                                }`
                              : `(${group.alerts.length} lotes)`}
                          </span>
                        </p>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600">
                          <span>
                            Stock total a bajar:{' '}
                            <strong className="font-mono text-slate-950 tabular-nums">
                              {group.totalUnits.toLocaleString('es-AR')} u.
                            </strong>{' '}
                            ({group.alerts.length} líneas)
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedGroups((prev) => ({
                                ...prev,
                                [group.groupKey]: !prev[group.groupKey],
                              }))
                            }
                            className="inline-flex items-center gap-1 font-semibold text-orange-700 hover:text-orange-900"
                          >
                            {isExpanded ? (
                              <>
                                <ChevronUp className="w-3.5 h-3.5" />
                                Ocultar detalle
                              </>
                            ) : (
                              <>
                                <ChevronDown className="w-3.5 h-3.5" />
                                Ver {group.alerts.length} líneas
                              </>
                            )}
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p
                          className={`text-sm font-extrabold leading-snug ${
                            group.cancelada ? 'text-slate-500 line-through' : 'text-slate-900'
                          }`}
                        >
                          {primary.item.Descripción}
                        </p>
                        <p className="text-xs text-slate-600">
                          <span className="font-mono font-bold text-slate-800">
                            {primary.item.Código}
                          </span>{' '}
                          · Stock en posición:{' '}
                          <strong className="font-mono text-slate-950">
                            {primary.item['Stock Actual'].toLocaleString('es-AR')} u.
                          </strong>{' '}
                          · Ingreso:{' '}
                          <span className="font-mono">{primary.item['Fecha de Ingreso'] || '—'}</span>
                        </p>
                        <p className="text-xs text-slate-600">{primary.reasonText}</p>
                      </>
                    )}

                    {group.notas && (
                      <p className="text-xs text-slate-500 italic">Nota: {group.notas}</p>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0 self-start lg:self-center">
                    {isPending ? (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleSetGroupAction(group, 'BAJADO')}
                          className={`min-h-[40px] px-3.5 rounded-xl text-white text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                            isPreviewExternal
                              ? 'bg-violet-700 hover:bg-violet-800'
                              : 'bg-emerald-600 hover:bg-emerald-700'
                          }`}
                        >
                          <CheckCircle2 className="w-4 h-4" />
                          <span>
                            {isPreviewExternal
                              ? 'Confirmar bajado'
                              : isMulti
                              ? 'Marcar posición bajada'
                              : 'Marcar bajado'}
                          </span>
                        </button>

                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleSetGroupAction(group, 'CANCELADO')}
                          className="min-h-[40px] px-3 rounded-xl bg-white hover:bg-red-50 text-red-700 border border-red-200 hover:border-red-300 text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
                          title="Cancelar esta bajada si no hace falta bajarla"
                        >
                          <Ban className="w-4 h-4" />
                          <span>Cancelar</span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleSetGroupAction(group, 'REABIERTO')}
                        className="min-h-[40px] px-3.5 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors disabled:opacity-50"
                      >
                        <RotateCcw className="w-4 h-4" />
                        <span>Reabrir</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        onJumpToPosition({
                          ubicacion: group.ubicacion,
                          posicion: group.posicion,
                          codigo: primary.item.Código,
                          recordId: primary.item.id,
                        })
                      }
                      className="min-h-[40px] px-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1"
                    >
                      <span>Posición</span>
                      <ArrowUpRight className="w-3.5 h-3.5 text-orange-400" />
                    </button>
                  </div>
                </div>

                {/* Expandable detail of SKUs inside the grouped physical position */}
                {isMulti && isExpanded && (
                  <div className="pt-2.5 border-t border-black/[0.06] space-y-1.5">
                    {group.alerts.map((sub) => (
                      <div
                        key={sub.alertKey}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-50 border border-slate-200/80 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-bold text-slate-800">
                              {sub.item.Código}
                            </span>
                            {sub.isPrimaryFifo && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-900 text-white text-[9px] font-extrabold uppercase">
                                #1 FIFO
                              </span>
                            )}
                            <span className="font-semibold text-slate-900 truncate">
                              {sub.item.Descripción}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            Ingreso: <span className="font-mono">{sub.item['Fecha de Ingreso'] || '—'}</span> · {sub.reasonText}
                          </div>
                        </div>
                        <span className="font-mono font-extrabold text-slate-950 tabular-nums shrink-0">
                          {sub.item['Stock Actual'].toLocaleString('es-AR')} u.
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
