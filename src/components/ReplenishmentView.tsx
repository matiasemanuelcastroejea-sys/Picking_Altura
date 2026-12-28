import React, { useState } from 'react';
import {
  ArrowDownToLine,
  CalendarClock,
  Check,
  History,
  Plus,
  X,
} from 'lucide-react';
import type {
  BajadaLogEntry,
  ExternalReplenisherRule,
  ScheduledReplenishment,
} from '../types';
import type { Level2MuleroAlert } from '../utils/replenishmentSchedule';
import { formatDateISO } from '../utils/fifo';
import { getNivelDisplayInfo } from '../utils/warehouseRules';

interface ReplenishmentViewProps {
  alerts: Level2MuleroAlert[];
  scheduled: ScheduledReplenishment[];
  externalRules: ExternalReplenisherRule[];
  bajadasLog: BajadaLogEntry[];
  onConfirmBajada: (alert: Level2MuleroAlert) => Promise<void>;
  onCancelBajada: (alert: Level2MuleroAlert) => Promise<void>;
  onCreateSchedule: (schedule: Omit<ScheduledReplenishment, 'id' | 'creadaEn'>) => void;
}

const WEEKDAY_LABELS: Record<number, string> = {
  1: 'Lun',
  2: 'Mar',
  3: 'Mié',
  4: 'Jue',
  5: 'Vie',
  6: 'Sáb',
  7: 'Dom',
};

export const ReplenishmentView: React.FC<ReplenishmentViewProps> = ({
  alerts,
  scheduled,
  externalRules,
  bajadasLog,
  onConfirmBajada,
  onCancelBajada,
  onCreateSchedule,
}) => {
  const [tab, setTab] = useState<'pendientes' | 'agenda' | 'historial'>('pendientes');
  const [showNewForm, setShowNewForm] = useState(false);

  const [fecha, setFecha] = useState(formatDateISO());
  const [turno, setTurno] = useState<'MANANA' | 'TARDE'>('MANANA');
  const [tipoRepositor, setTipoRepositor] = useState<'INTERNO' | 'EXTERNO'>('INTERNO');
  const [responsable, setResponsable] = useState('');
  const [marca, setMarca] = useState('');
  const [submarca, setSubmarca] = useState('');
  const [rubro, setRubro] = useState('');
  const [urgente, setUrgente] = useState(false);
  const [notas, setNotas] = useState('');

  const pendingAlerts = alerts.filter((a) => !a.confirmada && !a.cancelada);
  const confirmedCount = alerts.filter((a) => a.confirmada).length;

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!responsable.trim() && !marca.trim() && !submarca.trim() && !rubro.trim()) return;
    onCreateSchedule({
      fechaProgramada: fecha,
      turno,
      tipoRepositor,
      responsable: responsable.trim() || 'Equipo Reposición',
      marca: marca.trim().toUpperCase(),
      submarca: submarca.trim().toUpperCase(),
      rubro: rubro.trim().toUpperCase(),
      subRubro: '',
      soloEnFalta: false,
      codigosEspecificos: [],
      estado: 'PROGRAMADA',
      urgente,
      bajadasConfirmadas: [],
      bajadasCanceladas: [],
      notas: notas.trim(),
    });
    setShowNewForm(false);
    setResponsable('');
    setMarca('');
    setSubmarca('');
    setRubro('');
    setNotas('');
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Reposición & Bajadas de Altura</h1>
          <p className="page-subtitle">
            Sincronizado con hojas Reposicion_Programada y Registro_Bajadas
          </p>
        </div>
        <div className="toolbar-row">
          <div className="segmented">
            <button
              className={tab === 'pendientes' ? 'active' : ''}
              onClick={() => setTab('pendientes')}
            >
              Pendientes ({pendingAlerts.length})
            </button>
            <button className={tab === 'agenda' ? 'active' : ''} onClick={() => setTab('agenda')}>
              Agenda ({scheduled.length + externalRules.length})
            </button>
            <button
              className={tab === 'historial' ? 'active' : ''}
              onClick={() => setTab('historial')}
            >
              Historial ({bajadasLog.length})
            </button>
          </div>
          <button className="btn btn-primary" onClick={() => setShowNewForm((v) => !v)}>
            <Plus size={15} /> Agendar Reposición
          </button>
        </div>
      </div>

      {showNewForm && (
        <form className="card card-pad" style={{ marginBottom: 18 }} onSubmit={handleCreate}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 14,
            }}
          >
            <h2 className="card-title">Nueva Reposición Programada</h2>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setShowNewForm(false)}
            >
              <X size={15} />
            </button>
          </div>
          <div className="grid-3" style={{ marginBottom: 12 }}>
            <div>
              <label className="field-label">Fecha Programada</label>
              <input
                type="date"
                className="input"
                value={fecha}
                onChange={(e) => setFecha(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Turno</label>
              <select
                className="select"
                value={turno}
                onChange={(e) => setTurno(e.target.value as 'MANANA' | 'TARDE')}
              >
                <option value="MANANA">Turno Mañana</option>
                <option value="TARDE">Turno Tarde</option>
              </select>
            </div>
            <div>
              <label className="field-label">Tipo Repositor</label>
              <select
                className="select"
                value={tipoRepositor}
                onChange={(e) => setTipoRepositor(e.target.value as 'INTERNO' | 'EXTERNO')}
              >
                <option value="INTERNO">Interno</option>
                <option value="EXTERNO">Externo</option>
              </select>
            </div>
          </div>
          <div className="grid-3" style={{ marginBottom: 12 }}>
            <div>
              <label className="field-label">Responsable</label>
              <input
                className="input"
                placeholder="Ej: Gustavo / LOREAL"
                value={responsable}
                onChange={(e) => setResponsable(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Marca o Submarca</label>
              <input
                className="input"
                placeholder="Ej: REXONA, DOVE, LOREAL ELVIVE"
                value={marca}
                onChange={(e) => setMarca(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Rubro (opcional)</label>
              <input
                className="input"
                placeholder="Ej: DESODORANTES"
                value={rubro}
                onChange={(e) => setRubro(e.target.value)}
              />
            </div>
          </div>
          <div className="toolbar-row" style={{ justifyContent: 'space-between' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={urgente}
                onChange={(e) => setUrgente(e.target.checked)}
              />
              Marcar como urgente
            </label>
            <div className="toolbar-row">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setShowNewForm(false)}
              >
                Cancelar
              </button>
              <button type="submit" className="btn btn-primary">
                Guardar en Agenda
              </button>
            </div>
          </div>
        </form>
      )}

      {tab === 'pendientes' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">
                Posiciones en Altura Pendientes de Bajar ({pendingAlerts.length})
              </h2>
              <p className="card-subtitle">
                Nivel 2 y Nivel 3 que coinciden con reposiciones programadas o visitas de externos ·{' '}
                {confirmedCount} ya confirmadas
              </p>
            </div>
            <ArrowDownToLine size={18} style={{ color: 'var(--accent-orange)' }} />
          </div>
          <div className="table-wrap">
            <table className="apple-table">
              <thead>
                <tr>
                  <th>Agenda / Responsable</th>
                  <th>Ubicación / Nivel</th>
                  <th>Producto</th>
                  <th style={{ textAlign: 'right' }}>Stock</th>
                  <th>Motivo FIFO</th>
                  <th style={{ textAlign: 'right' }}>Acción</th>
                </tr>
              </thead>
              <tbody>
                {pendingAlerts.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      style={{ textAlign: 'center', padding: 40, color: 'var(--text-secondary)' }}
                    >
                      No hay bajadas de altura pendientes en este momento.
                    </td>
                  </tr>
                ) : (
                  pendingAlerts.slice(0, 60).map((alert) => {
                    const niv = getNivelDisplayInfo(alert.nivel, alert.item.Posicion);
                    return (
                      <tr key={alert.id}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{alert.responsable}</div>
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                            {alert.fechaProgramada} · {alert.turno}
                          </div>
                          <span
                            className={`pill ${
                              alert.tipoRepositor === 'Externo' ? 'pill-teal' : 'pill-blue'
                            }`}
                            style={{ marginTop: 4 }}
                          >
                            {alert.tipoRepositor} · {alert.scopeLabel}
                          </span>
                        </td>
                        <td>
                          <div style={{ fontWeight: 600 }}>
                            {alert.item.Ubicación} ·{' '}
                            <span className="mono">{alert.item.Posicion}</span>
                          </div>
                          <span className={`pill pill-${niv.tone}`} style={{ marginTop: 4 }}>
                            {niv.label}
                          </span>
                        </td>
                        <td style={{ maxWidth: 280 }}>
                          <div style={{ fontWeight: 500 }}>{alert.item.Descripción}</div>
                          <div
                            className="mono"
                            style={{ fontSize: 12, color: 'var(--text-tertiary)' }}
                          >
                            {alert.item.Código}
                          </div>
                        </td>
                        <td className="tabular" style={{ textAlign: 'right', fontWeight: 700 }}>
                          {alert.item['Stock Actual'].toLocaleString('es-AR')} u.
                        </td>
                        <td style={{ maxWidth: 220, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          {alert.motivoBajada}
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'inline-flex', gap: 6 }}>
                            <button
                              className="btn btn-green-soft btn-sm"
                              onClick={() => onConfirmBajada(alert)}
                            >
                              <Check size={14} /> Bajado
                            </button>
                            <button
                              className="btn btn-ghost btn-sm"
                              onClick={() => onCancelBajada(alert)}
                              title="Omitir bajada"
                            >
                              <X size={14} />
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
      )}

      {tab === 'agenda' && (
        <div className="grid-2">
          <div className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Reposiciones Programadas</h2>
                <p className="card-subtitle">Registros activos en Reposicion_Programada</p>
              </div>
              <CalendarClock size={18} style={{ color: 'var(--accent-blue)' }} />
            </div>
            <div className="card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {scheduled.map((s) => (
                <div
                  key={s.id}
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
                      marginBottom: 6,
                    }}
                  >
                    <span style={{ fontWeight: 700 }}>{s.responsable}</span>
                    <span
                      className={`pill ${s.tipoRepositor === 'EXTERNO' ? 'pill-teal' : 'pill-blue'}`}
                    >
                      {s.tipoRepositor} · {s.turno}
                    </span>
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                    Fecha: <strong className="tabular">{s.fechaProgramada}</strong> · Alcance:{' '}
                    <strong>
                      {[s.marca, s.submarca, s.rubro].filter(Boolean).join(' · ') || 'General'}
                    </strong>
                  </div>
                  <div
                    className="tabular"
                    style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 6 }}
                  >
                    {s.bajadasConfirmadas.length} bajadas confirmadas
                    {s.notas ? ` · ${s.notas}` : ''}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <div>
                <h2 className="card-title">Reglas Fijas de Repositores Externos</h2>
                <p className="card-subtitle">Visitas recurrentes por día de la semana</p>
              </div>
            </div>
            <div className="card-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {externalRules.map((r) => (
                <div
                  key={r.id}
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
                      marginBottom: 6,
                    }}
                  >
                    <span style={{ fontWeight: 700 }}>{r.responsable}</span>
                    <span className={`pill ${r.activo ? 'pill-green' : 'pill-neutral'}`}>
                      {r.activo ? 'Activa' : 'Inactiva'}
                    </span>
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                    Días:{' '}
                    <strong>
                      {r.diasSemana.map((d) => WEEKDAY_LABELS[d] || d).join(' · ')}
                    </strong>{' '}
                    ({r.turno})
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--text-tertiary)', marginTop: 4 }}>
                    {[r.marca, r.submarca, r.rubro].filter(Boolean).join(' · ')}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === 'historial' && (
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Historial de Bajadas (Registro_Bajadas)</h2>
              <p className="card-subtitle">Trazabilidad completa de usuario, posición y motivo</p>
            </div>
            <History size={18} style={{ color: 'var(--text-secondary)' }} />
          </div>
          <div className="table-wrap">
            <table className="apple-table">
              <thead>
                <tr>
                  <th>Fecha / Hora</th>
                  <th>Acción / Usuario</th>
                  <th>Ubicación</th>
                  <th>Producto</th>
                  <th style={{ textAlign: 'right' }}>Cantidad</th>
                  <th>Motivo</th>
                </tr>
              </thead>
              <tbody>
                {bajadasLog.map((log, idx) => (
                  <tr key={`${log.fecha}-${log.hora}-${idx}`}>
                    <td className="tabular" style={{ whiteSpace: 'nowrap' }}>
                      <div style={{ fontWeight: 600 }}>{log.fecha}</div>
                      <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{log.hora}</div>
                    </td>
                    <td>
                      <span
                        className={`pill ${
                          log.accion === 'BAJADO' ? 'pill-green' : 'pill-orange'
                        }`}
                      >
                        {log.accion}
                      </span>
                      <div style={{ fontSize: 12, marginTop: 4, color: 'var(--text-secondary)' }}>
                        {log.usuario}
                      </div>
                    </td>
                    <td>
                      <div style={{ fontWeight: 600 }}>
                        {log.ubicacion} · <span className="mono">{log.posicion}</span>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{log.nivel}</div>
                    </td>
                    <td style={{ maxWidth: 260 }}>
                      <div style={{ fontWeight: 500 }}>{log.descripcion}</div>
                      <div className="mono" style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                        {log.codigo}
                      </div>
                    </td>
                    <td className="tabular" style={{ textAlign: 'right', fontWeight: 700 }}>
                      {log.cantidad.toLocaleString('es-AR')} u.
                    </td>
                    <td style={{ maxWidth: 260, fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      {log.motivo}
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
