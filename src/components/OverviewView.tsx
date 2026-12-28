import React from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  Boxes,
  CheckCircle2,
  Layers,
  MapPin,
  ShieldAlert,
} from 'lucide-react';
import type { InventoryItem, PositionCatalogSlot } from '../types';
import type { AisleAuditReport } from '../utils/aisleAudit';
import type { Level2MuleroAlert } from '../utils/replenishmentSchedule';
import { getEffectiveNivel, getNivelDisplayInfo, normalizeText } from '../utils/warehouseRules';

interface OverviewViewProps {
  items: InventoryItem[];
  positions: PositionCatalogSlot[];
  audit: AisleAuditReport;
  loweringAlerts: Level2MuleroAlert[];
  onNavigate: (tab: string, aisleFilter?: string) => void;
}

export const OverviewView: React.FC<OverviewViewProps> = ({
  items,
  positions,
  audit,
  loweringAlerts,
  onNavigate,
}) => {
  const activeItems = items.filter((i) => i['Stock Actual'] > 0);
  const totalUnits = activeItems.reduce((acc, i) => acc + i['Stock Actual'], 0);
  const distinctSkus = new Set(activeItems.map((i) => i.Código.trim())).size;
  const activeAlertsCount = items.filter((i) => i.alertaActiva).length;
  const negativeCount = items.filter((i) => i['Stock Actual'] < 0).length;
  const pendingLowerings = loweringAlerts.filter((a) => !a.confirmada && !a.cancelada);

  const occupiedKeys = new Set(
    activeItems.map((i) => `${normalizeText(i.Ubicación)}||${normalizeText(i.Posicion)}`)
  );
  const freeCatalogCount = positions.filter(
    (s) => !occupiedKeys.has(`${normalizeText(s.ubicacion)}||${normalizeText(s.posicion)}`)
  ).length;
  const occupancyPct =
    positions.length > 0
      ? Math.min(100, Math.round(((positions.length - freeCatalogCount) / positions.length) * 100))
      : 0;

  // Level distribution
  const levelGroups = [
    { key: 0, label: 'Piso', tone: 'green' as const },
    { key: 1, label: 'Primer nivel', tone: '' as const },
    { key: 2, label: 'Segundo nivel', tone: 'orange' as const },
    { key: 3, label: 'Tercer nivel', tone: 'red' as const },
  ].map((grp) => {
    const groupItems = activeItems.filter((i) => {
      const eff = getEffectiveNivel(i.nivel, i.Posicion);
      return grp.key === 3 ? eff !== null && eff >= 3 : eff === grp.key;
    });
    const units = groupItems.reduce((a, b) => a + b['Stock Actual'], 0);
    const posCount = new Set(
      groupItems.map((i) => `${normalizeText(i.Ubicación)}||${normalizeText(i.Posicion)}`)
    ).size;
    return {
      ...grp,
      lines: groupItems.length,
      units,
      posCount,
      pct: activeItems.length > 0 ? Math.round((groupItems.length / activeItems.length) * 100) : 0,
    };
  });

  const priorityItems: Array<{
    severity: 'red' | 'orange' | 'blue';
    title: string;
    detail: string;
    tab: string;
  }> = [];

  if (audit.stats.oldInDepositoCount > 0 || audit.stats.oldInP811Count > 0) {
    priorityItems.push({
      severity: 'red',
      title: 'Desvíos FIFO entre zonas',
      detail: `${audit.stats.oldInDepositoCount} SKU(s) con lote más antiguo en Depósito y ${audit.stats.oldInP811Count} en Pasillos 8–11.`,
      tab: 'audit',
    });
  }
  if (audit.stats.invertedLevelCount > 0) {
    priorityItems.push({
      severity: 'red',
      title: 'Niveles invertidos en altura',
      detail: `${audit.stats.invertedLevelCount} SKU(s) tienen el lote más viejo en nivel 2/3 mientras un lote más nuevo está abajo.`,
      tab: 'audit',
    });
  }
  if (pendingLowerings.length > 0) {
    priorityItems.push({
      severity: 'orange',
      title: 'Bajadas de altura pendientes',
      detail: `${pendingLowerings.length} posición(es) en nivel 2/3 listas para bajar según agenda de reposición.`,
      tab: 'replenishment',
    });
  }
  if (negativeCount > 0 || activeAlertsCount > 0) {
    priorityItems.push({
      severity: 'orange',
      title: 'Control de alertas e inconsistencias',
      detail: `${activeAlertsCount} alerta(s) activa(s) de Depósito y ${negativeCount} fila(s) con stock negativo heredado.`,
      tab: 'alerts',
    });
  }
  if (audit.stats.outOfNicheP17Count > 0) {
    priorityItems.push({
      severity: 'blue',
      title: 'Consolidación de nichos P1–7',
      detail: `${audit.stats.outOfNicheP17Count} lote(s) fuera de su pasillo hogar (cohesión actual ${audit.stats.p17CohesionPct ?? 0}%).`,
      tab: 'audit',
    });
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Resumen del Depósito</h1>
          <p className="page-subtitle">
            Estado operativo en tiempo real de Picking_Altura_2.7 · Regla FEFO → FIFO activa
          </p>
        </div>
        <div className="toolbar-row">
          <button className="btn btn-secondary" onClick={() => onNavigate('agent')}>
            Preguntar al Asistente IA
          </button>
          <button className="btn btn-primary" onClick={() => onNavigate('putaway')}>
            Ingreso Inteligente
          </button>
        </div>
      </div>

      {/* Primary KPIs */}
      <div className="kpi-grid">
        <div className="kpi-card clickable" onClick={() => onNavigate('picking')}>
          <div className="kpi-label">
            <span>Stock Activo</span>
            <Boxes size={16} />
          </div>
          <div className="kpi-value">{totalUnits.toLocaleString('es-AR')}</div>
          <div className="kpi-meta tabular">
            {activeItems.length.toLocaleString('es-AR')} líneas ·{' '}
            {distinctSkus.toLocaleString('es-AR')} SKUs distintos
          </div>
        </div>

        <div className="kpi-card clickable" onClick={() => onNavigate('audit')}>
          <div className="kpi-label">
            <span>Ocupación Catálogo</span>
            <MapPin size={16} />
          </div>
          <div className="kpi-value">{occupancyPct}%</div>
          <div className="kpi-meta tabular">
            {freeCatalogCount.toLocaleString('es-AR')} posiciones libres de{' '}
            {positions.length.toLocaleString('es-AR')}
          </div>
        </div>

        <div className="kpi-card clickable" onClick={() => onNavigate('audit')}>
          <div className="kpi-label">
            <span>Cohesión Nichos P1–7</span>
            <Layers size={16} />
          </div>
          <div className="kpi-value">
            {audit.stats.p17CohesionPct !== null ? `${audit.stats.p17CohesionPct}%` : '—'}
          </div>
          <div className="kpi-meta tabular">
            {audit.fifoViolations.length} desvíos FIFO · {audit.stats.outOfNicheP17Count} fuera de
            nicho
          </div>
        </div>

        <div className="kpi-card clickable" onClick={() => onNavigate('replenishment')}>
          <div className="kpi-label">
            <span>Bajadas y Alertas</span>
            <ArrowDownToLine size={16} />
          </div>
          <div className="kpi-value">{pendingLowerings.length}</div>
          <div className="kpi-meta tabular">
            {pendingLowerings.length === 1 ? 'bajada pendiente' : 'bajadas pendientes'} ·{' '}
            {activeAlertsCount} {activeAlertsCount === 1 ? 'alerta Depósito' : 'alertas Depósito'}
          </div>
        </div>
      </div>

      {/* Levels + Priorities */}
      <div className="grid-2" style={{ marginBottom: 20 }}>
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Distribución por Nivel</h2>
              <p className="card-subtitle">Ocupación vertical de líneas activas en racks y techo</p>
            </div>
            <span className="pill pill-neutral tabular">
              {occupiedKeys.size.toLocaleString('es-AR')} pos. ocupadas
            </span>
          </div>
          <div className="card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {levelGroups.map((lvl) => {
              const info = getNivelDisplayInfo(lvl.key, '');
              return (
                <div key={lvl.key}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'baseline',
                      marginBottom: 6,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontWeight: 600 }}>{info.label}</span>
                      <span className="pill pill-neutral tabular">{lvl.posCount} pos.</span>
                    </div>
                    <div className="tabular" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      <strong style={{ color: 'var(--text-primary)' }}>
                        {lvl.lines.toLocaleString('es-AR')}
                      </strong>{' '}
                      líneas · {lvl.units.toLocaleString('es-AR')} u. ({lvl.pct}%)
                    </div>
                  </div>
                  <div className="progress-track">
                    <div
                      className={`progress-fill ${lvl.tone}`}
                      style={{ width: `${Math.max(lvl.pct, lvl.lines > 0 ? 2 : 0)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Atención Prioritaria</h2>
              <p className="card-subtitle">Hallazgos automáticos para mantener FEFO/FIFO y orden</p>
            </div>
            {priorityItems.length === 0 ? (
              <span className="pill pill-green">
                <CheckCircle2 size={13} /> Sin pendientes
              </span>
            ) : (
              <span className="pill pill-orange">{priorityItems.length} focos</span>
            )}
          </div>
          <div className="card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {priorityItems.map((p, idx) => (
              <button
                key={idx}
                onClick={() => onNavigate(p.tab)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '12px 14px',
                  borderRadius: 12,
                  border: '1px solid var(--border-hairline)',
                  background: 'var(--bg-surface-secondary)',
                  cursor: 'pointer',
                  textAlign: 'left',
                  fontFamily: 'inherit',
                  color: 'var(--text-primary)',
                }}
              >
                <div style={{ display: 'flex', gap: 11, alignItems: 'flex-start' }}>
                  <span
                    className={`pill pill-${p.severity}`}
                    style={{ padding: 6, borderRadius: 9, marginTop: 1 }}
                  >
                    {p.severity === 'red' ? <ShieldAlert size={15} /> : <AlertTriangle size={15} />}
                  </span>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13.5 }}>{p.title}</div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                      {p.detail}
                    </div>
                  </div>
                </div>
                <ArrowRight size={15} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Aisle Map */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title">Mapa de Pasillos y Depósito</h2>
            <p className="card-subtitle">
              Seleccioná cualquier pasillo para explorar sus posiciones y stock en orden FEFO/FIFO
            </p>
          </div>
          <span className="pill pill-blue tabular">{audit.aisleSummaries.length} sectores</span>
        </div>
        <div className="card-pad">
          <div className="grid-aisles">
            {audit.aisleSummaries.map((aisle) => {
              const occPct =
                aisle.totalCatalogPositions > 0
                  ? Math.min(
                      100,
                      Math.round(
                        ((aisle.totalCatalogPositions - aisle.emptyPositions) /
                          aisle.totalCatalogPositions) *
                          100
                      )
                    )
                  : 0;
              const barTone = occPct > 90 ? 'red' : occPct > 75 ? 'orange' : '';
              return (
                <button
                  key={aisle.ubicacion}
                  onClick={() => onNavigate('picking', aisle.ubicacion)}
                  style={{
                    border: '1px solid var(--border-hairline)',
                    background: 'var(--bg-surface)',
                    borderRadius: 14,
                    padding: 15,
                    textAlign: 'left',
                    cursor: 'pointer',
                    fontFamily: 'inherit',
                    color: 'var(--text-primary)',
                    boxShadow: 'var(--shadow-xs)',
                    transition: 'transform 0.16s ease, border-color 0.16s ease',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      marginBottom: 8,
                    }}
                  >
                    <span style={{ fontWeight: 700, fontSize: 14, letterSpacing: '-0.01em' }}>
                      {aisle.ubicacion}
                    </span>
                    {aisle.cohesionPct !== null ? (
                      <span
                        className={`pill ${
                          aisle.cohesionPct >= 80
                            ? 'pill-green'
                            : aisle.cohesionPct >= 60
                            ? 'pill-orange'
                            : 'pill-red'
                        } tabular`}
                      >
                        {aisle.cohesionPct}% nicho
                      </span>
                    ) : (
                      <span className="pill pill-neutral tabular">
                        {aisle.emptyPositions} libres
                      </span>
                    )}
                  </div>

                  <div className="progress-track" style={{ marginBottom: 10 }}>
                    <div className={`progress-fill ${barTone}`} style={{ width: `${occPct}%` }} />
                  </div>

                  <div
                    className="tabular"
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 12,
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <span>{aisle.activeLots} líneas</span>
                    <span>{aisle.totalUnits.toLocaleString('es-AR')} u.</span>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      marginTop: 6,
                      fontSize: 11.5,
                      color: 'var(--text-tertiary)',
                    }}
                  >
                    <span>
                      {aisle.occupiedPositions}/{aisle.totalCatalogPositions || '—'} pos.
                    </span>
                    {aisle.fifoIssuesCount > 0 && (
                      <span style={{ color: 'var(--accent-red)', fontWeight: 600 }}>
                        {aisle.fifoIssuesCount} FIFO
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};
