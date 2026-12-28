import React from 'react';
import { FileSpreadsheet, ShieldAlert, Check, X } from 'lucide-react';

export interface SheetWriteConfirmPayload {
  title: string;
  spreadsheetTitle: string;
  sheetTabTitle: string;
  summaryLines: string[];
  warningNote?: string;
}

interface SheetWriteConfirmModalProps {
  request: SheetWriteConfirmPayload | null;
  isExecuting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const SheetWriteConfirmModal: React.FC<SheetWriteConfirmModalProps> = ({
  request,
  isExecuting,
  onCancel,
  onConfirm,
}) => {
  if (!request) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-slate-950/75 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Confirmar escritura en Google Sheets"
    >
      <div className="w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-2xl border border-slate-200 shadow-2xl overflow-hidden max-h-[90dvh] flex flex-col">
        <div className="px-4 py-3.5 bg-slate-900 text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-emerald-600/20 border border-emerald-500/40 text-emerald-400 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-extrabold leading-tight truncate">
                {request.title}
              </h3>
              <p className="text-xs text-slate-300 font-mono truncate mt-0.5">
                {request.spreadsheetTitle} · {request.sheetTabTitle}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isExecuting}
            onClick={onCancel}
            className="min-h-[40px] min-w-[40px] rounded-lg bg-slate-800 hover:bg-slate-700 flex items-center justify-center shrink-0 disabled:opacity-40"
            aria-label="Cancelar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 sm:p-5 space-y-4 overflow-y-auto">
          <p className="text-xs font-bold uppercase tracking-wider text-slate-500">
            Detalle del cambio que se guardará en tu Google Sheet
          </p>

          <div className="rounded-xl bg-slate-50 border border-slate-200 p-3.5 space-y-2">
            {request.summaryLines.map((line, idx) => (
              <div key={idx} className="text-xs sm:text-sm text-slate-800 leading-snug flex items-start gap-2">
                <span className="w-1.5 h-1.5 rounded-full bg-orange-600 shrink-0 mt-1.5" />
                <span className="break-words">{line}</span>
              </div>
            ))}
          </div>

          {request.warningNote && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 font-semibold flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>{request.warningNote}</span>
            </div>
          )}

          <div className="flex flex-col-reverse sm:flex-row gap-2 pt-1">
            <button
              type="button"
              disabled={isExecuting}
              onClick={onCancel}
              className="sm:w-36 min-h-[46px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm transition-colors disabled:opacity-40"
            >
              Cancelar
            </button>
            <button
              type="button"
              disabled={isExecuting}
              onClick={onConfirm}
              className="flex-1 min-h-[46px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-sm inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
            >
              {isExecuting ? (
                <>
                  <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  <span>Guardando en Google Sheets...</span>
                </>
              ) : (
                <>
                  <Check className="w-4 h-4" />
                  <span>Confirmar y guardar en Google Sheets</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
