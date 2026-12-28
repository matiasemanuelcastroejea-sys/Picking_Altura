import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, X } from 'lucide-react';
import type { InventoryItem } from '../types';
import { formatTimestamp } from '../lib/fifo';
import { isSheetWriteCancelled, putInventoryItem } from '../lib/db';
import { logUserActivity } from '../lib/activityLog';
import { isDepositoWithdrawalAlert } from '../lib/warehouseRules';

interface AlertFlagModalProps {
  item: InventoryItem | null;
  onClose: () => void;
  onSaved: (updated: InventoryItem, action: 'activated' | 'resolved') => void;
}

const ALERT_OPTIONS = [
  'Diferencia de stock',
  'Revisar vencimiento',
  'No está en la posición',
] as const;

type AlertOption = (typeof ALERT_OPTIONS)[number];

function parseExistingAlert(raw?: string): { reason: AlertOption | ''; detail: string } {
  const value = (raw || '').trim();
  if (!value) return { reason: '', detail: '' };

  const legacyPrefix = 'faltante físico en posición';
  const lower = value.toLowerCase();

  for (const option of ALERT_OPTIONS) {
    const optLower = option.toLowerCase();
    if (lower === optLower) {
      return { reason: option, detail: '' };
    }
    if (lower.startsWith(optLower)) {
      const rest = value.slice(option.length).replace(/^[\s—\-:·]+/, '').trim();
      return { reason: option, detail: rest };
    }
  }

  if (lower.startsWith(legacyPrefix)) {
    const rest = value.slice(legacyPrefix.length).replace(/^[\s—\-:·]+/, '').trim();
    return { reason: 'No está en la posición', detail: rest };
  }

  return { reason: '', detail: value };
}

export const AlertFlagModal: React.FC<AlertFlagModalProps> = ({ item, onClose, onSaved }) => {
  const [selectedReason, setSelectedReason] = useState<AlertOption | ''>('');
  const [detail, setDetail] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (item) {
      const parsed = parseExistingAlert(item.alertaMotivo);
      setSelectedReason(parsed.reason);
      setDetail(parsed.detail);
      setError(null);
    }
  }, [item]);

  if (!item) return null;

  const isAlreadyActive = Boolean(item.alertaActiva);
  const isDepositoAlert = isAlreadyActive && isDepositoWithdrawalAlert(item);

  const handleActivate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedReason) {
      setError('Seleccioná un motivo de alerta para continuar.');
      return;
    }
    setError(null);
    setIsSaving(true);
    try {
      const cleanDetail = detail.trim();
      const combinedMotivo = cleanDetail ? `${selectedReason} — ${cleanDetail}` : selectedReason;
      const updated: InventoryItem = {
        ...item,
        alertaActiva: true,
        alertaMotivo: combinedMotivo,
        alertaFecha: item.alertaActiva && item.alertaFecha ? item.alertaFecha : formatTimestamp(),
      };
      const saved = await putInventoryItem(updated);
      logUserActivity({
        modulo: 'Control',
        accion: item.alertaActiva ? 'Actualizar alerta' : 'Crear alerta',
        ubicacion: saved.Ubicación,
        posicion: saved.Posicion,
        codigo: saved.Código,
        descripcion: saved.Descripción,
        cantidad: saved['Stock Actual'],
        detalle: combinedMotivo,
      });
      onSaved(saved, 'activated');
      onClose();
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      setError(err instanceof Error ? err.message : 'No se pudo guardar la alerta.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleResolve = async () => {
    setError(null);
    setIsSaving(true);
    try {
      const updated: InventoryItem = {
        ...item,
        alertaActiva: false,
        alertaMotivo: '',
        alertaFecha: '',
      };
      const saved = await putInventoryItem(updated);
      logUserActivity({
        modulo: 'Control',
        accion: 'Resolver alerta',
        ubicacion: saved.Ubicación,
        posicion: saved.Posicion,
        codigo: saved.Código,
        descripcion: saved.Descripción,
        cantidad: saved['Stock Actual'],
        detalle: item.alertaMotivo || 'Alerta marcada como resuelta',
      });
      onSaved(saved, 'resolved');
      onClose();
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      setError(err instanceof Error ? err.message : 'No se pudo quitar la alerta.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/70 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Gestionar alerta de inconsistencia"
    >
      <div className="w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-2xl border border-slate-200 shadow-2xl overflow-hidden max-h-[92dvh] flex flex-col">
        <div className="px-4 py-3.5 bg-slate-900 text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
            <div className="min-w-0">
              <h3 className="text-base font-bold leading-tight truncate">
                {isAlreadyActive ? 'Alerta activa en posición' : 'Marcar alerta de inconsistencia'}
              </h3>
              <p className="text-xs text-slate-300 font-mono truncate">
                {item.Ubicación} · {item.Posicion}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] min-w-[44px] rounded-lg bg-slate-800 hover:bg-slate-700 flex items-center justify-center shrink-0"
            aria-label="Cerrar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleActivate} className="p-4 space-y-4 overflow-y-auto">
          {/* Item context summary */}
          <div className="pb-3 border-b border-slate-200 space-y-1">
            <p className="text-sm font-extrabold text-slate-950 leading-snug">
              {item.Descripción || 'Sin descripción'}
            </p>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-600 font-mono tabular-nums">
              <span>{item.Código}</span>
              <span>·</span>
              <span>Stock: {item['Stock Actual'].toLocaleString('es-AR')} u.</span>
              <span>·</span>
              <span>Ing. {item['Fecha de Ingreso']}</span>
            </div>
            {isAlreadyActive && item.alertaFecha && (
              <p className="text-xs text-red-700 font-semibold tabular-nums pt-0.5">
                Reportada el {item.alertaFecha}
              </p>
            )}
          </div>

          {isDepositoAlert && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 space-y-1">
              <p className="text-[11px] font-extrabold text-amber-950 uppercase tracking-wide">
                Alerta automática · Retiro desde Depósito
              </p>
              <p className="text-xs font-bold text-slate-900 break-words">
                {item.alertaMotivo}
              </p>
              <p className="text-[11px] text-amber-900">
                Podés resolverla con el botón verde una vez auditado el retiro, o reemplazarla por una alerta de inconsistencia.
              </p>
            </div>
          )}

          {/* Required reason selector */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="block text-xs font-bold text-slate-700">
                Motivo de la alerta <span className="text-red-600">*</span>
              </span>
              <span className="text-[11px] font-medium text-slate-500">Obligatorio</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2" role="radiogroup" aria-label="Motivo de la alerta">
              {ALERT_OPTIONS.map((reason) => {
                const selected = selectedReason === reason;
                return (
                  <button
                    key={reason}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      setSelectedReason(reason);
                      if (error) setError(null);
                    }}
                    className={`min-h-[44px] px-3 py-2 rounded-xl border text-xs font-bold text-center transition-colors ${
                      selected
                        ? 'bg-red-600 border-red-600 text-white shadow-sm'
                        : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {reason}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Optional custom detail input */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label
                htmlFor="alerta-detalle"
                className="block text-xs font-bold text-slate-700"
              >
                Detalle de la inconsistencia
              </label>
              <span className="text-[11px] font-medium text-slate-500">Opcional</span>
            </div>
            <input
              id="alerta-detalle"
              type="text"
              value={detail}
              onChange={(e) => setDetail(e.target.value)}
              placeholder="Ej: En sistema figuran 18 u. pero físicamente hay 10 u."
              className="w-full min-h-[46px] px-3.5 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500"
            />
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs font-bold text-red-800">
              {error}
            </div>
          )}

          <div className="flex flex-col sm:flex-row gap-2 pt-1">
            {isAlreadyActive && (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleResolve()}
                className="flex-1 min-h-[48px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm inline-flex items-center justify-center gap-1.5 disabled:opacity-40"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>Resolver / Quitar alerta</span>
              </button>
            )}

            <button
              type="submit"
              disabled={isSaving || !selectedReason}
              className="flex-1 min-h-[48px] px-4 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-sm inline-flex items-center justify-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <AlertTriangle className="w-4 h-4" />
              <span>
                {isSaving
                  ? 'Guardando...'
                  : isAlreadyActive
                  ? 'Actualizar alerta'
                  : 'Activar alerta'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
