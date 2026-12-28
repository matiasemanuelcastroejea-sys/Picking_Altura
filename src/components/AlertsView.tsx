import React, { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, Edit3, ShieldAlert } from 'lucide-react';
import type { InventoryItem } from '../types';
import { parseISODateToEpoch } from '../utils/fifo';
import { isDepositoWithdrawalAlert } from '../utils/warehouseRules';

interface AlertsViewProps {
  items: InventoryItem[];
  onResolveAlert: (item: InventoryItem) => Promise<void>;
  onEditItem: (item: InventoryItem) => void;
}

export const AlertsView: React.FC<AlertsViewProps> = ({
  items,
  onResolveAlert,
  onEditItem,
}) => {
  const [tab, setTab] = useState<'deposito' | 'negativos' | 'rotacion'>('deposito');

  const activeAlerts = useMemo(() => items.filter((i) => i.alertaActiva), [items]);
  const negativeItems = useMemo(
    () => items.filter((i) => i['Stock Actual'] < 0).sort((a, b) => a['Stock Actual'] - b['Stock Actual']),
    [items]
  );

  const stagnantItems = useMemo(() => {
    const nowMs = Date.now();
    return items
      .filter((i) => i['Stock Actual'] > 0)
      .map((item) => {
        const refMs =
          parseISODateToEpoch((item['Última Actualizacion'] || '').slice(0, 10)) ??
          parseISODateToEpoch((item['Fecha de Ingreso'] || '').slice(0, 10));
        const days = refMs ? Math.max(0, Math.floor((nowMs - refMs) / 86400000)) : null;
        return { item, days };
      })
      .filter((e): e is { item: InventoryItem; days: number } => e.days !== null && e.days >= 30)
      .sort((a, b) => b.days - a.days);
  }, [items]);

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Alertas & Control</h1>
          <p className="page-subtitle">
            Retiros de Depósito, stocks negativos heredados de la planilla y mercadería sin rotación
          </p>
        </div>

        <div className="segmented">
          <button className={tab === 'deposito' ? 'active' : ''} onClick={() => setTab('deposito')}>
            Alertas Activas ({activeAlerts.length})
          </button>
          <button
            className={tab === 'negativos' ? 'active' : ''}
            onClick={() => setTab('negativos')}
          >
            Negativos ({negativeItems.length})
          </button>
          <button className={tab === 'rotacion' ? 'active' : ''} onClick={() => setTab('rotacion')}>
            Sin Rotación 30d+ ({stagnantItems.length})
          </button>
        </div>
      </div>

      {tab === 'deposito' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Alertas Activas en Base de Datos</h2>
              <p className="card-subtitle">
                Cada egreso en DEPOSITO genera trazabilidad automática para control
              </p>
            </div>
            <ShieldAlert size={18} style={{ color: 'var(--accent-red)' }} />
          </div>
          <div className="card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {activeAlerts.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 36, color: 'var(--text-secondary)' }}>
                <CheckCircle2 size={28} style={{ color: 'var(--accent-green)' }} />
                <div style={{ fontWeight: 600, marginTop: 8, color: 'var(--text-primary)' }}>
                  Todo en orden
                </div>
                <div style={{ fontSize: 13 }}>No hay alertas activas pendientes de revisión.</div>
              </div>
            ) : (
              activeAlerts.map((item) => (
                <div
                  key={item.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 14,
                    flexWrap: 'wrap',
                    padding: 16,
                    borderRadius: 14,
                    border: '1px solid rgba(255, 59, 48, 0.22)',
                    background: 'var(--accent-red-soft)',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                      <span className="pill pill-red">
                        {isDepositoWithdrawalAlert(item) ? 'Retiro de Depósito' : 'Inconsistencia'}
                      </span>
                      <span className="tabular" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        {item.alertaFecha || item['Última Actualizacion']}
                      </span>
                    </div>
                    <div style={{ fontWeight: 700, fontSize: 15 }}>
                      {item.Ubicación} · <span className="mono">{item.Posicion}</span> —{' '}
                      {item.Descripción}
                    </div>
                    <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 3 }}>
                      {item.alertaMotivo || 'Alerta activa'} · Stock actual:{' '}
                      <strong className="tabular">{item['Stock Actual'].toLocaleString('es-AR')} u.</strong>
                    </div>
                  </div>
                  <div className="toolbar-row">
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={() => onEditItem(item)}
                    >
                      <Edit3 size={13} /> Ajustar
                    </button>
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={() => onResolveAlert(item)}
                    >
                      <CheckCircle2 size={14} /> Marcar Revisada
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {tab === 'negativos' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Inconsistencias de Stock Negativo</h2>
              <p className="card-subtitle">
                Registros heredados con Stock Actual &lt; 0 en Picking_Altura_2.7 (la app bloquea
                nuevos negativos)
              </p>
            </div>
            <AlertTriangle size={18} style={{ color: 'var(--accent-orange)' }} />
          </div>
          <div className="table-wrap">
            <table className="apple-table">
              <thead>
                <tr>
                  <th>Ubicación / Posición</th>
                  <th>Producto</th>
                  <th>Última Actualización</th>
                  <th style={{ textAlign: 'right' }}>Stock Negativo</th>
                  <th style={{ textAlign: 'right' }}>Corregir</th>
                </tr>
              </thead>
              <tbody>
                {negativeItems.slice(0, 80).map((item) => (
                  <tr key={item.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{item.Ubicación}</div>
                      <div className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                        {item.Posicion}
                      </div>
                    </td>
                    <td style={{ maxWidth: 340 }}>
                      <div style={{ fontWeight: 500 }}>{item.Descripción}</div>
                      <div className="mono" style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                        {item.Código}
                      </div>
                    </td>
                    <td className="tabular" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {item['Última Actualizacion'] || '—'}
                    </td>
                    <td
                      className="tabular"
                      style={{ textAlign: 'right', fontWeight: 700, color: 'var(--accent-red)' }}
                    >
                      {item['Stock Actual'].toLocaleString('es-AR')}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        className="btn btn-tinted btn-sm"
                        onClick={() => onEditItem(item)}
                      >
                        <Edit3 size={13} /> Fijar Stock
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'rotacion' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Lotes sin Movimiento (30+ días)</h2>
              <p className="card-subtitle">
                Candidatos a subir a niveles superiores para liberar posiciones de Piso y 1° nivel
              </p>
            </div>
            <Clock size={18} style={{ color: 'var(--text-secondary)' }} />
          </div>
          <div className="table-wrap">
            <table className="apple-table">
              <thead>
                <tr>
                  <th>Ubicación</th>
                  <th>Producto</th>
                  <th>Última Actividad</th>
                  <th style={{ textAlign: 'right' }}>Días sin mov.</th>
                  <th style={{ textAlign: 'right' }}>Stock</th>
                </tr>
              </thead>
              <tbody>
                {stagnantItems.slice(0, 60).map(({ item, days }) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.Ubicación}</strong> ·{' '}
                      <span className="mono">{item.Posicion}</span>
                    </td>
                    <td style={{ maxWidth: 340 }}>
                      <div style={{ fontWeight: 500 }}>{item.Descripción}</div>
                      <div className="mono" style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                        {item.Código}
                      </div>
                    </td>
                    <td className="tabular" style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {(item['Última Actualizacion'] || item['Fecha de Ingreso']).slice(0, 10)}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <span className="pill pill-orange tabular">{days} días</span>
                    </td>
                    <td className="tabular" style={{ textAlign: 'right', fontWeight: 700 }}>
                      {item['Stock Actual'].toLocaleString('es-AR')} u.
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
