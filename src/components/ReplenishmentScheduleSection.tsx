import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  CalendarClock,
  CheckCircle2,
  FileSpreadsheet,
  Filter,
  Pause,
  Play,
  Plus,
  Trash2,
  Truck,
  Users,
} from 'lucide-react';
import type {
  ExternalReplenisherRule,
  InventoryItem,
  ReplenishmentShift,
  ScheduledReplenishment,
} from '../types';
import { formatTimestamp } from '../lib/fifo';
import { logUserActivity } from '../lib/activityLog';
import { exportReplenishmentExcel } from '../lib/replenishmentExport';
import {
  buildProjectedExternalVisits,
  evaluateScopeProductsAndLevel2,
  formatScopeLabel,
  formatWeekdaysShort,
  getRelativeDateLabel,
  getShiftLabel,
  getTodayISO,
  getTomorrowISO,
  resolveEffectivePlanPositions,
  WEEKDAY_OPTIONS,
} from '../lib/replenishmentSchedule';

interface ReplenishmentScheduleSectionProps {
  mode: 'programadas' | 'externos';
  items: InventoryItem[];
  marcaOptions: Array<[string, number]>;
  scheduledReplenishments: ScheduledReplenishment[];
  externalReplenisherRules: ExternalReplenisherRule[];
  onSaveSchedule: (
    nextPlans: ScheduledReplenishment[],
    nextExternalRules: ExternalReplenisherRule[]
  ) => Promise<void>;
  onApplyScopeToFilter: (scope: {
    marca: string;
    submarca: string;
    rubro: string;
    subrubro: string;
    onlyRestockAlerts?: boolean;
  }) => void;
  onOpenControlLevel2?: () => void;
  onNotify: (msg: string) => void;
}

export const ReplenishmentScheduleSection: React.FC<ReplenishmentScheduleSectionProps> = ({
  mode,
  items,
  marcaOptions,
  scheduledReplenishments,
  externalReplenisherRules,
  onSaveSchedule,
  onApplyScopeToFilter,
  onOpenControlLevel2,
  onNotify,
}) => {
  const [showCompleted, setShowCompleted] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // External rule form state
  const [extNombre, setExtNombre] = useState('');
  const [extMarca, setExtMarca] = useState('');
  const [extSubmarca, setExtSubmarca] = useState('');
  const [extRubro, setExtRubro] = useState('');
  const [extTurno, setExtTurno] = useState<ReplenishmentShift>('MANANA');
  const [extDias, setExtDias] = useState<number[]>([2, 5]); // Mar, Vie default
  const [extNotas, setExtNotas] = useState('');

  // Cascading submarca/rubro options for external rule creation
  const extSubmarcaOptions = useMemo(() => {
    const set = new Set<string>();
    for (const i of items) {
      if (i['Stock Actual'] <= 0) continue;
      if (extMarca && i.MARCA.trim() !== extMarca) continue;
      if (i.SUBMARCA.trim()) set.add(i.SUBMARCA.trim());
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [items, extMarca]);

  const extRubroOptions = useMemo(() => {
    const set = new Set<string>();
    for (const i of items) {
      if (i['Stock Actual'] <= 0) continue;
      if (extMarca && i.MARCA.trim() !== extMarca) continue;
      if (extSubmarca && i.SUBMARCA.trim() !== extSubmarca) continue;
      if (i.RUBRO.trim()) set.add(i.RUBRO.trim());
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [items, extMarca, extSubmarca]);

  const projectedExternalVisits = useMemo(
    () => buildProjectedExternalVisits(items, externalReplenisherRules, scheduledReplenishments),
    [items, externalReplenisherRules, scheduledReplenishments]
  );

  const enrichedPlans = useMemo(() => {
    return scheduledReplenishments
      .map((plan) => {
        const effectivePositions = resolveEffectivePlanPositions(plan);
        const products = evaluateScopeProductsAndLevel2(items, {
          marca: plan.marca,
          submarca: plan.submarca,
          rubro: plan.rubro,
          subrubro: plan.subrubro,
          onlyRestockAlerts: plan.onlyRestockAlerts,
          codigosEspecificos: plan.codigosEspecificos,
          posicionesEspecificas: effectivePositions,
        });
        const confirmedSet = new Set(plan.bajadasConfirmadas);
        const cancelledSet = new Set(plan.bajadasCanceladas ?? []);
        const activeLevel2Items = products
          .flatMap((p) => p.level2Positions)
          .filter((l) => !cancelledSet.has(l.item.id));
        const loweredCount = activeLevel2Items.filter((l) => confirmedSet.has(l.item.id)).length;
        return {
          plan,
          products,
          level2Count: activeLevel2Items.length,
          loweredCount,
          pendingLevel2Count: Math.max(0, activeLevel2Items.length - loweredCount),
        };
      })
      .sort((a, b) => {
        if ((a.plan.estado === 'COMPLETADA') !== (b.plan.estado === 'COMPLETADA')) {
          return a.plan.estado === 'COMPLETADA' ? 1 : -1;
        }
        if (Boolean(a.plan.esUrgente) !== Boolean(b.plan.esUrgente)) {
          return a.plan.esUrgente ? -1 : 1;
        }
        return a.plan.fechaProgramada.localeCompare(b.plan.fechaProgramada);
      });
  }, [scheduledReplenishments, items]);

  const visiblePlans = useMemo(
    () =>
      showCompleted
        ? enrichedPlans
        : enrichedPlans.filter((e) => e.plan.estado !== 'COMPLETADA'),
    [enrichedPlans, showCompleted]
  );

  const completedCount = enrichedPlans.filter((e) => e.plan.estado === 'COMPLETADA').length;

  const toggleWeekday = (day: number) => {
    setExtDias((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b)
    );
  };

  const handleTogglePlanStatus = async (planId: string) => {
    setIsSaving(true);
    try {
      const nextPlans = scheduledReplenishments.map((p) =>
        p.id === planId
          ? {
              ...p,
              estado:
                p.estado === 'COMPLETADA'
                  ? ('PROGRAMADA' as const)
                  : ('COMPLETADA' as const),
            }
          : p
      );
      await onSaveSchedule(nextPlans, externalReplenisherRules);
      onNotify('Estado de la reposición programada actualizado.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeletePlan = async (planId: string) => {
    setIsSaving(true);
    try {
      const nextPlans = scheduledReplenishments.filter((p) => p.id !== planId);
      await onSaveSchedule(nextPlans, externalReplenisherRules);
      onNotify('Reposición programada eliminada.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleConfirmExternalVisit = async (
    rule: ExternalReplenisherRule,
    fechaProgramada: string
  ) => {
    setIsSaving(true);
    try {
      const newPlan: ScheduledReplenishment = {
        id: `ext-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        fechaProgramada,
        turno: rule.turno,
        tipoRepositor: 'EXTERNO',
        responsable: rule.nombreProveedor,
        marca: rule.marca,
        submarca: rule.submarca,
        rubro: rule.rubro,
        subrubro: rule.subrubro,
        onlyRestockAlerts: false,
        codigosEspecificos: [],
        notas: rule.notas || `Visita programada (${formatWeekdaysShort(rule.diasSemana)})`,
        estado: 'PROGRAMADA',
        bajadasConfirmadas: [],
        creadaEn: formatTimestamp(),
      };
      await onSaveSchedule([newPlan, ...scheduledReplenishments], externalReplenisherRules);
      onNotify(
        `Visita de ${rule.nombreProveedor} confirmada para ${getRelativeDateLabel(fechaProgramada)}.`
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleAddExternalRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!extNombre.trim() && !extMarca.trim()) return;
    if (extDias.length === 0) return;

    setIsSaving(true);
    try {
      const newRule: ExternalReplenisherRule = {
        id: `ext-rule-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        nombreProveedor: extNombre.trim() || `Externo ${extMarca}`,
        diasSemana: [...extDias],
        turno: extTurno,
        marca: extMarca,
        submarca: extSubmarca,
        rubro: extRubro,
        subrubro: '',
        activo: true,
        notas: extNotas.trim(),
      };
      await onSaveSchedule(scheduledReplenishments, [...externalReplenisherRules, newRule]);
      setExtNombre('');
      setExtMarca('');
      setExtSubmarca('');
      setExtRubro('');
      setExtNotas('');
      onNotify(
        `Repositor externo "${newRule.nombreProveedor}" guardado (${formatWeekdaysShort(newRule.diasSemana)}).`
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleExternalRule = async (ruleId: string) => {
    setIsSaving(true);
    try {
      const nextRules = externalReplenisherRules.map((r) =>
        r.id === ruleId ? { ...r, activo: !r.activo } : r
      );
      await onSaveSchedule(scheduledReplenishments, nextRules);
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteExternalRule = async (ruleId: string) => {
    setIsSaving(true);
    try {
      const nextRules = externalReplenisherRules.filter((r) => r.id !== ruleId);
      await onSaveSchedule(scheduledReplenishments, nextRules);
      onNotify('Regla de repositor externo eliminada.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleExportScopeExcel = (
    products: ReturnType<typeof evaluateScopeProductsAndLevel2>,
    scope: { marca: string; submarca: string; rubro: string; subrubro: string; onlyRestockAlerts?: boolean }
  ) => {
    if (products.length === 0) return;
    const res = exportReplenishmentExcel(products, scope);
    logUserActivity({
      modulo: 'Reposición',
      accion: 'Descargar Excel (Programada)',
      descripcion: formatScopeLabel(scope),
      cantidad: res.primaryRowsCount,
      detalle: `${res.primaryRowsCount} SKUs Prioridad #1 · ${res.rowsCount} líneas (${res.totalUnits.toLocaleString('es-AR')} u.)`,
    });
    onNotify(
      `Excel descargado (${res.rowsCount.toLocaleString('es-AR')} líneas · ${res.totalUnits.toLocaleString('es-AR')} u.).`
    );
  };

  if (mode === 'programadas') {
    return (
      <div className="space-y-4">
        {/* Projected external visits for Hoy / Mañana */}
        {projectedExternalVisits.filter((v) => !v.alreadyScheduled).length > 0 && (
          <section className="bg-violet-50/70 border border-violet-200 rounded-2xl p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Truck className="w-4 h-4 text-violet-700 shrink-0" />
                <h3 className="text-sm font-extrabold text-violet-950">
                  Visitas de Repositores Externos previstas (Hoy / Mañana)
                </h3>
              </div>
              <span className="text-[11px] font-semibold text-violet-800">
                Sus productos con prioridad FIFO en Nivel 1+ ya avisan preventivamente en Control
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {projectedExternalVisits
                .filter((v) => !v.alreadyScheduled)
                .map((visit) => (
                  <div
                    key={`${visit.rule.id}-${visit.fechaProgramada}`}
                    className="bg-white rounded-xl border border-violet-200 p-3 flex flex-col justify-between gap-2.5"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-0.5 rounded bg-violet-700 text-white font-mono text-[10px] font-extrabold uppercase">
                          {visit.relativeLabel} · {getShiftLabel(visit.rule.turno)}
                        </span>
                        {visit.level2PositionsCount > 0 && (
                          <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-950 border border-amber-300 text-[10px] font-extrabold">
                            {visit.level2PositionsCount} pos. Nivel 1+
                          </span>
                        )}
                      </div>
                      <p className="text-sm font-extrabold text-slate-900">
                        {visit.rule.nombreProveedor}
                      </p>
                      <p className="text-xs text-slate-600">
                        {formatScopeLabel(visit.rule)} ·{' '}
                        <strong className="font-mono">{visit.matchingProductsCount}</strong> productos con stock
                      </p>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() =>
                          void handleConfirmExternalVisit(visit.rule, visit.fechaProgramada)
                        }
                        className="px-3 py-1.5 rounded-lg bg-violet-700 hover:bg-violet-800 text-white text-xs font-bold"
                      >
                        Confirmar visita
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onApplyScopeToFilter({
                            marca: visit.rule.marca,
                            submarca: visit.rule.submarca,
                            rubro: visit.rule.rubro,
                            subrubro: visit.rule.subrubro,
                          })
                        }
                        className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold"
                      >
                        Ver productos
                      </button>
                    </div>
                  </div>
                ))}
            </div>
          </section>
        )}

        {/* Scheduled replenishments header */}
        <section className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-sm sm:text-base font-extrabold text-slate-900">
                Agenda de Reposiciones Programadas
              </h3>
              <p className="text-xs text-slate-500">
                Programá hoy lo que se repone mañana o en el próximo turno. Todo producto cuya prioridad FIFO esté en Nivel 1 o superior alerta automáticamente al mulero en Control.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {completedCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowCompleted((v) => !v)}
                  className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold"
                >
                  {showCompleted
                    ? 'Ocultar completadas'
                    : `Ver completadas (${completedCount})`}
                </button>
              )}
              {onOpenControlLevel2 && (
                <button
                  type="button"
                  onClick={onOpenControlLevel2}
                  className="px-3 py-1.5 rounded-lg bg-orange-50 hover:bg-orange-100 border border-orange-200 text-orange-950 text-xs font-extrabold inline-flex items-center gap-1"
                >
                  <ArrowDownToLine className="w-3.5 h-3.5" />
                  <span>Ver alertas en Control</span>
                </button>
              )}
            </div>
          </div>

          {visiblePlans.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-300 p-8 text-center space-y-2">
              <CalendarClock className="w-9 h-9 text-slate-300 mx-auto" />
              <p className="text-sm font-bold text-slate-700">
                Todavía no hay reposiciones programadas activas
              </p>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Volvé a <strong>Operar / Filtrar</strong>, elegí la Marca / Submarca / Rubro que querés reponer (por ejemplo, <em>Élida Ponds · Lux</em>) y tocá{' '}
                <strong>Programar reposición</strong> para agendarla para hoy o mañana.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {visiblePlans.map(({ plan, products, level2Count, loweredCount, pendingLevel2Count }) => {
                const isDone = plan.estado === 'COMPLETADA';
                return (
                  <div
                    key={plan.id}
                    className={`rounded-xl border p-4 space-y-3 ${
                      isDone
                        ? 'bg-slate-50 border-slate-200 opacity-75'
                        : plan.esUrgente
                        ? 'bg-red-50/30 border-red-300'
                        : pendingLevel2Count > 0
                        ? 'bg-amber-50/25 border-amber-300'
                        : 'bg-white border-slate-200'
                    }`}
                  >
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="px-2 py-0.5 rounded bg-slate-900 text-white font-mono text-[11px] font-bold">
                            {getRelativeDateLabel(plan.fechaProgramada)} ({plan.fechaProgramada}) ·{' '}
                            {getShiftLabel(plan.turno)}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-extrabold uppercase inline-flex items-center gap-1 ${
                              plan.tipoRepositor === 'INTERNO'
                                ? 'bg-sky-100 text-sky-900'
                                : 'bg-violet-100 text-violet-900'
                            }`}
                          >
                            {plan.tipoRepositor === 'INTERNO' ? (
                              <Users className="w-3 h-3" />
                            ) : (
                              <Truck className="w-3 h-3" />
                            )}
                            {plan.tipoRepositor}
                          </span>
                          {plan.esUrgente && (
                            <span className="px-2 py-0.5 rounded bg-red-600 text-white text-[10px] font-extrabold uppercase inline-flex items-center gap-1">
                              <AlertTriangle className="w-3 h-3" />
                              Pedido urgente mulero
                            </span>
                          )}
                          {isDone && (
                            <span className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-extrabold uppercase">
                              Completada
                            </span>
                          )}
                        </div>

                        <h4 className="text-sm sm:text-base font-extrabold text-slate-950">
                          {formatScopeLabel({
                            ...plan,
                            posicionesEspecificas: resolveEffectivePlanPositions(plan),
                          })}
                        </h4>

                        <p className="text-xs text-slate-600">
                          Responsable:{' '}
                          <strong className="text-slate-800">
                            {plan.responsable || (plan.tipoRepositor === 'INTERNO' ? 'Equipo interno' : 'Repositor externo')}
                          </strong>{' '}
                          · <strong className="font-mono">{products.length}</strong> productos con stock
                          {level2Count > 0 ? (
                            <>
                              {' '}
                              ·{' '}
                              <span
                                className={`font-extrabold ${
                                  pendingLevel2Count > 0 ? 'text-orange-700' : 'text-emerald-700'
                                }`}
                              >
                                {pendingLevel2Count > 0
                                  ? `${pendingLevel2Count} bajadas Nivel 1+ pendientes (${loweredCount}/${level2Count} listas)`
                                  : `Todas las bajadas Nivel 1+ listas (${level2Count}/${level2Count})`}
                              </span>
                            </>
                          ) : (
                            ' · Sin requerimiento en altura (todo en piso · Nivel 0)'
                          )}
                        </p>

                        {plan.notas && (
                          <p className="text-xs text-slate-500 italic">Nota: {plan.notas}</p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={products.length === 0}
                          onClick={() => handleExportScopeExcel(products, plan)}
                          className="min-h-[38px] px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold inline-flex items-center gap-1 disabled:opacity-40"
                        >
                          <FileSpreadsheet className="w-3.5 h-3.5" />
                          <span>Excel</span>
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            onApplyScopeToFilter({
                              marca: plan.marca,
                              submarca: plan.submarca,
                              rubro: plan.rubro,
                              subrubro: plan.subrubro,
                              onlyRestockAlerts: plan.onlyRestockAlerts,
                            })
                          }
                          className="min-h-[38px] px-3 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1"
                        >
                          <Filter className="w-3.5 h-3.5" />
                          <span>Operar</span>
                        </button>

                        <button
                          type="button"
                          disabled={isSaving}
                          onClick={() => void handleTogglePlanStatus(plan.id)}
                          className={`min-h-[38px] px-3 rounded-lg text-xs font-bold inline-flex items-center gap-1 ${
                            isDone
                              ? 'bg-slate-200 text-slate-800 hover:bg-slate-300'
                              : 'bg-slate-900 text-white hover:bg-slate-800'
                          }`}
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>{isDone ? 'Reabrir' : 'Completar'}</span>
                        </button>

                        <button
                          type="button"
                          disabled={isSaving}
                          onClick={() => void handleDeletePlan(plan.id)}
                          className="min-h-[38px] px-2.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700"
                          title="Eliminar programación"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    );
  }

  // MODE: EXTERNOS (Días fijos por semana)
  return (
    <div className="space-y-4">
      {/* Add External Replenisher Form */}
      <form
        onSubmit={(e) => void handleAddExternalRule(e)}
        className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3"
      >
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Truck className="w-4 h-4 text-violet-700" />
            <h3 className="text-sm sm:text-base font-extrabold text-slate-900">
              Agenda fija de Repositores Externos
            </h3>
          </div>
          <p className="text-xs text-slate-500">
            Cargá qué días de la semana viene cada repositor externo y qué marcas trabaja. El sistema genera una pre-alerta en Control la tarde anterior / mañana de su visita para los productos de esa marca cuya prioridad FIFO esté en Nivel 1 o superior.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          <div>
            <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
              Nombre / Proveedor
            </label>
            <input
              type="text"
              value={extNombre}
              onChange={(e) => setExtNombre(e.target.value)}
              placeholder="Ej: Repositor Unilever / Coca-Cola"
              className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 text-xs sm:text-sm font-semibold focus:outline-none focus:ring-2 focus:ring-violet-500"
            />
          </div>

          <div>
            <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
              Marca que repone
            </label>
            <select
              value={extMarca}
              onChange={(e) => {
                setExtMarca(e.target.value);
                setExtSubmarca('');
                setExtRubro('');
              }}
              className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-xs sm:text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-500"
            >
              <option value="">Elegir marca...</option>
              {marcaOptions.map(([m]) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
              Submarca (opcional)
            </label>
            <select
              value={extSubmarca}
              onChange={(e) => {
                setExtSubmarca(e.target.value);
                setExtRubro('');
              }}
              disabled={extSubmarcaOptions.length === 0}
              className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-xs sm:text-sm font-bold text-slate-900 disabled:opacity-50"
            >
              <option value="">Todas las submarcas</option>
              {extSubmarcaOptions.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
              Turno habitual
            </label>
            <select
              value={extTurno}
              onChange={(e) => setExtTurno(e.target.value as ReplenishmentShift)}
              className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-xs sm:text-sm font-bold text-slate-900"
            >
              <option value="MANANA">Turno Mañana</option>
              <option value="TARDE">Turno Tarde</option>
              <option value="TODO_EL_DIA">Todo el día</option>
            </select>
          </div>
        </div>

        <div className="flex flex-col gap-3 pt-1">
          <div className="space-y-1">
            <span className="block text-[11px] font-bold text-slate-600 uppercase">
              Días que visita el depósito
            </span>
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAY_OPTIONS.map((w) => {
                const active = extDias.includes(w.day);
                return (
                  <button
                    key={w.day}
                    type="button"
                    onClick={() => toggleWeekday(w.day)}
                    className={`min-h-[36px] px-3 rounded-lg text-xs font-extrabold border transition-colors ${
                      active
                        ? 'bg-[#0071E3] text-white border-[#0071E3]'
                        : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {w.short}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row flex-wrap gap-2 sm:items-center w-full">
            {extRubroOptions.length > 0 && (
              <select
                value={extRubro}
                onChange={(e) => setExtRubro(e.target.value)}
                className="min-h-[40px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-xs font-bold text-slate-800 sm:max-w-[220px]"
              >
                <option value="">Todos los rubros</option>
                {extRubroOptions.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            )}
            <input
              type="text"
              value={extNotas}
              onChange={(e) => setExtNotas(e.target.value)}
              placeholder="Nota opcional (ej: llega 8:30hs)"
              className="flex-1 min-w-[200px] min-h-[40px] px-3 rounded-xl border border-slate-300 text-xs"
            />
            <button
              type="submit"
              disabled={isSaving || (!extNombre.trim() && !extMarca) || extDias.length === 0}
              className="min-h-[40px] px-4 rounded-xl bg-[#0071E3] hover:bg-[#0077ED] text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-40"
            >
              <Plus className="w-4 h-4" />
              <span>Guardar externo</span>
            </button>
          </div>
        </div>
      </form>

      {/* Saved External Rules List */}
      <section className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
        <h3 className="text-sm font-extrabold text-slate-900">
          Repositores externos configurados ({externalReplenisherRules.length})
        </h3>

        {externalReplenisherRules.length === 0 ? (
          <p className="text-xs text-slate-500 py-6 text-center">
            Todavía no cargaste días fijos de repositores externos. Agregalos arriba para activar la pre-alerta automática de Nivel 1+ el día previo a su visita.
          </p>
        ) : (
          <div className="space-y-2.5">
            {externalReplenisherRules.map((rule) => {
              const products = evaluateScopeProductsAndLevel2(items, {
                marca: rule.marca,
                submarca: rule.submarca,
                rubro: rule.rubro,
                subrubro: rule.subrubro,
              });
              const level2Count = products.reduce((s, p) => s + p.level2Positions.length, 0);
              return (
                <div
                  key={rule.id}
                  className={`rounded-xl border p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                    rule.activo
                      ? 'bg-white border-slate-200'
                      : 'bg-slate-50 border-slate-200 opacity-65'
                  }`}
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="px-2 py-0.5 rounded bg-violet-100 text-violet-950 font-mono text-[11px] font-extrabold">
                        {formatWeekdaysShort(rule.diasSemana)}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 text-[11px] font-bold">
                        {getShiftLabel(rule.turno)}
                      </span>
                      {level2Count > 0 && rule.activo && (
                        <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-950 text-[11px] font-extrabold">
                          {level2Count} pos. en Nivel 1+ hoy
                        </span>
                      )}
                      {!rule.activo && (
                        <span className="px-2 py-0.5 rounded bg-slate-200 text-slate-700 text-[10px] font-extrabold uppercase">
                          Pausado
                        </span>
                      )}
                    </div>

                    <p className="text-sm font-extrabold text-slate-950">
                      {rule.nombreProveedor}
                    </p>
                    <p className="text-xs text-slate-600">
                      {formatScopeLabel(rule)} ·{' '}
                      <strong className="font-mono">{products.length}</strong> productos activos
                      {rule.notas ? ` · ${rule.notas}` : ''}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => void handleConfirmExternalVisit(rule, getTodayISO())}
                      className="min-h-[36px] px-2.5 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold"
                    >
                      Vino hoy
                    </button>
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => void handleConfirmExternalVisit(rule, getTomorrowISO())}
                      className="min-h-[36px] px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold"
                    >
                      Agendar mañana
                    </button>
                    <button
                      type="button"
                      disabled={products.length === 0}
                      onClick={() => handleExportScopeExcel(products, rule)}
                      className="min-h-[36px] px-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1 disabled:opacity-40"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5" />
                      <span>Excel</span>
                    </button>
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => void handleToggleExternalRule(rule.id)}
                      className="min-h-[36px] px-2.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700"
                      title={rule.activo ? 'Pausar regla' : 'Reactivar regla'}
                    >
                      {rule.activo ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => void handleDeleteExternalRule(rule.id)}
                      className="min-h-[36px] px-2.5 rounded-lg bg-red-50 hover:bg-red-100 text-red-700"
                      title="Eliminar"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
