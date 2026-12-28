import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Columns3,
  Download,
  Layers,
  MapPin,
  Search,
  ShieldAlert,
  Warehouse,
} from 'lucide-react';
import type { InventoryItem, PositionCatalogSlot } from '../types';
import {
  buildAisleAuditReport,
  exportAisleAuditExcel,
  getFifoViolationLabel,
  type AisleAuditReport,
  type FifoViolationType,
} from '../lib/aisleAudit';
import { NivelBadge } from './NivelBadge';

interface AisleAuditTabProps {
  items: InventoryItem[];
  positionCatalog: PositionCatalogSlot[];
  onJumpToPosition: (target: {
    ubicacion: string;
    posicion: string;
    codigo: string;
    recordId: string;
  }) => void;
  embedded?: boolean;
  externalSearchQuery?: string;
  externalUbicacionFilter?: string;
  precomputedReport?: AisleAuditReport;
}

type AuditSection = 'fifo' | 'nichos' | 'mapa';
type FifoFilter = 'all' | FifoViolationType;
type NicheFilter = 'p17' | 'p811';
type AisleItemsFilter = 'all' | 'issues' | 'niche' | 'fifo' | 'provisional';

export const AisleAuditTab: React.FC<AisleAuditTabProps> = ({
  items,
  positionCatalog,
  onJumpToPosition,
  embedded = false,
  externalSearchQuery,
  externalUbicacionFilter,
  precomputedReport,
}) => {
  const [section, setSection] = useState<AuditSection>('fifo');
  const [fifoFilter, setFifoFilter] = useState<FifoFilter>('all');
  const [nicheFilter, setNicheFilter] = useState<NicheFilter>('p17');
  const [selectedAisle, setSelectedAisle] = useState<string>('PASILLO 1');
  const [aisleItemsFilter, setAisleItemsFilter] =
    useState<AisleItemsFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  const report = useMemo(
    () => precomputedReport ?? buildAisleAuditReport(items, positionCatalog),
    [precomputedReport, items, positionCatalog]
  );

  const effectiveSearchQuery =
    embedded && externalSearchQuery !== undefined ? externalSearchQuery : searchQuery;
  const effectiveUbicacion =
    embedded && externalUbicacionFilter && externalUbicacionFilter !== 'TODAS'
      ? externalUbicacionFilter.trim().toUpperCase()
      : null;

  useEffect(() => {
    if (effectiveUbicacion) {
      const match = report.aisleSummaries.find(
        (a) => a.ubicacion.toUpperCase() === effectiveUbicacion
      );
      if (match) setSelectedAisle(match.ubicacion);
    }
  }, [effectiveUbicacion, report.aisleSummaries]);

  const normQuery = effectiveSearchQuery.trim().toLowerCase();

  const filteredFifoViolations = useMemo(() => {
    return report.fifoViolations.filter((v) => {
      if (fifoFilter !== 'all' && v.type !== fifoFilter) return false;
      if (effectiveUbicacion) {
        const oldUb = v.oldestLot.Ubicación.trim().toUpperCase();
        const newUb = (v.newerLot?.Ubicación ?? '').trim().toUpperCase();
        if (oldUb !== effectiveUbicacion && newUb !== effectiveUbicacion) return false;
      }
      if (!normQuery) return true;
      const haystack = [
        v.codigo,
        v.descripcion,
        v.nicheLabel,
        v.oldestLot.Ubicación,
        v.oldestLot.Posicion,
        v.newerLot?.Ubicación ?? '',
        v.newerLot?.Posicion ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normQuery);
    });
  }, [report.fifoViolations, fifoFilter, effectiveUbicacion, normQuery]);

  const filteredOutOfNiche = useMemo(() => {
    return report.outOfNicheViolations.filter((v) => {
      if (
        effectiveUbicacion &&
        v.currentAisle.toUpperCase() !== effectiveUbicacion &&
        v.expectedAisle.toUpperCase() !== effectiveUbicacion
      ) {
        return false;
      }
      if (!normQuery) return true;
      const haystack = [
        v.item.Código,
        v.item.Descripción,
        v.nicheLabel,
        v.currentAisle,
        v.item.Posicion,
        v.expectedAisle,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normQuery);
    });
  }, [report.outOfNicheViolations, effectiveUbicacion, normQuery]);

  const filteredScatteredP811 = useMemo(() => {
    return report.scatteredP811Violations.filter((v) => {
      if (
        effectiveUbicacion &&
        !v.aisles.some((a) => a.ubicacion.toUpperCase() === effectiveUbicacion)
      ) {
        return false;
      }
      if (!normQuery) return true;
      const haystack = [
        v.nicheLabel,
        v.dominantAisle,
        ...v.aisles.map((a) => a.ubicacion),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normQuery);
    });
  }, [report.scatteredP811Violations, effectiveUbicacion, normQuery]);

  const activeAisleSummary = useMemo(() => {
    return (
      report.aisleSummaries.find((a) => a.ubicacion === selectedAisle) ??
      report.aisleSummaries[0] ??
      null
    );
  }, [report.aisleSummaries, selectedAisle]);

  const filteredAisleItems = useMemo(() => {
    if (!activeAisleSummary) return [];
    return activeAisleSummary.items.filter((row) => {
      if (
        aisleItemsFilter === 'issues' &&
        !row.isOutOfNiche &&
        !row.fifoIssueType
      ) {
        return false;
      }
      if (aisleItemsFilter === 'niche' && !row.isOutOfNiche) return false;
      if (aisleItemsFilter === 'fifo' && !row.fifoIssueType) return false;
      if (aisleItemsFilter === 'provisional' && !row.isProvisional) return false;

      if (!normQuery) return true;
      const haystack = [
        row.item.Código,
        row.item.Descripción,
        row.item.Posicion,
        row.nicheLabel,
        row.expectedAisle ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(normQuery);
    });
  }, [activeAisleSummary, aisleItemsFilter, normQuery]);

  const p17Aisles = report.aisleSummaries.filter(
    (a) => a.zone === 'PASILLO_1_7'
  );
  const p811Aisles = report.aisleSummaries.filter(
    (a) => a.zone === 'PASILLO_8_11'
  );
  const otherAisles = report.aisleSummaries.filter(
    (a) => a.zone === 'DEPOSITO' || a.zone === 'OTRA'
  );

  const severityStyles = (severity: 'critico' | 'alto' | 'medio' | 'atencion') => {
    switch (severity) {
      case 'critico':
        return {
          border: 'border-red-300',
          badge: 'bg-red-600 text-white',
          label: 'CRÍTICO',
        };
      case 'alto':
        return {
          border: 'border-orange-300',
          badge: 'bg-orange-600 text-white',
          label: 'ALTO',
        };
      case 'medio':
        return {
          border: 'border-amber-300',
          badge: 'bg-amber-600 text-white',
          label: 'MEDIO',
        };
      case 'atencion':
        return {
          border: 'border-slate-300',
          badge: 'bg-slate-700 text-white',
          label: 'ATENCIÓN',
        };
    }
  };

  return (
    <div className={embedded ? 'p-4 space-y-4 bg-slate-50/40' : 'max-w-7xl mx-auto space-y-4'}>
      {/* Header (standalone only; embedded mode uses ControlPanelTab's header & export button) */}
      {!embedded && (
        <div className="bg-white rounded-2xl border border-slate-200 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0">
                <Columns3 className="w-4 h-4" />
              </div>
              <h2 className="text-base sm:text-lg font-extrabold text-slate-900 tracking-tight">
                Control por Pasillos · Nichos y Orden FIFO
              </h2>
            </div>
            <p className="text-xs text-slate-600">
              Audita que la mercadería se agrupe por nicho (Rubro + Marca) y que lo más viejo esté en{' '}
              <span className="font-bold text-slate-800">Pasillos 1–7</span> (o{' '}
              <span className="font-bold text-slate-800">Pasillos 8–11</span> si 1–7 está lleno), sin quedar atrapado en{' '}
              <span className="font-bold text-slate-800">Depósito</span>.
            </p>
          </div>

          <button
            type="button"
            onClick={() => exportAisleAuditExcel(report)}
            className="inline-flex items-center justify-center gap-2 min-h-[42px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-bold transition-colors shrink-0"
          >
            <Download className="w-4 h-4" />
            Exportar Auditoría .xlsx
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <button
          type="button"
          onClick={() => {
            setSection('fifo');
            setFifoFilter('MAS_VIEJO_EN_DEPOSITO');
          }}
          className={`text-left bg-white rounded-2xl border p-3.5 sm:p-4 transition-colors ${
            report.stats.oldInDepositoCount > 0
              ? 'border-red-300 hover:bg-red-50/40'
              : 'border-slate-200 hover:bg-slate-50'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
              Más viejo en Depósito
            </span>
            <ShieldAlert
              className={`w-4 h-4 ${
                report.stats.oldInDepositoCount > 0
                  ? 'text-red-600'
                  : 'text-emerald-600'
              }`}
            />
          </div>
          <p
            className={`mt-1.5 text-2xl sm:text-3xl font-extrabold font-mono tabular-nums ${
              report.stats.oldInDepositoCount > 0
                ? 'text-red-700'
                : 'text-emerald-700'
            }`}
          >
            {report.stats.oldInDepositoCount}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            SKUs con lote viejo en Depósito y nuevo en pasillos
          </p>
        </button>

        <button
          type="button"
          onClick={() => {
            setSection('fifo');
            setFifoFilter(
              report.stats.oldInP811Count > 0
                ? 'MAS_VIEJO_EN_P8_11'
                : 'NIVEL_INVERTIDO'
            );
          }}
          className={`text-left bg-white rounded-2xl border p-3.5 sm:p-4 transition-colors ${
            report.stats.oldInP811Count + report.stats.invertedLevelCount > 0
              ? 'border-orange-300 hover:bg-orange-50/40'
              : 'border-slate-200 hover:bg-slate-50'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
              Desorden P8–11 / Nivel
            </span>
            <Layers
              className={`w-4 h-4 ${
                report.stats.oldInP811Count + report.stats.invertedLevelCount > 0
                  ? 'text-orange-600'
                  : 'text-emerald-600'
              }`}
            />
          </div>
          <p
            className={`mt-1.5 text-2xl sm:text-3xl font-extrabold font-mono tabular-nums ${
              report.stats.oldInP811Count + report.stats.invertedLevelCount > 0
                ? 'text-orange-700'
                : 'text-emerald-700'
            }`}
          >
            {report.stats.oldInP811Count + report.stats.invertedLevelCount}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            {report.stats.oldInP811Count} en P8–11 · {report.stats.invertedLevelCount} nivel invertido
          </p>
        </button>

        <button
          type="button"
          onClick={() => {
            setSection('nichos');
            setNicheFilter('p17');
          }}
          className={`text-left bg-white rounded-2xl border p-3.5 sm:p-4 transition-colors ${
            report.stats.outOfNicheP17Count > 0
              ? 'border-amber-300 hover:bg-amber-50/40'
              : 'border-slate-200 hover:bg-slate-50'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
              Fuera de Nicho (P1–7)
            </span>
            <AlertTriangle
              className={`w-4 h-4 ${
                report.stats.outOfNicheP17Count > 0
                  ? 'text-amber-600'
                  : 'text-emerald-600'
              }`}
            />
          </div>
          <p
            className={`mt-1.5 text-2xl sm:text-3xl font-extrabold font-mono tabular-nums ${
              report.stats.outOfNicheP17Count > 0
                ? 'text-amber-700'
                : 'text-emerald-700'
            }`}
          >
            {report.stats.outOfNicheP17Count}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            {report.stats.scatteredP811Count} nichos dispersos en P8–11
          </p>
        </button>

        <button
          type="button"
          onClick={() => setSection('mapa')}
          className="text-left bg-white rounded-2xl border border-slate-200 hover:bg-slate-50 p-3.5 sm:p-4 transition-colors"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
              Cohesión Nichos P1–7
            </span>
            <Warehouse className="w-4 h-4 text-slate-600" />
          </div>
          <p className="mt-1.5 text-2xl sm:text-3xl font-extrabold font-mono tabular-nums text-slate-900">
            {report.stats.p17CohesionPct !== null
              ? `${report.stats.p17CohesionPct}%`
              : '—'}
          </p>
          <p className="mt-1 text-[11px] text-slate-500">
            {report.stats.onlyInDepositoCount} SKUs con stock solo en Depósito
          </p>
        </button>
      </div>

      {/* Navigation Switcher + Search */}
      <div className="bg-white rounded-2xl border border-slate-200 p-3 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSection('fifo')}
            className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition-colors flex items-center gap-1.5 ${
              section === 'fifo'
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            <span>Orden FIFO (Antigüedad)</span>
            <span
              className={`px-1.5 py-0.5 rounded font-mono text-[11px] ${
                section === 'fifo'
                  ? 'bg-white/20 text-white'
                  : 'bg-white text-slate-800'
              }`}
            >
              {report.fifoViolations.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSection('nichos')}
            className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition-colors flex items-center gap-1.5 ${
              section === 'nichos'
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            <span>Nichos por Pasillo</span>
            <span
              className={`px-1.5 py-0.5 rounded font-mono text-[11px] ${
                section === 'nichos'
                  ? 'bg-white/20 text-white'
                  : 'bg-white text-slate-800'
              }`}
            >
              {report.outOfNicheViolations.length +
                report.scatteredP811Violations.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSection('mapa')}
            className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition-colors flex items-center gap-1.5 ${
              section === 'mapa'
                ? 'bg-slate-900 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
            }`}
          >
            <span>Mapa por Pasillo</span>
            <span
              className={`px-1.5 py-0.5 rounded font-mono text-[11px] ${
                section === 'mapa'
                  ? 'bg-white/20 text-white'
                  : 'bg-white text-slate-800'
              }`}
            >
              {report.aisleSummaries.length}
            </span>
          </button>
        </div>

        {!embedded && (
          <div className="relative w-full md:w-72">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filtrar código, producto, marca, pasillo..."
              className="w-full h-10 pl-9 pr-3 rounded-xl border border-slate-300 text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-orange-500/30 focus:border-orange-500"
            />
          </div>
        )}
      </div>

      {/* SECTION 1: FIFO / ANTIGÜEDAD */}
      {section === 'fifo' && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                {
                  id: 'all',
                  label: `Todos (${report.fifoViolations.length})`,
                },
                {
                  id: 'MAS_VIEJO_EN_DEPOSITO',
                  label: `Viejo en Depósito (${report.stats.oldInDepositoCount})`,
                },
                {
                  id: 'MAS_VIEJO_EN_P8_11',
                  label: `Viejo en P8–11 (${report.stats.oldInP811Count})`,
                },
                {
                  id: 'NIVEL_INVERTIDO',
                  label: `Nivel invertido (${report.stats.invertedLevelCount})`,
                },
                {
                  id: 'SOLO_EN_DEPOSITO',
                  label: `Solo en Depósito (${report.stats.onlyInDepositoCount})`,
                },
              ] as Array<{ id: FifoFilter; label: string }>
            ).map((btn) => (
              <button
                key={btn.id}
                type="button"
                onClick={() => setFifoFilter(btn.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                  fifoFilter === btn.id
                    ? 'bg-orange-600 text-white border-orange-600'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {btn.label}
              </button>
            ))}
          </div>

          {filteredFifoViolations.length === 0 ? (
            <div className="bg-white rounded-2xl border border-emerald-200 p-8 text-center space-y-2">
              <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto" />
              <h3 className="text-sm font-extrabold text-slate-900">
                Sin desvíos de orden FIFO para este filtro
              </h3>
              <p className="text-xs text-slate-600">
                La mercadería más antigua respeta la prioridad Pasillos 1–7 → Pasillos 8–11 → Depósito y los niveles accesibles.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredFifoViolations.map((v) => {
                const st = severityStyles(v.severity);
                return (
                  <div
                    key={v.id}
                    className={`bg-white rounded-2xl border ${st.border} p-4 space-y-3`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-extrabold tracking-wide ${st.badge}`}
                          >
                            {st.label}
                          </span>
                          <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-800 text-[11px] font-bold">
                            {getFifoViolationLabel(v.type)}
                          </span>
                          {v.daysDifference !== null && v.daysDifference > 0 && (
                            <span className="px-2 py-0.5 rounded bg-red-50 text-red-800 border border-red-200 text-[11px] font-mono font-bold">
                              +{v.daysDifference} días de diferencia
                            </span>
                          )}
                        </div>
                        <h3 className="text-sm font-extrabold text-slate-900 leading-snug">
                          {v.descripcion}
                        </h3>
                        <p className="text-xs text-slate-500 font-mono">
                          {v.codigo} ·{' '}
                          <span className="font-sans font-semibold text-slate-700">
                            {v.nicheLabel}
                          </span>{' '}
                          · Total SKU: {v.totalSkuUnits.toLocaleString('es-AR')} u. ({v.activeLotsCount} lotes)
                        </p>
                      </div>
                    </div>

                    {/* Side-by-side comparison */}
                    <div
                      className={`grid grid-cols-1 ${
                        v.newerLot ? 'md:grid-cols-2' : ''
                      } gap-2.5`}
                    >
                      <div className="rounded-xl bg-red-50/70 border border-red-200 p-3 flex items-center justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <p className="text-[10px] font-extrabold uppercase tracking-wide text-red-700">
                            {v.newerLot ? 'Lote MÁS VIEJO (debería estar más accesible)' : 'Stock atrapado en Depósito'}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-xs sm:text-sm font-extrabold text-slate-900">
                              {v.oldestLot.Ubicación} · {v.oldestLot.Posicion}
                            </span>
                            <NivelBadge
                              nivel={v.oldestLot.nivel}
                              posicion={v.oldestLot.Posicion}
                              compact
                            />
                          </div>
                          <p className="text-xs text-slate-700 font-mono">
                            Ingreso: <strong>{v.oldestLot['Fecha de Ingreso'] || 'Sin fecha'}</strong> · Stock:{' '}
                            <strong>{v.oldestLot['Stock Actual'].toLocaleString('es-AR')} u.</strong>
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            onJumpToPosition({
                              ubicacion: v.oldestLot.Ubicación,
                              posicion: v.oldestLot.Posicion,
                              codigo: v.oldestLot.Código,
                              recordId: v.oldestLot.id,
                            })
                          }
                          className="px-3 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold shrink-0"
                        >
                          Ir al viejo
                        </button>
                      </div>

                      {v.newerLot && (
                        <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 flex items-center justify-between gap-3">
                          <div className="min-w-0 space-y-1">
                            <p className="text-[10px] font-extrabold uppercase tracking-wide text-slate-500">
                              Lote MÁS NUEVO (en ubicación más accesible)
                            </p>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-xs sm:text-sm font-extrabold text-slate-900">
                                {v.newerLot.Ubicación} · {v.newerLot.Posicion}
                              </span>
                              <NivelBadge
                                nivel={v.newerLot.nivel}
                                posicion={v.newerLot.Posicion}
                                compact
                              />
                            </div>
                            <p className="text-xs text-slate-700 font-mono">
                              Ingreso: <strong>{v.newerLot['Fecha de Ingreso'] || 'Sin fecha'}</strong> · Stock:{' '}
                              <strong>{v.newerLot['Stock Actual'].toLocaleString('es-AR')} u.</strong>
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              onJumpToPosition({
                                ubicacion: v.newerLot!.Ubicación,
                                posicion: v.newerLot!.Posicion,
                                codigo: v.newerLot!.Código,
                                recordId: v.newerLot!.id,
                              })
                            }
                            className="px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shrink-0"
                          >
                            Ir al nuevo
                          </button>
                        </div>
                      )}
                    </div>

                    <p className="text-xs text-slate-700 bg-slate-50 rounded-lg px-3 py-2 border border-slate-200/80">
                      <span className="font-bold text-slate-900">Acción sugerida:</span>{' '}
                      {v.recommendation}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* SECTION 2: NICHOS POR PASILLO */}
      {section === 'nichos' && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setNicheFilter('p17')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                nicheFilter === 'p17'
                  ? 'bg-orange-600 text-white border-orange-600'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              Fuera de su nicho en Pasillos 1–7 ({report.outOfNicheViolations.length})
            </button>
            <button
              type="button"
              onClick={() => setNicheFilter('p811')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                nicheFilter === 'p811'
                  ? 'bg-orange-600 text-white border-orange-600'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              Nichos dispersos en Pasillos 8–11 ({report.scatteredP811Violations.length})
            </button>
          </div>

          {nicheFilter === 'p17' ? (
            filteredOutOfNiche.length === 0 ? (
              <div className="bg-white rounded-2xl border border-emerald-200 p-8 text-center space-y-2">
                <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto" />
                <h3 className="text-sm font-extrabold text-slate-900">
                  Todos los productos en Pasillos 1–7 están en su nicho correspondiente
                </h3>
                <p className="text-xs text-slate-600">
                  No se detectaron lotes mezclados fuera de su pasillo hogar (Rubro + Marca).
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredOutOfNiche.map((v) => (
                  <div
                    key={v.id}
                    className="bg-white rounded-2xl border border-amber-300 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-0.5 rounded bg-amber-600 text-white text-[10px] font-extrabold uppercase">
                          Fuera de nicho
                        </span>
                        <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-800 text-[11px] font-bold">
                          {v.nicheLabel}
                        </span>
                        <span className="inline-flex items-center gap-1 font-mono text-xs font-extrabold text-slate-900 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded">
                          {v.currentAisle} · {v.item.Posicion}
                          <ArrowRight className="w-3.5 h-3.5 text-amber-700" />
                          <span className="text-emerald-800">{v.expectedAisle}</span>
                        </span>
                        <NivelBadge
                          nivel={v.item.nivel}
                          posicion={v.item.Posicion}
                          compact
                        />
                      </div>

                      <h3 className="text-sm font-extrabold text-slate-900">
                        {v.item.Descripción}
                      </h3>
                      <p className="text-xs text-slate-600">
                        <span className="font-mono">{v.item.Código}</span> · Stock:{' '}
                        <strong className="font-mono">
                          {v.item['Stock Actual'].toLocaleString('es-AR')} u.
                        </strong>{' '}
                        · Ingreso: <span className="font-mono">{v.item['Fecha de Ingreso'] || '—'}</span>
                      </p>
                      <p className="text-xs text-slate-600">{v.recommendation}</p>
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        onJumpToPosition({
                          ubicacion: v.item.Ubicación,
                          posicion: v.item.Posicion,
                          codigo: v.item.Código,
                          recordId: v.item.id,
                        })
                      }
                      className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shrink-0"
                    >
                      Ver posición
                    </button>
                  </div>
                ))}
              </div>
            )
          ) : filteredScatteredP811.length === 0 ? (
            <div className="bg-white rounded-2xl border border-emerald-200 p-8 text-center space-y-2">
              <CheckCircle2 className="w-10 h-10 text-emerald-600 mx-auto" />
              <h3 className="text-sm font-extrabold text-slate-900">
                Nichos agrupados en Pasillos 8–11
              </h3>
              <p className="text-xs text-slate-600">
                No hay rubros/marcas repartidos en múltiples pasillos dentro de la zona de rebalse 8–11.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredScatteredP811.map((v) => (
                <div
                  key={v.id}
                  className="bg-white rounded-2xl border border-slate-200 p-4 space-y-2.5"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-0.5 rounded bg-sky-700 text-white text-[10px] font-extrabold uppercase">
                          Disperso en P8–11
                        </span>
                        <span className="text-sm font-extrabold text-slate-900">
                          {v.nicheLabel}
                        </span>
                      </div>
                      <p className="text-xs text-slate-600">
                        {v.totalLots} lotes ({v.totalUnits.toLocaleString('es-AR')} u.) repartidos en{' '}
                        <strong>{v.aisles.length} pasillos</strong>. Dominante:{' '}
                        <strong className="font-mono text-slate-900">
                          {v.dominantAisle}
                        </strong>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedAisle(v.dominantAisle);
                        setSection('mapa');
                      }}
                      className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 text-xs font-bold shrink-0"
                    >
                      Ver {v.dominantAisle}
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {v.aisles.map((a) => (
                      <button
                        key={a.ubicacion}
                        type="button"
                        onClick={() => {
                          setSelectedAisle(a.ubicacion);
                          setSection('mapa');
                        }}
                        className={`px-2.5 py-1.5 rounded-lg border text-xs font-mono transition-colors ${
                          a.ubicacion === v.dominantAisle
                            ? 'bg-emerald-50 border-emerald-300 text-emerald-900 font-bold'
                            : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        {a.ubicacion}: {a.lots} lotes · {a.units.toLocaleString('es-AR')} u.
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* SECTION 3: MAPA POR PASILLO */}
      {section === 'mapa' && (
        <div className="space-y-4">
          {/* Selector de pasillos agrupado por zona */}
          <div className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
            {[
              { title: 'Pasillos 1–7 · Zona de Nichos (Picking principal)', list: p17Aisles },
              { title: 'Pasillos 8–11 · Zona de Rebalse', list: p811Aisles },
              { title: 'Depósito y otras ubicaciones', list: otherAisles },
            ].map(
              (group) =>
                group.list.length > 0 && (
                  <div key={group.title} className="space-y-1.5">
                    <p className="text-[11px] font-extrabold uppercase tracking-wide text-slate-500">
                      {group.title}
                    </p>
                    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
                      {group.list.map((aisle) => {
                        const selected =
                          activeAisleSummary?.ubicacion === aisle.ubicacion;
                        const hasIssues =
                          aisle.outOfNicheLots > 0 || aisle.fifoIssuesCount > 0;
                        return (
                          <button
                            key={aisle.ubicacion}
                            type="button"
                            onClick={() => setSelectedAisle(aisle.ubicacion)}
                            className={`text-left p-2.5 rounded-xl border transition-all ${
                              selected
                                ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
                                : hasIssues
                                ? 'bg-amber-50/50 border-amber-300 text-slate-900 hover:bg-amber-50'
                                : 'bg-slate-50 border-slate-200 text-slate-900 hover:bg-slate-100'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="font-mono text-xs font-extrabold truncate">
                                {aisle.ubicacion}
                              </span>
                              {hasIssues && (
                                <span
                                  className={`w-2 h-2 rounded-full shrink-0 ${
                                    aisle.fifoIssuesCount > 0
                                      ? 'bg-red-500'
                                      : 'bg-amber-500'
                                  }`}
                                />
                              )}
                            </div>
                            <div
                              className={`mt-1 text-[11px] font-mono ${
                                selected ? 'text-slate-300' : 'text-slate-600'
                              }`}
                            >
                              {aisle.activeLots} lotes · {aisle.emptyPositions} lib.
                            </div>
                            <div className="mt-1 flex flex-wrap gap-1">
                              {aisle.cohesionPct !== null && (
                                <span
                                  className={`px-1 py-0.5 rounded text-[9px] font-mono font-bold ${
                                    selected
                                      ? 'bg-white/15 text-white'
                                      : aisle.cohesionPct >= 90
                                      ? 'bg-emerald-100 text-emerald-900'
                                      : 'bg-amber-100 text-amber-900'
                                  }`}
                                >
                                  {aisle.cohesionPct}% nicho
                                </span>
                              )}
                              {aisle.fifoIssuesCount > 0 && (
                                <span
                                  className={`px-1 py-0.5 rounded text-[9px] font-mono font-bold ${
                                    selected
                                      ? 'bg-red-500 text-white'
                                      : 'bg-red-100 text-red-800'
                                  }`}
                                >
                                  {aisle.fifoIssuesCount} FIFO
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )
            )}
          </div>

          {/* Detalle del pasillo seleccionado */}
          {activeAisleSummary && (
            <div className="bg-white rounded-2xl border border-slate-200 p-4 sm:p-5 space-y-4">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-100 pb-3.5">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <MapPin className="w-4 h-4 text-orange-600" />
                    <h3 className="text-base font-extrabold text-slate-900 font-mono">
                      {activeAisleSummary.ubicacion}
                    </h3>
                    {activeAisleSummary.cohesionPct !== null && (
                      <span
                        className={`px-2 py-0.5 rounded text-xs font-mono font-bold ${
                          activeAisleSummary.cohesionPct >= 90
                            ? 'bg-emerald-100 text-emerald-900'
                            : 'bg-amber-100 text-amber-900'
                        }`}
                      >
                        Cohesión de nicho: {activeAisleSummary.cohesionPct}%
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 font-mono">
                    {activeAisleSummary.activeLots} lotes activos ·{' '}
                    {activeAisleSummary.totalUnits.toLocaleString('es-AR')} u. ·{' '}
                    {activeAisleSummary.occupiedPositions}/
                    {activeAisleSummary.totalCatalogPositions} posiciones ocupadas (
                    <strong>{activeAisleSummary.emptyPositions} vacías</strong>)
                    {activeAisleSummary.provisionalLots > 0 &&
                      ` · ${activeAisleSummary.provisionalLots} provisorias`}
                  </p>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { id: 'all', label: `Todos (${activeAisleSummary.items.length})` },
                      {
                        id: 'issues',
                        label: `Con desvío (${
                          activeAisleSummary.items.filter(
                            (i) => i.isOutOfNiche || i.fifoIssueType
                          ).length
                        })`,
                      },
                      {
                        id: 'niche',
                        label: `Fuera de nicho (${activeAisleSummary.outOfNicheLots})`,
                      },
                      {
                        id: 'fifo',
                        label: `Desvío FIFO (${activeAisleSummary.fifoIssuesCount})`,
                      },
                      {
                        id: 'provisional',
                        label: `Provisorias (${activeAisleSummary.provisionalLots})`,
                      },
                    ] as Array<{ id: AisleItemsFilter; label: string }>
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setAisleItemsFilter(f.id)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors ${
                        aisleItemsFilter === f.id
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Nichos dominantes del pasillo */}
              {activeAisleSummary.topNiches.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
                    Nichos presentes en {activeAisleSummary.ubicacion}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {activeAisleSummary.topNiches.map((n) => (
                      <span
                        key={n.nicheKey}
                        className={`px-2.5 py-1 rounded-lg text-xs border font-semibold ${
                          n.isHomeHere
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                            : 'bg-slate-50 border-slate-200 text-slate-700'
                        }`}
                      >
                        {n.label}{' '}
                        <span className="font-mono text-[11px] opacity-80">
                          ({n.lots} lotes · {n.units.toLocaleString('es-AR')} u.)
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Listado de posiciones */}
              {filteredAisleItems.length === 0 ? (
                <p className="text-xs text-slate-500 py-6 text-center">
                  No hay posiciones que coincidan con el filtro en {activeAisleSummary.ubicacion}.
                </p>
              ) : (
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
                  {filteredAisleItems.map((row) => (
                    <div
                      key={row.item.id}
                      className={`p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 ${
                        row.fifoIssueType
                          ? 'bg-red-50/40'
                          : row.isOutOfNiche
                          ? 'bg-amber-50/40'
                          : 'bg-white'
                      }`}
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs font-extrabold text-slate-900 bg-slate-100 px-2 py-0.5 rounded">
                            {row.item.Posicion}
                          </span>
                          <NivelBadge
                            nivel={row.item.nivel}
                            posicion={row.item.Posicion}
                            compact
                          />
                          {row.isProvisional && (
                            <span className="px-1.5 py-0.5 rounded bg-purple-100 text-purple-900 text-[10px] font-extrabold uppercase">
                              Provisoria
                            </span>
                          )}
                          {row.isOutOfNiche && row.expectedAisle && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-600 text-white text-[10px] font-extrabold">
                              Nicho de {row.expectedAisle}
                            </span>
                          )}
                          {row.fifoIssueType && (
                            <span className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-extrabold">
                              {getFifoViolationLabel(row.fifoIssueType)}
                            </span>
                          )}
                        </div>

                        <p className="text-xs sm:text-sm font-bold text-slate-900 truncate">
                          {row.item.Descripción}
                        </p>
                        <p className="text-[11px] text-slate-600">
                          <span className="font-mono">{row.item.Código}</span> ·{' '}
                          <span className="font-semibold text-slate-800">
                            {row.nicheLabel}
                          </span>{' '}
                          · Ingreso:{' '}
                          <span className="font-mono">
                            {row.item['Fecha de Ingreso'] || '—'}
                          </span>{' '}
                          · Stock:{' '}
                          <strong className="font-mono text-slate-900">
                            {row.item['Stock Actual'].toLocaleString('es-AR')} u.
                          </strong>
                        </p>
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          onJumpToPosition({
                            ubicacion: row.item.Ubicación,
                            posicion: row.item.Posicion,
                            codigo: row.item.Código,
                            recordId: row.item.id,
                          })
                        }
                        className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shrink-0 self-start sm:self-center"
                      >
                        Operar
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
