import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Cloud,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { InventoryItem, SheetSyncState } from '../types';
import { executeAgentTool, type InventoryRuntimeContext } from '../utils/agentTools';
import { formatDateISO } from '../utils/fifo';
import { isDepositoLocation } from '../utils/warehouseRules';

export type MovementModalMode = 'ingreso' | 'egreso' | 'fijar' | 'nueva' | 'editar' | 'mover';

interface MovementModalProps {
  mode: MovementModalMode;
  item?: InventoryItem;
  runtimeContext: InventoryRuntimeContext;
  onClose: () => void;
  onSuccess: (summary: string) => void;
}

export const MovementModal: React.FC<MovementModalProps> = ({
  mode,
  item,
  runtimeContext,
  onClose,
  onSuccess,
}) => {
  const [ubicacion, setUbicacion] = useState(item?.Ubicación || 'PASILLO 1');
  const [posicion, setPosicion] = useState(item?.Posicion || '');
  const [ubicacionDestino, setUbicacionDestino] = useState('PASILLO 1');
  const [posicionDestino, setPosicionDestino] = useState('');
  const [codigo, setCodigo] = useState(item?.Código || '');
  const [descripcion, setDescripcion] = useState(item?.Descripción || '');
  const [cantidad, setCantidad] = useState(
    mode === 'editar' || mode === 'fijar' ? item?.['Stock Actual'] ?? 0 : 12
  );
  const [fechaIngreso, setFechaIngreso] = useState(
    item?.['Fecha de Ingreso'] || formatDateISO()
  );
  const [fechaVenc, setFechaVenc] = useState(item?.['Fecha de Vencimiento'] || '');
  const [motivo, setMotivo] = useState('');
  const [incluirCero, setIncluirCero] = useState(false);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [suggestedNext, setSuggestedNext] = useState<Array<Record<string, unknown>>>([]);
  const [busy, setBusy] = useState(false);

  const titleMap: Record<MovementModalMode, string> = {
    ingreso: 'Ingresar Nuevo Lote (FIFO)',
    egreso: 'Registrar Egreso de Stock',
    fijar: 'Fijar Stock Exacto',
    nueva: 'Crear Nueva Posición',
    editar: 'Editar Registro',
    mover: 'Mover Posición Completa',
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuggestedNext([]);
    setBusy(true);

    try {
      let toolName = 'registrar_movimiento_stock';
      let args: Record<string, unknown> = {};

      if (mode === 'ingreso' || mode === 'egreso' || mode === 'fijar') {
        toolName = 'registrar_movimiento_stock';
        args = {
          id: item?.id,
          ubicacion,
          posicion,
          codigo,
          descripcion,
          tipo: mode,
          cantidad,
          fecha_ingreso: fechaIngreso,
          fecha_vencimiento: fechaVenc,
          motivo,
        };
      } else if (mode === 'nueva') {
        toolName = 'crear_nueva_posicion';
        args = {
          ubicacion,
          posicion,
          codigo,
          descripcion,
          stock_actual: cantidad,
          fecha_ingreso: fechaIngreso,
          fecha_vencimiento: fechaVenc,
        };
      } else if (mode === 'editar') {
        toolName = 'editar_fila';
        args = {
          id: item?.id,
          ubicacion,
          posicion,
          codigo,
          descripcion,
          stock_actual: cantidad,
          fecha_ingreso: fechaIngreso,
          fecha_vencimiento: fechaVenc,
        };
      } else if (mode === 'mover') {
        toolName = 'mover_posicion_completa';
        args = {
          ubicacion_origen: ubicacion,
          posicion_origen: posicion,
          ubicacion_destino: ubicacionDestino,
          posicion_destino: posicionDestino,
          incluir_stock_cero: incluirCero,
        };
      }

      const { result, summaryLabel } = await executeAgentTool(toolName, args, runtimeContext);

      if (result.ok === false || result.error) {
        setErrorMsg(String(result.mensaje || result.error || 'No se pudo completar la operación.'));
        if (Array.isArray(result.siguientes_posiciones_sugeridas_fefo_fifo)) {
          setSuggestedNext(
            result.siguientes_posiciones_sugeridas_fefo_fifo as Array<Record<string, unknown>>
          );
        }
        return;
      }

      onSuccess(summaryLabel);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-sheet"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-header">
          <div>
            <h2 className="card-title">{titleMap[mode]}</h2>
            {item && (
              <p className="card-subtitle">
                {item.Ubicación} · <span className="mono">{item.Posicion}</span> —{' '}
                {item.Descripción.slice(0, 48)}
              </p>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {errorMsg && (
            <div
              style={{
                padding: 12,
                borderRadius: 12,
                background: 'var(--accent-red-soft)',
                color: 'var(--accent-red)',
                fontSize: 13,
              }}
            >
              <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                <AlertTriangle size={15} /> Atención
              </div>
              <div style={{ marginTop: 4 }}>{errorMsg}</div>
              {suggestedNext.length > 0 && (
                <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {suggestedNext.slice(0, 4).map((pos, idx) => (
                    <span key={idx} className="pill pill-neutral tabular">
                      {String(pos.Ubicación)} · {String(pos.Posicion)} ({String(pos['Stock Actual'])}{' '}
                      u.)
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {mode === 'mover' ? (
            <>
              <div className="grid-2">
                <div>
                  <label className="field-label">Ubicación Origen</label>
                  <input
                    className="input"
                    value={ubicacion}
                    onChange={(e) => setUbicacion(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label className="field-label">Posición Origen</label>
                  <input
                    className="input mono"
                    placeholder="Ej: A12"
                    value={posicion}
                    onChange={(e) => setPosicion(e.target.value)}
                    required
                  />
                </div>
              </div>
              <div className="grid-2">
                <div>
                  <label className="field-label">Ubicación Destino</label>
                  <input
                    className="input"
                    value={ubicacionDestino}
                    onChange={(e) => setUbicacionDestino(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label className="field-label">Posición Destino</label>
                  <input
                    className="input mono"
                    placeholder="Ej: B04"
                    value={posicionDestino}
                    onChange={(e) => setPosicionDestino(e.target.value)}
                    required
                  />
                </div>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={incluirCero}
                  onChange={(e) => setIncluirCero(e.target.checked)}
                />
                Incluir líneas con stock 0 (conservando todas las fechas)
              </label>
            </>
          ) : (
            <>
              <div className="grid-2">
                <div>
                  <label className="field-label">Ubicación</label>
                  <input
                    className="input"
                    value={ubicacion}
                    onChange={(e) => setUbicacion(e.target.value)}
                    disabled={mode === 'egreso' || mode === 'fijar'}
                    required
                  />
                </div>
                <div>
                  <label className="field-label">Posición</label>
                  <input
                    className="input mono"
                    value={posicion}
                    onChange={(e) => setPosicion(e.target.value)}
                    disabled={mode === 'egreso' || mode === 'fijar'}
                    required
                  />
                </div>
              </div>

              {(mode === 'nueva' || mode === 'editar' || mode === 'ingreso') && (
                <div className="grid-2">
                  <div>
                    <label className="field-label">Código de Barras</label>
                    <input
                      className="input mono"
                      value={codigo}
                      onChange={(e) => setCodigo(e.target.value)}
                      required
                    />
                  </div>
                  <div>
                    <label className="field-label">Descripción</label>
                    <input
                      className="input"
                      value={descripcion}
                      onChange={(e) => setDescripcion(e.target.value)}
                      placeholder="Se autocompleta si existe"
                    />
                  </div>
                </div>
              )}

              <div className="grid-2">
                <div>
                  <label className="field-label">
                    {mode === 'egreso'
                      ? `Cantidad a retirar (máx. ${item?.['Stock Actual'] ?? 0})`
                      : mode === 'ingreso'
                      ? 'Cantidad del nuevo lote'
                      : 'Stock Actual'}
                  </label>
                  <input
                    type="number"
                    min={mode === 'ingreso' || mode === 'egreso' ? 1 : 0}
                    className="input tabular"
                    value={cantidad}
                    onChange={(e) => setCantidad(Math.trunc(Number(e.target.value) || 0))}
                    required
                  />
                </div>
                <div>
                  <label className="field-label">Fecha de Vencimiento (opcional)</label>
                  <input
                    type="date"
                    className="input"
                    value={fechaVenc}
                    onChange={(e) => setFechaVenc(e.target.value)}
                  />
                </div>
              </div>

              {(mode === 'ingreso' || mode === 'nueva' || mode === 'editar') && (
                <div>
                  <label className="field-label">Fecha de Ingreso</label>
                  <input
                    type="date"
                    className="input"
                    value={fechaIngreso}
                    onChange={(e) => setFechaIngreso(e.target.value)}
                  />
                </div>
              )}

              {mode === 'egreso' && isDepositoLocation(ubicacion) && (
                <div>
                  <label className="field-label">
                    Motivo del retiro de Depósito (genera alerta automática)
                  </label>
                  <input
                    className="input"
                    placeholder="Ej: Reposición urgente salón / pedido mayorista"
                    value={motivo}
                    onChange={(e) => setMotivo(e.target.value)}
                  />
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancelar
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Guardando...' : 'Confirmar Operación'}
          </button>
        </div>
      </form>
    </div>
  );
};

interface SheetsConfigModalProps {
  syncState: SheetSyncState;
  googleClientId: string;
  onChangeGoogleClientId: (val: string) => void;
  onConnectOAuth: () => void;
  onSyncNow: () => Promise<void>;
  onToggleConfirmWrite: (val: boolean) => void;
  onClose: () => void;
}

export const SheetsConfigModal: React.FC<SheetsConfigModalProps> = ({
  syncState,
  googleClientId,
  onChangeGoogleClientId,
  onConnectOAuth,
  onSyncNow,
  onToggleConfirmWrite,
  onClose,
}) => {
  const sheetUrl = `https://docs.google.com/spreadsheets/d/${syncState.spreadsheetId}/edit`;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-sheet" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h2 className="card-title">Integración Google Sheets & Vercel</h2>
            <p className="card-subtitle">Planilla conectada: {syncState.spreadsheetName}</p>
          </div>
          <button className="btn btn-ghost btn-icon" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div
            style={{
              padding: 14,
              borderRadius: 14,
              background: 'var(--bg-surface-secondary)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span
                  className={`status-dot ${
                    syncState.mode === 'snapshot' ? 'blue' : 'green'
                  }`}
                />
                <strong style={{ fontSize: 13.5 }}>
                  {syncState.mode === 'google-oauth'
                    ? `Google OAuth (${syncState.user?.email || 'Conectado'})`
                    : syncState.mode === 'vercel-api'
                    ? 'Vercel API en vivo (/api/sheets)'
                    : 'Snapshot local sincronizado (Picking_Altura_2.7)'}
                </strong>
              </div>
              <div
                className="mono"
                style={{ fontSize: 11.5, color: 'var(--text-tertiary)', marginTop: 4 }}
              >
                ID: {syncState.spreadsheetId}
              </div>
            </div>

            <a
              href={sheetUrl}
              target="_blank"
              rel="noreferrer"
              className="btn btn-secondary btn-sm"
              style={{ textDecoration: 'none' }}
            >
              Abrir Sheet <ExternalLink size={13} />
            </a>
          </div>

          {syncState.error && (
            <div
              style={{
                padding: 12,
                borderRadius: 12,
                background: 'var(--accent-red-soft)',
                color: 'var(--accent-red)',
                fontSize: 12.5,
              }}
            >
              {syncState.error}
            </div>
          )}

          <div>
            <label className="field-label">Google OAuth Client ID (para lectura/escritura directa)</label>
            <input
              className="input mono"
              placeholder="Opcional en local · configurar VITE_GOOGLE_CLIENT_ID en Vercel"
              value={googleClientId}
              onChange={(e) => onChangeGoogleClientId(e.target.value)}
            />
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 5 }}>
              También podés usar el proxy serverless <code className="mono">/api/sheets</code> en
              Vercel con <code className="mono">GOOGLE_SERVICE_ACCOUNT_EMAIL</code> y{' '}
              <code className="mono">GOOGLE_PRIVATE_KEY</code> sin pedir login al operario.
            </div>
          </div>

          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 14px',
              borderRadius: 12,
              border: '1px solid var(--border-hairline)',
              cursor: 'pointer',
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>
                Confirmar antes de escribir en Google Sheets
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Muestra un aviso de confirmación antes de modificar filas en la planilla en vivo
              </div>
            </div>
            <input
              type="checkbox"
              checked={syncState.confirmBeforeSheetWrite}
              onChange={(e) => onToggleConfirmWrite(e.target.checked)}
            />
          </label>
        </div>

        <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
          <button
            className="btn btn-secondary"
            onClick={onSyncNow}
            disabled={syncState.syncing}
          >
            <RefreshCw size={14} className={syncState.syncing ? 'spin' : ''} />{' '}
            {syncState.syncing ? 'Sincronizando...' : 'Sincronizar ahora'}
          </button>

          <div className="toolbar-row">
            {googleClientId.trim() && (
              <button className="btn btn-tinted" onClick={onConnectOAuth}>
                <Cloud size={14} /> Conectar Google
              </button>
            )}
            <button className="btn btn-primary" onClick={onClose}>
              <CheckCircle2 size={14} /> Listo
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

interface SheetConfirmModalProps {
  summary: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export const SheetConfirmModal: React.FC<SheetConfirmModalProps> = ({
  summary,
  onConfirm,
  onCancel,
}) => (
  <div className="modal-backdrop" onClick={onCancel}>
    <div className="modal-sheet" style={{ maxWidth: 440 }} onClick={(e) => e.stopPropagation()}>
      <div className="modal-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ShieldCheck size={18} style={{ color: 'var(--accent-blue)' }} />
          <h2 className="card-title">Confirmar escritura en Google Sheets</h2>
        </div>
      </div>
      <div className="modal-body">
        <p style={{ margin: 0, fontSize: 14, color: 'var(--text-secondary)' }}>{summary}</p>
      </div>
      <div className="modal-footer">
        <button className="btn btn-secondary" onClick={onCancel}>
          Cancelar
        </button>
        <button className="btn btn-primary" onClick={onConfirm}>
          Escribir en Planilla
        </button>
      </div>
    </div>
  </div>
);
