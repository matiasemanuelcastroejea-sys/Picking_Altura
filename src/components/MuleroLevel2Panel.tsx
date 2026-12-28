import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpRight,
  Ban,
  CalendarClock,
  CheckCircle2,
  Clock,
  FileSpreadsheet,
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
  LOWERING_LOG_SHEET_TITLE,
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

  const todayISO = getTodayISO();
  const tomorrowISO = getTomorrowISO();

  const counts = useMemo(() => {
    let pendientes = 0;
    let hoy = 0;
    let manana = 0;
    let internos = 0;
    let externos = 0;
    let bajadas = 0;
    let canceladas = 0;

    for (const a of alerts) {
      if (a.confirmada) {
        bajadas++;
      } else if (a.cancelada) {
        canceladas++;
      } else {
        pendientes++;
        if (a.fechaProgramada === todayISO) hoy++;
        if (a.fechaProgramada === tomorrowISO) manana++;
        if (a.tipoRepositor === 'INTERNO') internos++;
        else externos++;
      }
    }
    return { pendientes, hoy, manana, internos, externos, bajadas, canceladas };
  }, [alerts, todayISO, tomorrowISO]);

  const filteredAlerts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const ub = ubicacionFilter !== 'TODAS' ? ubicacionFilter.trim().toUpperCase() : null;

    return alerts.filter((a) => {
      const isPending = !a.confirmada && !a.cancelada;
      if (filter === 'pendientes' && !isPending) return false;
      if (filter === 'bajadas' && !a.confirmada) return false;
      if (filter === 'canceladas' && !a.cancelada) return false;
      if (filter === 'hoy' && (!isPending || a.fechaProgramada !== todayISO)) return false;
      if (filter === 'manana' && (!isPending || a.fechaProgramada !== tomorrowISO)) return false;
      if (filter === 'internos' && (!isPending || a.tipoRepositor !== 'INTERNO')) return false;
      if (filter === 'externos' && (!isPending || a.tipoRepositor !== 'EXTERNO')) return false;

      if (ub && a.item.Ubicación.trim().toUpperCase() !== ub) return false;
      if (q) {
        const hay = [
          a.item.Ubicación,
          a.item.Posicion,
          a.item.Código,
          a.item.Descripción,
          a.responsable,
          a.scopeLabel,
          a.reasonText,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [alerts, filter, todayISO, tomorrowISO, ubicacionFilter, searchQuery]);

  const handleSetAlertAction = async (
    alert: Level2MuleroAlert,
    action: LoweringLogAction
  ) => {
    setBusyKey(alert.alertKey);
    try {
      if (alert.source === 'EXTERNO_PREVISTO') {
        const rule = externalReplenisherRules.find((r) => r.id === alert.ruleId);
        if (!rule) return;

        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const nowTs = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
          now.getHours()
        )}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

        const newPlan: ScheduledReplenishment = {
          id: `ext-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          fechaProgramada: alert.fechaProgramada,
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
          bajadasConfirmadas: action === 'BAJADO' ? [alert.item.id] : [],
          bajadasCanceladas: action === 'CANCELADO' ? [alert.item.id] : [],
          creadaEn: nowTs,
        };
        await onSaveSchedule([newPlan, ...scheduledReplenishments], externalReplenisherRules);
      } else {
        const nextPlans = scheduledReplenishments.map((plan) => {
          if (plan.id !== alert.planId) return plan;
          const confirmedSet = new Set(plan.bajadasConfirmadas);
          const cancelledSet = new Set(plan.bajadasCanceladas ?? []);

          if (action === 'BAJADO') {
            confirmedSet.add(alert.item.id);
            cancelledSet.delete(alert.item.id);
          } else if (action === 'CANCELADO') {
            cancelledSet.add(alert.item.id);
            confirmedSet.delete(alert.item.id);
          } else {
            confirmedSet.delete(alert.item.id);
            cancelledSet.delete(alert.item.id);
          }

          return {
            ...plan,
            bajadasConfirmadas: Array.from(confirmedSet),
            bajadasCanceladas: Array.from(cancelledSet),
          };
        });
        await onSaveSchedule(nextPlans, externalReplenisherRules);
      }

      let logWarning = '';
      if (onLogLoweringAction) {
        try {
          await onLogLoweringAction({
            accion: action,
            ubicacion: alert.item.Ubicación,
            posicion: alert.item.Posicion,
            nivel: getNivelDisplayInfo(alert.item.nivel, alert.item.Posicion).shortLabel,
            codigo: alert.item.Código,
            descripcion: alert.item.Descripción,
            cantidad: alert.item['Stock Actual'],
            fechaProgramada: alert.fechaProgramada,
            turno: getShiftLabel(alert.turno),
            tipoRepositor: alert.tipoRepositor === 'INTERNO' ? 'Interno' : 'Externo',
            responsable: alert.responsable,
            motivo:
              action === 'CANCELADO'
                ? 'Cancelado por operador (no requiere bajada)'
                : alert.notas || alert.reasonText,
          });
        } catch {
          logWarning = ` (no se pudo escribir en ${LOWERING_LOG_SHEET_TITLE})`;
        }
      }

      const posLabel = `${alert.item.Ubicación} · ${alert.item.Posicion}`;
      if (action === 'BAJADO') {
        onNotify?.(
          `Bajada registrada para ${posLabel} en la hoja ${LOWERING_LOG_SHEET_TITLE}${logWarning}.`
        );
      } else if (action === 'CANCELADO') {
        onNotify?.(`Bajada cancelada para ${posLabel}${logWarning}.`);
      } else {
        onNotify?.(`Posición ${posLabel} reabierta como pendiente${logWarning}.`);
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
            Cada bajada queda registrada en{' '}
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
              Pendientes bajar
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
            Posiciones desde Primer nivel que requieren bajada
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
          <p className="mt-1 text-[11px] text-slate-500">Bajadas del día ({todayISO})</p>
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
            {counts.bajadas} bajadas · {counts.canceladas} canceladas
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
              { id: 'canceladas', label: `Canceladas (${counts.canceladas})` },
              { id: 'todas', label: `Todas (${alerts.length})` },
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

      {/* Alert list */}
      {filteredAlerts.length === 0 ? (
        <div className="bg-white rounded-2xl border border-emerald-200 p-8 text-center space-y-2">
          <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto" />
          <h3 className="text-sm font-extrabold text-slate-900">
            {alerts.length === 0
              ? 'No hay reposiciones programadas que requieran bajada en altura'
              : 'No hay alertas de bajada para el filtro seleccionado'}
          </h3>
          <p className="text-xs text-slate-600 max-w-lg mx-auto">
            Cuando programes una reposición para hoy o mañana desde la pestaña{' '}
            <strong>Reposición</strong> (o cargues los días fijos de repositores externos),
            cualquier artículo cuya prioridad FIFO esté en{' '}
            <strong>Primer nivel o superior</strong> aparecerá automáticamente aquí.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredAlerts.map((alert) => {
            const isBusy = busyKey === alert.alertKey;
            const relDate = getRelativeDateLabel(alert.fechaProgramada);
            const isPreviewExternal = alert.source === 'EXTERNO_PREVISTO';
            const isPending = !alert.confirmada && !alert.cancelada;

            return (
              <div
                key={alert.alertKey}
                className={`bg-white rounded-2xl border p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 transition-colors ${
                  alert.confirmada
                    ? 'border-emerald-200 bg-emerald-50/30 opacity-85'
                    : alert.cancelada
                    ? 'border-slate-200 bg-slate-100/70 opacity-75'
                    : alert.esUrgente
                    ? 'border-red-300 bg-red-50/30'
                    : isPreviewExternal
                    ? 'border-violet-300 bg-violet-50/20'
                    : 'border-amber-300 bg-amber-50/20'
                }`}
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {alert.confirmada ? (
                      <span className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-extrabold uppercase tracking-wide">
                        Bajado
                      </span>
                    ) : alert.cancelada ? (
                      <span className="px-2 py-0.5 rounded bg-slate-600 text-white text-[10px] font-extrabold uppercase tracking-wide inline-flex items-center gap-1">
                        <Ban className="w-3 h-3" />
                        Cancelado
                      </span>
                    ) : alert.esUrgente ? (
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
                        {alert.tipoRepositor === 'INTERNO'
                          ? 'Interno · Programada'
                          : 'Externo · Confirmada'}
                      </span>
                    )}

                    <span className="px-2 py-0.5 rounded bg-slate-900 text-white font-mono text-[11px] font-bold">
                      {relDate} · {getShiftLabel(alert.turno)}
                    </span>

                    <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-800 text-[11px] font-bold">
                      {alert.responsable} · {alert.scopeLabel}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <span className="font-mono text-sm sm:text-base font-extrabold text-slate-950">
                      {alert.item.Ubicación} ·{' '}
                      <span className="text-orange-700">{alert.item.Posicion}</span>
                    </span>
                    <NivelBadge nivel={alert.item.nivel} posicion={alert.item.Posicion} />
                    {alert.isPrimaryFifo && (
                      <span className="px-1.5 py-0.5 rounded bg-slate-900 text-white text-[10px] font-extrabold uppercase">
                        #1 FIFO
                      </span>
                    )}
                  </div>

                  <p
                    className={`text-sm font-extrabold leading-snug ${
                      alert.cancelada ? 'text-slate-500 line-through' : 'text-slate-900'
                    }`}
                  >
                    {alert.item.Descripción}
                  </p>

                  <p className="text-xs text-slate-600">
                    <span className="font-mono font-bold text-slate-800">
                      {alert.item.Código}
                    </span>{' '}
                    · Stock en posición:{' '}
                    <strong className="font-mono text-slate-950">
                      {alert.item['Stock Actual'].toLocaleString('es-AR')} u.
                    </strong>{' '}
                    · Ingreso:{' '}
                    <span className="font-mono">{alert.item['Fecha de Ingreso'] || '—'}</span>
                  </p>

                  <p className="text-xs text-slate-600">{alert.reasonText}</p>
                  {alert.notas && (
                    <p className="text-xs text-slate-500 italic">Nota: {alert.notas}</p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0 self-start lg:self-center">
                  {isPending ? (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleSetAlertAction(alert, 'BAJADO')}
                        className={`min-h-[40px] px-3.5 rounded-xl text-white text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                          isPreviewExternal
                            ? 'bg-violet-700 hover:bg-violet-800'
                            : 'bg-emerald-600 hover:bg-emerald-700'
                        }`}
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        <span>{isPreviewExternal ? 'Confirmar bajado' : 'Marcar bajado'}</span>
                      </button>

                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleSetAlertAction(alert, 'CANCELADO')}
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
                      onClick={() => void handleSetAlertAction(alert, 'REABIERTO')}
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
                        ubicacion: alert.item.Ubicación,
                        posicion: alert.item.Posicion,
                        codigo: alert.item.Código,
                        recordId: alert.item.id,
                      })
                    }
                    className="min-h-[40px] px-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1"
                  >
                    <span>Posición</span>
                    <ArrowUpRight className="w-3.5 h-3.5 text-orange-400" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
