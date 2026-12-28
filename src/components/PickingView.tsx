import React, { useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Download,
  Edit3,
  Minus,
  Plus,
  Search,
  Sparkles,
} from 'lucide-react';
import type { InventoryItem } from '../types';
import { exportInventoryToCsv } from '../utils/csv';
import { compareFefoFifo, sortForPicking } from '../utils/fifo';
import { getEffectiveNivel, getNivelDisplayInfo, normalizeText } from '../utils/warehouseRules';

interface PickingViewProps {
  items: InventoryItem[];
  initialAisleFilter: string;
  globalQuery: string;
  onClearGlobalQuery: () => void;
  onOpenMovement: (
    mode: 'ingreso' | 'egreso' | 'fijar' | 'nueva' | 'editar' | 'mover',
    item?: InventoryItem
  ) => void;
}

const PAGE_SIZE = 50;

export const PickingView: React.FC<PickingViewProps> = ({
  items,
  initialAisleFilter,
  globalQuery,
  onClearGlobalQuery,
  onOpenMovement,
}) => {
  const [localQuery, setLocalQuery] = useState('');
  const [aisleFilter, setAisleFilter] = useState(initialAisleFilter || 'TODAS');
  const [levelFilter, setLevelFilter] = useState<'ALL' | '0' | '1' | '2' | '3'>('ALL');
  const [stockFilter, setStockFilter] = useState<'POSITIVE' | 'ALL' | 'ZERO_NEG'>('POSITIVE');
  const [page, setPage] = useState(1);

  React.useEffect(() => {
    if (initialAisleFilter) {
      setAisleFilter(initialAisleFilter);
      setPage(1);
    }
  }, [initialAisleFilter]);

  const effectiveQuery = (localQuery || globalQuery).trim();

  const aisles = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.Ubicación && item.Ubicación !== '#N/A') {
        set.add(item.Ubicación.trim().toUpperCase());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
  }, [items]);

  const filtered = useMemo(() => {
    const tokens = normalizeText(effectiveQuery).split(/\s+/).filter(Boolean);
    return items
      .filter((item) => {
        if (stockFilter === 'POSITIVE' && item['Stock Actual'] <= 0) return false;
        if (stockFilter === 'ZERO_NEG' && item['Stock Actual'] > 0) return false;
        if (
          aisleFilter !== 'TODAS' &&
          normalizeText(item.Ubicación) !== normalizeText(aisleFilter)
        ) {
          return false;
        }
        if (levelFilter !== 'ALL') {
          const eff = getEffectiveNivel(item.nivel, item.Posicion);
          if (levelFilter === '3') {
            if (eff === null || eff < 3) return false;
          } else if (eff !== Number(levelFilter)) {
            return false;
          }
        }
        if (tokens.length > 0) {
          const hay = normalizeText(
            `${item.Código} ${item.Descripción} ${item.Ubicación} ${item.Posicion} ${item.MARCA ?? ''} ${item.SUBMARCA ?? ''} ${item.RUBRO ?? ''}`
          );
          if (!tokens.every((t) => hay.includes(t))) return false;
        }
        return true;
      })
      .sort(compareFefoFifo);
  }, [items, effectiveQuery, aisleFilter, levelFilter, stockFilter]);

  // If query narrows to a product or barcode, show Priority FEFO/FIFO card
  const priorityPicking = useMemo(() => {
    if (!effectiveQuery) return null;
    const withStock = sortForPicking(filtered, true);
    if (withStock.length === 0) return null;
    return {
      first: withStock[0],
      backups: withStock.slice(1, 4),
      totalUnits: withStock.reduce((acc, i) => acc + i['Stock Actual'], 0),
      count: withStock.length,
    };
  }, [effectiveQuery, filtered]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);
  const totalFilteredUnits = useMemo(
    () => filtered.reduce((acc, i) => acc + i['Stock Actual'], 0),
    [filtered]
  );

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Picking & Inventario</h1>
          <p className="page-subtitle">
            Orden automático FEFO → FIFO · Prevención de stock negativo y alertas de Depósito
          </p>
        </div>
        <div className="toolbar-row">
          <button
            className="btn btn-secondary"
            onClick={() => exportInventoryToCsv(filtered)}
            title="Exportar vista filtrada a CSV"
          >
            <Download size={15} /> Exportar CSV
          </button>
          <button className="btn btn-secondary" onClick={() => onOpenMovement('mover')}>
            <ArrowLeftRight size={15} /> Mover Posición
          </button>
          <button className="btn btn-primary" onClick={() => onOpenMovement('nueva')}>
            <Plus size={16} /> Nueva Posición
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <div className="toolbar-row" style={{ justifyContent: 'space-between' }}>
          <div style={{ position: 'relative', flex: '1 1 280px', maxWidth: 420 }}>
            <Search
              size={15}
              style={{
                position: 'absolute',
                left: 12,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-tertiary)',
              }}
            />
            <input
              className="input"
              style={{ paddingLeft: 36 }}
              placeholder="Buscar por código de barras, producto, marca o posición..."
              value={localQuery || globalQuery}
              onChange={(e) => {
                if (globalQuery) onClearGlobalQuery();
                setLocalQuery(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <div className="toolbar-row">
            <select
              className="select"
              style={{ width: 170 }}
              value={aisleFilter}
              onChange={(e) => {
                setAisleFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="TODAS">Todos los pasillos</option>
              {aisles.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>

            <div className="segmented" role="tablist" aria-label="Nivel">
              {[
                { id: 'ALL', label: 'Todos' },
                { id: '0', label: 'Piso' },
                { id: '1', label: '1°' },
                { id: '2', label: '2°' },
                { id: '3', label: '3°' },
              ].map((opt) => (
                <button
                  key={opt.id}
                  className={levelFilter === opt.id ? 'active' : ''}
                  onClick={() => {
                    setLevelFilter(opt.id as typeof levelFilter);
                    setPage(1);
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="segmented" role="tablist" aria-label="Stock">
              {[
                { id: 'POSITIVE', label: 'Con stock' },
                { id: 'ALL', label: 'Todo' },
                { id: 'ZERO_NEG', label: '0 / Neg' },
              ].map((opt) => (
                <button
                  key={opt.id}
                  className={stockFilter === opt.id ? 'active' : ''}
                  onClick={() => {
                    setStockFilter(opt.id as typeof stockFilter);
                    setPage(1);
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Priority FEFO/FIFO Card when searching */}
      {priorityPicking && (
        <div
          className="card card-pad"
          style={{
            marginBottom: 16,
            borderColor: 'rgba(52, 199, 89, 0.35)',
            background:
              'linear-gradient(135deg, var(--bg-surface) 0%, var(--accent-green-soft) 100%)',
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 14,
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <span className="pill pill-green">
                  <Sparkles size={12} /> Prioridad #1 de Extracción (FEFO → FIFO)
                </span>
                <span className="pill pill-neutral tabular">
                  {priorityPicking.count} pos. con stock ·{' '}
                  {priorityPicking.totalUnits.toLocaleString('es-AR')} u. totales
                </span>
              </div>
              <div style={{ fontSize: 18, fontWeight: 700, letterSpacing: '-0.02em' }}>
                {priorityPicking.first.Ubicación} ·{' '}
                <span className="mono">{priorityPicking.first.Posicion}</span>{' '}
                <span style={{ fontWeight: 500, color: 'var(--text-secondary)', fontSize: 14 }}>
                  ({getNivelDisplayInfo(priorityPicking.first.nivel, priorityPicking.first.Posicion).label})
                </span>
              </div>
              <div style={{ fontSize: 13.5, color: 'var(--text-secondary)', marginTop: 3 }}>
                {priorityPicking.first.Descripción} · Código{' '}
                <span className="mono">{priorityPicking.first.Código}</span> · Ingreso{' '}
                <span className="tabular">{priorityPicking.first['Fecha de Ingreso']}</span>
              </div>
            </div>

            <div className="toolbar-row">
              <div style={{ textAlign: 'right', marginRight: 8 }}>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontWeight: 600 }}>
                  DISPONIBLE
                </div>
                <div className="tabular" style={{ fontSize: 24, fontWeight: 700 }}>
                  {priorityPicking.first['Stock Actual'].toLocaleString('es-AR')} u.
                </div>
              </div>
              <button
                className="btn btn-primary"
                onClick={() => onOpenMovement('egreso', priorityPicking.first)}
              >
                <Minus size={15} /> Retirar de acá
              </button>
            </div>
          </div>

          {priorityPicking.backups.length > 0 && (
            <div
              style={{
                marginTop: 12,
                paddingTop: 10,
                borderTop: '1px solid var(--border-hairline)',
                display: 'flex',
                gap: 8,
                flexWrap: 'wrap',
                alignItems: 'center',
                fontSize: 12.5,
              }}
            >
              <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>Respaldos:</span>
              {priorityPicking.backups.map((b) => (
                <span key={b.id} className="pill pill-neutral tabular">
                  {b.Ubicación} · {b.Posicion} ({b['Stock Actual'].toLocaleString('es-AR')} u.)
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Results Table */}
      <div className="card">
        <div className="card-header">
          <div>
            <h2 className="card-title tabular">
              {filtered.length.toLocaleString('es-AR')} registros encontrados
            </h2>
            <p className="card-subtitle tabular">
              Stock acumulado en vista: {totalFilteredUnits.toLocaleString('es-AR')} unidades
            </p>
          </div>
          <div className="toolbar-row" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
            <span className="tabular">
              Página {safePage} de {totalPages}
            </span>
            <button
              className="btn btn-secondary btn-sm"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              Anterior
            </button>
            <button
              className="btn btn-secondary btn-sm"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              Siguiente
            </button>
          </div>
        </div>

        <div className="table-wrap">
          <table className="apple-table">
            <thead>
              <tr>
                <th>Ubicación / Pos.</th>
                <th>Nivel</th>
                <th>Producto / Código</th>
                <th>Rubro / Marca</th>
                <th>Ingreso</th>
                <th style={{ textAlign: 'right' }}>Stock</th>
                <th style={{ textAlign: 'right' }}>Acciones</th>
              </tr>
            </thead>
            <tbody>
              {pageItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    style={{ textAlign: 'center', padding: 40, color: 'var(--text-secondary)' }}
                  >
                    No se encontraron registros para los filtros aplicados.
                  </td>
                </tr>
              ) : (
                pageItems.map((item) => {
                  const nivInfo = getNivelDisplayInfo(item.nivel, item.Posicion);
                  const bultos =
                    item.unidadesPorBulto && item.unidadesPorBulto > 0 && item['Stock Actual'] > 0
                      ? (item['Stock Actual'] / item.unidadesPorBulto).toFixed(1).replace(/\.0$/, '')
                      : null;

                  return (
                    <tr key={item.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{item.Ubicación}</div>
                        <div
                          className="mono"
                          style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}
                        >
                          {item.Posicion}
                        </div>
                      </td>
                      <td>
                        <span className={`pill pill-${nivInfo.tone}`}>{nivInfo.shortLabel}</span>
                      </td>
                      <td style={{ maxWidth: 250 }}>
                        <div
                          style={{
                            fontWeight: 500,
                            lineHeight: 1.3,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {item.Descripción}
                        </div>
                        <div
                          style={{
                            display: 'flex',
                            gap: 8,
                            alignItems: 'center',
                            marginTop: 3,
                          }}
                        >
                          <span
                            className="mono"
                            style={{ fontSize: 12, color: 'var(--text-tertiary)' }}
                          >
                            {item.Código}
                          </span>
                          {item.alertaActiva && (
                            <span className="pill pill-red" title={item.alertaMotivo}>
                              Alerta
                            </span>
                          )}
                        </div>
                      </td>
                      <td style={{ maxWidth: 145 }}>
                        <div
                          style={{
                            fontSize: 12.5,
                            fontWeight: 500,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {item.MARCA || item.SUBMARCA || '—'}
                        </div>
                        <div
                          style={{
                            fontSize: 11.5,
                            color: 'var(--text-tertiary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {item.RUBRO || ''}
                        </div>
                      </td>
                      <td className="tabular" style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}>
                        <div>{item['Fecha de Ingreso'] || '—'}</div>
                        {item['Fecha de Vencimiento'] && (
                          <div style={{ fontSize: 11.5, color: 'var(--accent-orange)' }}>
                            Vto: {item['Fecha de Vencimiento']}
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div
                          className="tabular"
                          style={{
                            fontWeight: 700,
                            fontSize: 15,
                            color:
                              item['Stock Actual'] < 0
                                ? 'var(--accent-red)'
                                : item['Stock Actual'] === 0
                                ? 'var(--text-tertiary)'
                                : 'var(--text-primary)',
                          }}
                        >
                          {item['Stock Actual'].toLocaleString('es-AR')}
                        </div>
                        {bultos && (
                          <div
                            className="tabular"
                            style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}
                          >
                            {bultos} bto × {item.unidadesPorBulto}
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div
                          style={{
                            display: 'inline-flex',
                            gap: 6,
                            justifyContent: 'flex-end',
                          }}
                        >
                          <button
                            className="btn btn-tinted btn-sm"
                            onClick={() => onOpenMovement('egreso', item)}
                            disabled={item['Stock Actual'] <= 0}
                            title="Registrar egreso"
                          >
                            <Minus size={13} /> Egreso
                          </button>
                          <button
                            className="btn btn-green-soft btn-sm"
                            onClick={() => onOpenMovement('ingreso', item)}
                            title="Ingresar nuevo lote"
                          >
                            <Plus size={13} /> Lote
                          </button>
                          <button
                            className="btn btn-ghost btn-sm"
                            onClick={() => onOpenMovement('editar', item)}
                            title="Editar fila"
                          >
                            <Edit3 size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
