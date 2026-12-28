import React, { useMemo, useState } from 'react';
import { FileSpreadsheet, RefreshCw, Search, X, CheckCircle2 } from 'lucide-react';
import type { DriveSpreadsheetFile } from '../lib/googleSheets';

interface SpreadsheetPickerModalProps {
  isOpen: boolean;
  files: DriveSpreadsheetFile[];
  selectedId: string | null;
  isLoadingFiles: boolean;
  canClose: boolean;
  onSelect: (file: DriveSpreadsheetFile) => void;
  onRefreshList: () => void;
  onClose: () => void;
}

function formatModifiedDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('es-AR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const SpreadsheetPickerModal: React.FC<SpreadsheetPickerModalProps> = ({
  isOpen,
  files,
  selectedId,
  isLoadingFiles,
  canClose,
  onSelect,
  onRefreshList,
  onClose,
}) => {
  const [search, setSearch] = useState('');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q ? files.filter((f) => f.name.toLowerCase().includes(q)) : files;
    return [...list].sort((a, b) => {
      const aMatch = a.name.toLowerCase().includes('picking_altura_2.7') ? 0 : a.name.toLowerCase().includes('picking') ? 1 : 2;
      const bMatch = b.name.toLowerCase().includes('picking_altura_2.7') ? 0 : b.name.toLowerCase().includes('picking') ? 1 : 2;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return (b.modifiedTime || '').localeCompare(a.modifiedTime || '');
    });
  }, [files, search]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-slate-950/70 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Seleccionar planilla de Google Drive"
    >
      <div className="w-full sm:max-w-xl bg-white rounded-t-3xl sm:rounded-2xl border border-slate-200 shadow-2xl overflow-hidden max-h-[88dvh] flex flex-col">
        <div className="px-4 py-3.5 bg-slate-900 text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <FileSpreadsheet className="w-5 h-5 text-emerald-400 shrink-0" />
            <div className="min-w-0">
              <h3 className="text-base font-extrabold leading-tight truncate">
                Elegir planilla de Google Drive
              </h3>
              <p className="text-xs text-slate-300 truncate">
                Seleccioná Picking_Altura_2.7 u otra hoja de cálculo
              </p>
            </div>
          </div>
          {canClose && (
            <button
              type="button"
              onClick={onClose}
              className="min-h-[40px] min-w-[40px] rounded-lg bg-slate-800 hover:bg-slate-700 flex items-center justify-center shrink-0"
              aria-label="Cerrar"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        <div className="p-4 border-b border-slate-200 flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar por nombre (ej: Picking_Altura_2.7)..."
              className="w-full min-h-[42px] pl-9 pr-3 rounded-xl border border-slate-300 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
            />
          </div>
          <button
            type="button"
            disabled={isLoadingFiles}
            onClick={onRefreshList}
            className="min-h-[42px] px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 shrink-0 disabled:opacity-40"
            title="Actualizar lista de Drive"
          >
            <RefreshCw className={`w-4 h-4 ${isLoadingFiles ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Actualizar</span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
          {isLoadingFiles ? (
            <div className="p-10 text-center space-y-2">
              <div className="w-7 h-7 border-2 border-orange-600 border-t-transparent rounded-full animate-spin mx-auto" />
              <p className="text-xs font-semibold text-slate-600">
                Buscando planillas en tu Google Drive...
              </p>
            </div>
          ) : filtered.length === 0 ? (
            <div className="p-8 text-center space-y-2">
              <p className="text-sm font-bold text-slate-800">
                No se encontraron planillas de Google Sheets
              </p>
              <p className="text-xs text-slate-500">
                Verificá que el archivo esté en formato Google Sheets en tu Drive (si es .xlsx, abrilo con Google Sheets y guardalo como hoja de cálculo de Google).
              </p>
            </div>
          ) : (
            filtered.map((file) => {
              const isCurrent = file.id === selectedId;
              const isTarget = file.name.toLowerCase().includes('picking_altura_2.7');
              return (
                <button
                  key={file.id}
                  type="button"
                  onClick={() => onSelect(file)}
                  className={`w-full px-4 py-3.5 text-left hover:bg-slate-50 flex items-center justify-between gap-3 transition-colors ${
                    isCurrent ? 'bg-emerald-50/60' : ''
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                        isCurrent || isTarget
                          ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      <FileSpreadsheet className="w-4.5 h-4.5" />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-slate-900 truncate">
                        {file.name}
                      </p>
                      <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                        {file.modifiedTime
                          ? `Modificada: ${formatModifiedDate(file.modifiedTime)}`
                          : 'Hoja de cálculo de Google'}
                      </p>
                    </div>
                  </div>
                  <div className="shrink-0 flex items-center gap-2">
                    {isCurrent && (
                      <span className="inline-flex items-center gap-1 text-xs font-bold text-emerald-700">
                        <CheckCircle2 className="w-4 h-4" />
                        Conectada
                      </span>
                    )}
                    {!isCurrent && isTarget && (
                      <span className="text-xs font-bold text-orange-600">
                        Recomendada
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
