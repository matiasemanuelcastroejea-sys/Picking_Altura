import React, { useMemo, useState } from 'react';
import { ArrowRight, CheckCircle2, Layers, MapPin } from 'lucide-react';
import type { InventoryItem, PositionCatalogSlot } from '../types';
import { type AisleAuditReport, getFifoViolationLabel } from '../utils/aisleAudit';
import { getNivelDisplayInfo, normalizeText } from '../utils/warehouseRules';

interface AuditViewProps {
  items: InventoryItem[];
  positions: PositionCatalogSlot[];
  audit: AisleAuditReport;
  onMoveFromAudit: (item: InventoryItem) => void;
}

export const AuditView: React.FC<AuditViewProps> = ({
  items,
  positions,
  audit,
  onMoveFromAudit,
}) => {
  const [tab, setTab] = useState<'fifo' | 'nichos' | 'dispersos' | 'libres'>('fifo');
  const [freeAisleFilter, setFreeAisleFilter] = useState('TODAS');

  const freeSlots = useMemo(() => {
    const occupied = new Set(
      items
        .filter((i) => i['Stock Actual'] > 0)
        .map((i) => `${normalizeText(i.Ubicación)}||${normalizeText(i.Posicion)}`)
    );
    return positions.filter((s) => {
      const key = `${normalizeText(s.ubicacion)}||${normalizeText(s.posicion)}`;
      if (occupied.has(key)) return false;
      if (
        freeAisleFilter !== 'TODAS' &&
        normalizeText(s.ubicacion) !== normalizeText(freeAisleFilter)
      ) {
        return false;
      }
      return true;
    });
  }, [items, positions, freeAisleFilter]);

  const aisles = useMemo(() => {
    const set = new Set(positions.map((p) => p.ubicacion.trim().toUpperCase()));
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
  }, [positions]);

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Auditoría de Pasillos & FIFO</h1>
          <p className="page-subtitle">
            Control automático de rotación FIFO, cohesión de nichos (Rubro + Marca) y capacidad real
          </p>
        </div>

        <div className="segmented">
          <button className={tab === 'fifo' ? 'active' : ''} onClick={() => setTab('fifo')}>
            Desvíos FIFO ({audit.fifoViolations.length})
          </button>
          <button className={tab === 'nichos' ? 'active' : ''} onClick={() => setTab('nichos')}>
            Fuera de Nicho ({audit.outOfNicheViolations.length})
          </button>
          <button
            className={tab === 'dispersos' ? 'active' : ''}
            onClick={() => setTab('dispersos')}
          >
            Dispersos P8–11 ({audit.scatteredP811Violations.length})
          </button>
          <button className={tab === 'libres' ? 'active' : ''} onClick={() => setTab('libres')}>
            Posiciones Libres ({freeSlots.length})
          </button>
        </div>
      </div>

      {/* Summary KPI strip */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Más viejo en Depósito</div>
          <div className="kpi-value" style={{ color: 'var(--accent-red)' }}>
            {audit.stats.oldInDepositoCount}
          </div>
          <div className="kpi-meta">SKUs con lote nuevo en P1–7</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Niveles invertidos</div>
          <div className="kpi-value" style={{ color: 'var(--accent-orange)' }}>
            {audit.stats.invertedLevelCount}
          </div>
          <div className="kpi-meta">Lote antiguo en Nivel 2 o 3</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Cohesión Pasillos 1–7</div>
          <div className="kpi-value" style={{ color: 'var(--accent-green)' }}>
            {audit.stats.p17CohesionPct !== null ? `${audit.stats.p17CohesionPct}%` : '—'}
          </div>
          <div className="kpi-meta">{audit.stats.outOfNicheP17Count} lotes fuera de hogar</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Posiciones Libres</div>
          <div className="kpi-value">{freeSlots.length}</div>
          <div className="kpi-meta">sobre {positions.length} del catálogo</div>
        </div>
      </div>

      {tab === 'fifo' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Desvíos FIFO Detectados</h2>
              <p className="card-subtitle">
                Ordenados por severidad y diferencia de días entre el lote más antiguo y el de referencia
              </p>
            </div>
          </div>
          <div className="table-wrap">
            <table className="apple-table">
              <thead>
                <tr>
                  <th>Tipo</th>
                  <th>Producto</th>
                  <th>Lote más antiguo</th>
                  <th>Referencia más nueva</th>
                  <th>Recomendación</th>
                </tr>
              </thead>
              <tbody>
                {audit.fifoViolations.slice(0, 60).map((v) => (
                  <tr key={v.id}>
                    <td>
                      <span
                        className={`pill ${v.severity === 'ALTA' ? 'pill-red' : 'pill-orange'}`}
                      >
                        {getFifoViolationLabel(v.type)}
                      </span>
                      {v.daysDifference > 0 && (
                        <div
                          className="tabular"
                          style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 4 }}
                        >
                          +{v.daysDifference} días de diferencia
                        </div>
                      )}
                    </td>
                    <td style={{ maxWidth: 260 }}>
                      <div style={{ fontWeight: 600 }}>{v.descripcion}</div>
                      <div className="mono" style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                        {v.codigo}
                      </div>
                    </td>
                    <td>
                      <div style={{ fontWeight: 600 }}>
                        {v.oldestLot.Ubicación} ·{' '}
                        <span className="mono">{v.oldestLot.Posicion}</span>
                      </div>
                      <div className="tabular" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        Ing. {v.oldestLot['Fecha de Ingreso']} ·{' '}
                        {v.oldestLot['Stock Actual'].toLocaleString('es-AR')} u.
                      </div>
                    </td>
                    <td>
                      {v.newerLot ? (
                        <>
                          <div style={{ fontWeight: 500 }}>
                            {v.newerLot.Ubicación} ·{' '}
                            <span className="mono">{v.newerLot.Posicion}</span>
                          </div>
                          <div
                            className="tabular"
                            style={{ fontSize: 12, color: 'var(--text-secondary)' }}
                          >
                            Ing. {v.newerLot['Fecha de Ingreso']} ·{' '}
                            {v.newerLot['Stock Actual'].toLocaleString('es-AR')} u.
                          </div>
                        </>
                      ) : (
                        <span style={{ color: 'var(--text-tertiary)' }}>Solo en Depósito</span>
                      )}
                    </td>
                    <td style={{ maxWidth: 280, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {v.recommendation}
                    </td>
                  </tr>
                ))}
                {audit.fifoViolations.length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: 40 }}>
                      <CheckCircle2 size={24} style={{ color: 'var(--accent-green)' }} />
                      <div style={{ marginTop: 6, fontWeight: 600 }}>Sin desvíos FIFO</div>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'nichos' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Mercadería Fuera de Nicho (Pasillos 1–7)</h2>
              <p className="card-subtitle">
                Lotes ubicados fuera del pasillo hogar de su Rubro + Marca
              </p>
            </div>
          </div>
          <div className="table-wrap">
            <table className="apple-table">
              <thead>
                <tr>
                  <th>Producto</th>
                  <th>Nicho (Rubro · Marca)</th>
                  <th>Ubicación Actual</th>
                  <th>Pasillo Hogar</th>
                  <th style={{ textAlign: 'right' }}>Stock</th>
                  <th style={{ textAlign: 'right' }}>Acción</th>
                </tr>
              </thead>
              <tbody>
                {audit.outOfNicheViolations.slice(0, 60).map((v) => (
                  <tr key={v.item.id}>
                    <td style={{ maxWidth: 300 }}>
                      <div style={{ fontWeight: 600 }}>{v.item.Descripción}</div>
                      <div className="mono" style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                        {v.item.Código}
                      </div>
                    </td>
                    <td>
                      <span className="pill pill-teal">
                        <Layers size={12} /> {v.nicheLabel}
                      </span>
                    </td>
                    <td>
                      <strong>{v.currentAisle}</strong> ·{' '}
                      <span className="mono">{v.item.Posicion}</span>
                    </td>
                    <td>
                      <span className="pill pill-blue">
                        <ArrowRight size={12} /> {v.expectedAisle}
                      </span>
                    </td>
                    <td className="tabular" style={{ textAlign: 'right', fontWeight: 600 }}>
                      {v.item['Stock Actual'].toLocaleString('es-AR')} u.
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        className="btn btn-tinted btn-sm"
                        onClick={() => onMoveFromAudit(v.item)}
                      >
                        Reubicar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'dispersos' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Nichos Dispersos en Pasillos 8–11</h2>
              <p className="card-subtitle">
                Rubros y marcas repartidos en más de un pasillo de respaldo
              </p>
            </div>
          </div>
          <div className="card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {audit.scatteredP811Violations.map((v) => (
              <div
                key={v.nicheKey}
                style={{
                  padding: 15,
                  borderRadius: 14,
                  border: '1px solid var(--border-hairline)',
                  background: 'var(--bg-surface-secondary)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 8,
                  }}
                >
                  <div style={{ fontWeight: 700 }}>{v.nicheLabel}</div>
                  <span className="pill pill-blue">Dominante: {v.dominantAisle}</span>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                  {v.aisles.map((a) => (
                    <span key={a.aisle} className="pill pill-neutral tabular">
                      {a.aisle}: {a.lots} lotes ({a.units.toLocaleString('es-AR')} u.)
                    </span>
                  ))}
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 6 }}>
                  {v.recommendation}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'libres' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Posiciones Libres del Catálogo</h2>
              <p className="card-subtitle">
                Slots vacíos en hoja Posiciones sin stock activo en Base de Datos
              </p>
            </div>
            <select
              className="select"
              style={{ width: 180 }}
              value={freeAisleFilter}
              onChange={(e) => setFreeAisleFilter(e.target.value)}
            >
              <option value="TODAS">Todos los pasillos</option>
              {aisles.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </div>
          <div className="card-pad">
            <div className="grid-aisles">
              {freeSlots.slice(0, 80).map((slot) => {
                const niv = getNivelDisplayInfo(slot.nivel, slot.posicion);
                return (
                  <div
                    key={`${slot.ubicacion}-${slot.posicion}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '11px 14px',
                      borderRadius: 12,
                      border: '1px solid var(--border-hairline)',
                      background: 'var(--bg-surface-secondary)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <MapPin size={14} style={{ color: 'var(--accent-blue)' }} />
                      <div>
                        <div className="mono" style={{ fontWeight: 700, fontSize: 14 }}>
                          {slot.posicion}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                          {slot.ubicacion}
                        </div>
                      </div>
                    </div>
                    <span className={`pill pill-${niv.tone}`}>{niv.shortLabel}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
