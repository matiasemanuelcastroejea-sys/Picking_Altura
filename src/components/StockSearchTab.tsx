import React, { useMemo, useState } from 'react';
import {
  Search,
  ScanBarcode,
  ChevronLeft,
  ChevronRight,
  Pencil,
  ArrowUpRight,
  X,
  AlertTriangle,
  Clock,
  CheckCircle2,
  Minus,
  Plus,
} from 'lucide-react';
import type { InventoryItem, QuantityInputUnit } from '../types';
import type { ArticleCatalogEntry } from '../lib/csv';
import { buildPriorityMap, compareFefoFifo, formatTimestamp } from '../lib/fifo';
import { formatBultosEquivalent, getSkuUnitsPerCase, toUnitsFromInput } from '../lib/bultos';
import { isSheetWriteCancelled, putInventoryItem } from '../lib/db';
import { logUserActivity } from '../lib/activityLog';
import {
  buildDepositoWithdrawalAlertMotivo,
  DEPOSITO_WITHDRAWAL_REASONS,
  isDepositoLocation,
  isProvisionalPosition,
} from '../lib/warehouseRules';
import { BarcodeScannerModal } from './BarcodeScannerModal';
import { AlertFlagModal } from './AlertFlagModal';
import { NivelBadge } from './NivelBadge';

interface StockSearchTabProps {
  items: InventoryItem[];
  articleCatalog?: Map<string, ArticleCatalogEntry>;
  onUpsertItem: (item: InventoryItem) => void;
  onUpdateUnitsPerCase: (codigo: string, uxb: number) => Promise<void>;
  onJumpToPosition: (target: { ubicacion: string; posicion: string; codigo: string; recordId: string }) => void;
}

type StockFilterMode = 'con_stock' | 'con_alerta' | 'todos' | 'con_vencimiento' | 'prioritarios';
type SortMode = 'fefo_fifo' | 'stock_desc' | 'reciente' | 'ubicacion';

const PAGE_SIZE = 50;

function normalizeSearch(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export const StockSearchTab: React.FC<StockSearchTabProps> = ({
  items,
  articleCatalog,
  onUpsertItem,
  onUpdateUnitsPerCase,
  onJumpToPosition,
}) => {
  const [query, setQuery] = useState('');
  const [ubicacionFilter, setUbicacionFilter] = useState<string>('TODAS');
  const [stockFilter, setStockFilter] = useState<StockFilterMode>('con_stock');
  const [sortMode, setSortMode] = useState<SortMode>('fefo_fifo');
  const [page, setPage] = useState(1);
  const [scannerOpen, setScannerOpen] = useState(false);

  // Quick edit modal state
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null);
  const [alertModalItem, setAlertModalItem] = useState<InventoryItem | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Inline withdrawal state (deduct stock directly without leaving Stock tab)
  const [withdrawingItemId, setWithdrawingItemId] = useState<string | null>(null);
  const [withdrawUnit, setWithdrawUnit] = useState<QuantityInputUnit>('unidades');
  const [withdrawUxbStr, setWithdrawUxbStr] = useState<string>('');
  const [editingWithdrawUxb, setEditingWithdrawUxb] = useState<boolean>(false);
  const [withdrawQty, setWithdrawQty] = useState<string>('1');
  const [withdrawDepositoReason, setWithdrawDepositoReason] = useState<string>('');
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [isSavingWithdraw, setIsSavingWithdraw] = useState<boolean>(false);

  const openWithdrawForItem = (item: InventoryItem) => {
    if (item['Stock Actual'] <= 0) return;
    if (withdrawingItemId === item.id) {
      setWithdrawingItemId(null);
      setWithdrawDepositoReason('');
      setEditingWithdrawUxb(false);
      setWithdrawError(null);
      return;
    }
    const skuUxb =
      getSkuUnitsPerCase(items, item.Código, articleCatalog) ||
      (item.unidadesPorBulto && item.unidadesPorBulto > 0 ? item.unidadesPorBulto : 0);
    setWithdrawingItemId(item.id);
    setWithdrawUnit('unidades');
    setWithdrawUxbStr(skuUxb > 0 ? String(skuUxb) : '');
    setEditingWithdrawUxb(false);
    setWithdrawQty('1');
    setWithdrawDepositoReason('');
    setWithdrawError(null);
  };

  const handleConfirmWithdraw = async (item: InventoryItem) => {
    setWithdrawError(null);
    const parsedRaw = Number.parseInt(withdrawQty, 10);
    const parsedUxb = Math.max(0, Number.parseInt(withdrawUxbStr || '0', 10) || 0);

    if (withdrawUnit === 'bultos' && parsedUxb <= 0) {
      setWithdrawError('Indicá las unidades por bulto de este artículo para descontar por bulto.');
      return;
    }
    if (!Number.isFinite(parsedRaw) || parsedRaw <= 0) {
      setWithdrawError(
        withdrawUnit === 'bultos'
          ? 'Ingresá una cantidad de bultos entera mayor a 0.'
          : 'Ingresá una cantidad entera mayor a 0.'
      );
      return;
    }
    const unitsToDeduct = toUnitsFromInput(parsedRaw, withdrawUnit, parsedUxb);
    if (unitsToDeduct > item['Stock Actual']) {
      setWithdrawError(
        `No podés descontar ${unitsToDeduct.toLocaleString('es-AR')} u.${
          withdrawUnit === 'bultos' ? ` (${parsedRaw} bultos × ${parsedUxb})` : ''
        }: solo hay ${item['Stock Actual'].toLocaleString('es-AR')} u. disponibles en ${item.Ubicación} · ${item.Posicion}.`
      );
      return;
    }

    setIsSavingWithdraw(true);
    try {
      const nowTs = formatTimestamp();
      const remaining = item['Stock Actual'] - unitsToDeduct;
      const resolvedUxb = parsedUxb > 0 ? parsedUxb : item.unidadesPorBulto ?? 0;
      const bultoDetail =
        withdrawUnit === 'bultos'
          ? ` (${parsedRaw} ${parsedRaw === 1 ? 'bulto' : 'bultos'} × ${parsedUxb})`
          : '';
      const fromDeposito = isDepositoLocation(item.Ubicación);
      const updated: InventoryItem = {
        ...item,
        'Stock Actual': remaining,
        'Última Actualizacion': nowTs,
        unidadesPorBulto: resolvedUxb,
        ...(fromDeposito
          ? {
              alertaActiva: true,
              alertaMotivo: buildDepositoWithdrawalAlertMotivo(
                unitsToDeduct,
                withdrawDepositoReason,
                bultoDetail,
                item.alertaMotivo
              ),
              alertaFecha: nowTs,
            }
          : {}),
      };
      const saved = await putInventoryItem(updated);
      logUserActivity({
        modulo: 'Stock',
        accion: 'Retiro de stock',
        ubicacion: saved.Ubicación,
        posicion: saved.Posicion,
        codigo: saved.Código,
        descripcion: saved.Descripción,
        cantidad: -unitsToDeduct,
        detalle: `Restante: ${remaining} u.${bultoDetail}${
          fromDeposito ? ' · Retiro Depósito' : ''
        }`,
      });
      onUpsertItem(saved);
      if (resolvedUxb > 0 && resolvedUxb !== (item.unidadesPorBulto ?? 0)) {
        await onUpdateUnitsPerCase(item.Código, resolvedUxb);
      }
      setWithdrawingItemId(null);
      setWithdrawQty('1');
      setWithdrawDepositoReason('');
      const msg = `Descontadas ${unitsToDeduct.toLocaleString('es-AR')} u.${bultoDetail} de ${item.Ubicación} · ${item.Posicion} — Stock restante: ${remaining.toLocaleString('es-AR')} u.${
        fromDeposito ? ' · Alerta de Retiro de Depósito generada' : ''
      }`;
      setToastMsg(msg);
      window.setTimeout(() => {
        setToastMsg((curr) => (curr === msg ? null : curr));
      }, 5000);
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      setWithdrawError(err instanceof Error ? err.message : 'No se pudo guardar el descuento.');
    } finally {
      setIsSavingWithdraw(false);
    }
  };

  const activeAlertsCount = useMemo(
    () => items.filter((i) => i.alertaActiva).length,
    [items]
  );

  const ubicaciones = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.Ubicación) set.add(item.Ubicación);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [items]);

  const priorityMap = useMemo(() => buildPriorityMap(items), [items]);

  const filteredItems = useMemo(() => {
    const tokens = normalizeSearch(query)
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    const list = items.filter((item) => {
      if (ubicacionFilter !== 'TODAS' && item.Ubicación !== ubicacionFilter) return false;
      if (stockFilter === 'con_stock' && item['Stock Actual'] <= 0) return false;
      if (stockFilter === 'con_alerta' && !item.alertaActiva) return false;
      if (stockFilter === 'con_vencimiento') {
        if (item['Stock Actual'] <= 0 || !item['Fecha de Vencimiento']) return false;
      }
      if (stockFilter === 'prioritarios') {
        const info = priorityMap.get(item.id);
        if (!info || !info.isPrimaryPick) return false;
      }

      if (tokens.length > 0) {
        const haystack = normalizeSearch(
          `${item.Código} ${item.Descripción} ${item.Ubicación} ${item.Posicion} ${item.MARCA} ${item.SUBMARCA} ${item.RUBRO} ${item['SUB RUBRO']}`
        );
        if (!tokens.every((t) => haystack.includes(t))) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      if (sortMode === 'fefo_fifo') return compareFefoFifo(a, b);
      if (sortMode === 'stock_desc') return b['Stock Actual'] - a['Stock Actual'];
      if (sortMode === 'reciente') {
        return (b['Última Actualizacion'] || '').localeCompare(a['Última Actualizacion'] || '');
      }
      const locA = `${a.Ubicación}-${a.Posicion}`;
      const locB = `${b.Ubicación}-${b.Posicion}`;
      return locA.localeCompare(locB, undefined, { numeric: true });
    });

    return list;
  }, [items, query, ubicacionFilter, stockFilter, sortMode, priorityMap]);

  const totalPages = Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);

  const pageItems = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredItems.slice(start, start + PAGE_SIZE);
  }, [filteredItems, safePage]);

  const totalFilteredUnits = useMemo(
    () => filteredItems.reduce((sum, i) => sum + i['Stock Actual'], 0),
    [filteredItems]
  );

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem) return;
    setEditError(null);

    const stock = Math.trunc(Number(editingItem['Stock Actual']));
    if (!Number.isFinite(stock) || stock < 0) {
      setEditError('El Stock Actual debe ser un número entero mayor o igual a 0.');
      return;
    }

    setIsSavingEdit(true);
    try {
      const nowTs = formatTimestamp();
      const cleanUxb = Math.max(0, Math.trunc(Number(editingItem.unidadesPorBulto) || 0));
      const updated: InventoryItem = {
        ...editingItem,
        Ubicación: editingItem.Ubicación.trim().toUpperCase(),
        Posicion: editingItem.Posicion.trim().toUpperCase(),
        Código: editingItem.Código.trim(),
        Descripción: editingItem.Descripción.trim(),
        RUBRO: (editingItem.RUBRO || '').trim().toUpperCase(),
        'SUB RUBRO': (editingItem['SUB RUBRO'] || '').trim().toUpperCase(),
        MARCA: (editingItem.MARCA || '').trim().toUpperCase(),
        SUBMARCA: (editingItem.SUBMARCA || '').trim().toUpperCase(),
        'Stock Actual': stock,
        'Última Actualizacion': nowTs,
        unidadesPorBulto: cleanUxb,
      };
      const saved = await putInventoryItem(updated);
      logUserActivity({
        modulo: 'Stock',
        accion: 'Editar fila',
        ubicacion: saved.Ubicación,
        posicion: saved.Posicion,
        codigo: saved.Código,
        descripcion: saved.Descripción,
        cantidad: saved['Stock Actual'],
        detalle: `Stock actual: ${saved['Stock Actual']} u.`,
      });
      onUpsertItem(saved);
      if (cleanUxb > 0) {
        await onUpdateUnitsPerCase(updated.Código, cleanUxb);
      }
      setEditingItem(null);
      setToastMsg(`Registro actualizado (${updated.Ubicación} · ${updated.Posicion}) — ${nowTs}`);
      setTimeout(() => setToastMsg(null), 4000);
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      setEditError(err instanceof Error ? err.message : 'No se pudo guardar la edición.');
    } finally {
      setIsSavingEdit(false);
    }
  };

  const renderPriorityFlag = (item: InventoryItem) => {
    const info = priorityMap.get(item.id);
    if (!info) return null;

    if (info.priorityType === 'FEFO_VENCIDO') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-red-100 text-red-800 text-[11px] font-bold uppercase tracking-tight">
          FEFO · Vencido
        </span>
      );
    }
    if (info.priorityType === 'FEFO_PROXIMO') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[11px] font-bold uppercase tracking-tight tabular-nums">
          FEFO · {info.daysUntilExpiry}d
        </span>
      );
    }
    if (info.priorityType === 'FEFO') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-orange-100 text-orange-900 text-[11px] font-bold uppercase tracking-tight">
          FEFO · #1 Picking
        </span>
      );
    }
    if (info.priorityType === 'FIFO_PRIORITARIO') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-900 text-[11px] font-bold uppercase tracking-tight">
          FIFO · #1 Antiguo
        </span>
      );
    }
    return null;
  };

  return (
    <div className="max-w-7xl mx-auto w-full space-y-4 pb-4">
      {toastMsg && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-900 rounded-xl px-4 py-3 text-sm font-semibold flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span className="truncate">{toastMsg}</span>
        </div>
      )}

      {/* Search & Filter Bar */}
      <section className="bg-white rounded-2xl border border-slate-200 p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-col md:flex-row gap-2.5">
          {/* Live Search + Barcode Scan */}
          <div className="flex-1 flex gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
                placeholder="Filtrar por Código, Descripción, Marca, Rubro, Ubicación o Posición..."
                className="w-full min-h-[48px] pl-10 pr-9 rounded-xl border border-slate-300 bg-slate-50 text-sm sm:text-[15px] text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('');
                    setPage(1);
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700"
                  aria-label="Limpiar búsqueda"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => setScannerOpen(true)}
              className="min-h-[48px] px-3.5 rounded-xl bg-orange-600 hover:bg-orange-700 text-white font-bold text-sm flex items-center gap-1.5 shrink-0"
              title="Escanear código para filtrar"
            >
              <ScanBarcode className="w-5 h-5" />
              <span className="hidden sm:inline">Escanear</span>
            </button>
          </div>

          {/* Ubicación & Sort selectors */}
          <div className="grid grid-cols-2 md:flex gap-2">
            <select
              value={ubicacionFilter}
              onChange={(e) => {
                setUbicacionFilter(e.target.value);
                setPage(1);
              }}
              aria-label="Filtrar por ubicación"
              className="min-h-[48px] px-3 rounded-xl border border-slate-300 bg-white text-xs sm:text-sm font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-orange-500"
            >
              <option value="TODAS">Todas las ubicaciones</option>
              {ubicaciones.map((ub) => (
                <option key={ub} value={ub}>
                  {ub}
                </option>
              ))}
            </select>

            <select
              value={sortMode}
              onChange={(e) => {
                setSortMode(e.target.value as SortMode);
                setPage(1);
              }}
              aria-label="Ordenar resultados"
              className="min-h-[48px] px-3 rounded-xl border border-slate-300 bg-white text-xs sm:text-sm font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-orange-500"
            >
              <option value="fefo_fifo">Orden: FEFO / FIFO</option>
              <option value="stock_desc">Orden: Mayor stock</option>
              <option value="reciente">Orden: Última act.</option>
              <option value="ubicacion">Orden: Ubicación / Pos.</option>
            </select>
          </div>
        </div>

        {/* Segmented stock filters + Unboxed live stats */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { id: 'con_stock', label: 'Con stock' },
                { id: 'con_alerta', label: `Con alerta (${activeAlertsCount})` },
                { id: 'prioritarios', label: 'Prioritarios FEFO/FIFO' },
                { id: 'con_vencimiento', label: 'Con vencimiento' },
                { id: 'todos', label: 'Todos' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setStockFilter(opt.id);
                  setPage(1);
                }}
                className={`min-h-[38px] px-3 rounded-lg text-xs font-bold transition-colors tabular-nums ${
                  stockFilter === opt.id
                    ? opt.id === 'con_alerta'
                      ? 'bg-red-600 text-white'
                      : 'bg-slate-900 text-white'
                    : opt.id === 'con_alerta' && activeAlertsCount > 0
                    ? 'bg-red-50 text-red-800 hover:bg-red-100'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="text-xs font-medium text-slate-600 tabular-nums">
            <strong className="font-mono text-slate-900">
              {filteredItems.length.toLocaleString('es-AR')}
            </strong>{' '}
            registros ·{' '}
            <strong className="font-mono text-slate-900">
              {totalFilteredUnits.toLocaleString('es-AR')}
            </strong>{' '}
            unidades
          </div>
        </div>
      </section>

      {/* Results: Desktop Table */}
      <section className="hidden md:block bg-white rounded-2xl border border-slate-200 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                <th className="py-3 px-4">Ubicación / Posición</th>
                <th className="py-3 px-4">Código / Descripción</th>
                <th className="py-3 px-4">Ingreso / Vencimiento</th>
                <th className="py-3 px-4">Prioridad</th>
                <th className="py-3 px-4 text-right">Stock</th>
                <th className="py-3 px-4">Última Act.</th>
                <th className="py-3 px-4 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {pageItems.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-slate-500">
                    No se encontraron registros con los filtros actuales.
                  </td>
                </tr>
              ) : (
                pageItems.map((item) => {
                  const info = priorityMap.get(item.id);
                  const isWithdrawing = withdrawingItemId === item.id;
                  const parsedRaw = Number.parseInt(withdrawQty, 10);
                  const parsedUxb = Math.max(0, Number.parseInt(withdrawUxbStr || '0', 10) || 0);
                  const unitsToDeduct = toUnitsFromInput(
                    Number.isFinite(parsedRaw) ? parsedRaw : 0,
                    withdrawUnit,
                    parsedUxb
                  );
                  const maxBultos =
                    parsedUxb > 0 ? Math.floor(item['Stock Actual'] / parsedUxb) : 0;
                  const validQty =
                    unitsToDeduct >= 1 &&
                    unitsToDeduct <= item['Stock Actual'] &&
                    (withdrawUnit === 'unidades' || parsedUxb > 0);
                  const previewRemaining = validQty
                    ? item['Stock Actual'] - unitsToDeduct
                    : item['Stock Actual'];
                  const effectiveItemUxb =
                    getSkuUnitsPerCase(items, item.Código, articleCatalog) ||
                    item.unidadesPorBulto ||
                    0;
                  const bultosLabel = formatBultosEquivalent(
                    item['Stock Actual'],
                    effectiveItemUxb
                  );
                  const highlightRow = isWithdrawing
                    ? 'bg-orange-50/60'
                    : item.alertaActiva
                    ? 'bg-red-50/45'
                    : info?.priorityType === 'FEFO_VENCIDO'
                    ? 'bg-red-50/40'
                    : info?.priorityType === 'FEFO_PROXIMO'
                    ? 'bg-amber-50/40'
                    : '';
                  return (
                    <React.Fragment key={item.id}>
                      <tr className={`hover:bg-slate-50/90 transition-colors ${highlightRow}`}>
                        <td className="py-3 px-4 whitespace-nowrap">
                          <div className="font-bold text-slate-900 text-xs">{item.Ubicación}</div>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            <span className="font-mono font-bold text-orange-700 text-sm">
                              {item.Posicion}
                            </span>
                            {isProvisionalPosition(item.Posicion) ? (
                              <span className="px-1.5 py-0.5 rounded bg-violet-100 border border-violet-200 text-[10px] font-extrabold text-violet-950 uppercase tracking-tight">
                                Provisoria
                              </span>
                            ) : (
                              <NivelBadge nivel={item.nivel} posicion={item.Posicion} compact />
                            )}
                          </div>
                        </td>
                        <td className="py-3 px-4 max-w-md">
                          <div className="font-semibold text-slate-900 leading-snug">
                            {item.Descripción || 'Sin descripción'}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 mt-0.5">
                            <span className="font-mono tabular-nums">{item.Código}</span>
                          </div>
                          {item.alertaActiva && (
                            <div className="flex items-center gap-1 text-xs font-bold text-red-700 mt-1">
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                              <span className="truncate">
                                Alerta: {item.alertaMotivo || 'Inconsistencia detectada'}
                              </span>
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap font-mono text-xs tabular-nums">
                          <div className="text-slate-700">Ing: {item['Fecha de Ingreso']}</div>
                          <div
                            className={
                              item['Fecha de Vencimiento']
                                ? 'text-amber-800 font-semibold'
                                : 'text-slate-400'
                            }
                          >
                            Vto: {item['Fecha de Vencimiento'] || '—'}
                          </div>
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap">
                          {renderPriorityFlag(item) ?? (
                            <span className="text-xs text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <div
                            className={`font-mono text-base font-extrabold tabular-nums ${
                              item['Stock Actual'] > 0 ? 'text-slate-950' : 'text-slate-400'
                            }`}
                          >
                            {item['Stock Actual'].toLocaleString('es-AR')}
                          </div>
                          {bultosLabel && (
                            <div className="text-[11px] font-mono font-semibold text-orange-700 tabular-nums">
                              {bultosLabel}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 whitespace-nowrap font-mono text-xs text-slate-500 tabular-nums">
                          {item['Última Actualizacion']}
                        </td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={item['Stock Actual'] <= 0}
                              onClick={() => openWithdrawForItem(item)}
                              className={`min-h-[36px] px-2.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1 transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
                                isWithdrawing
                                  ? 'bg-slate-200 hover:bg-slate-300 text-slate-800'
                                  : 'bg-orange-600 hover:bg-orange-700 text-white'
                              }`}
                              title="Descontar unidades directamente desde Stock"
                            >
                              <Minus className="w-3.5 h-3.5" />
                              <span>{isWithdrawing ? 'Cerrar' : 'Retirar'}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                onJumpToPosition({
                                  ubicacion: item.Ubicación,
                                  posicion: item.Posicion,
                                  codigo: item.Código,
                                  recordId: item.id,
                                })
                              }
                              className="min-h-[36px] px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1 whitespace-nowrap"
                              title="Abrir en Control por Posición"
                            >
                              <span>Operar</span>
                              <ArrowUpRight className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setAlertModalItem(item)}
                              className={`min-h-[36px] px-2.5 rounded-lg text-xs font-bold inline-flex items-center gap-1 transition-colors ${
                                item.alertaActiva
                                  ? 'bg-red-600 hover:bg-red-700 text-white'
                                  : 'bg-slate-100 hover:bg-red-50 text-slate-700 hover:text-red-700'
                              }`}
                              title={
                                item.alertaActiva
                                  ? 'Ver o quitar alerta activa'
                                  : 'Marcar alerta de inconsistencia'
                              }
                            >
                              <AlertTriangle className="w-3.5 h-3.5" />
                              {item.alertaActiva && <span>Alerta</span>}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingItem({ ...item });
                                setEditError(null);
                              }}
                              className="min-h-[36px] min-w-[36px] rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 inline-flex items-center justify-center"
                              title="Editar fila"
                              aria-label="Editar fila"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>

                      {isWithdrawing && (
                        <tr className="bg-orange-50/70">
                          <td colSpan={7} className="px-4 py-3 border-t border-orange-200/80">
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void handleConfirmWithdraw(item);
                              }}
                              className="space-y-2.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-3">
                                <div className="flex flex-wrap items-center gap-2.5">
                                  <span className="text-xs font-extrabold text-orange-950 uppercase tracking-wide">
                                    Descontar de {item.Ubicación} · {item.Posicion}:
                                  </span>

                                  <div className="inline-flex rounded-lg bg-white p-0.5 border border-orange-200">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setWithdrawUnit('unidades');
                                        setWithdrawError(null);
                                      }}
                                      className={`px-2.5 py-1 rounded-md text-xs font-extrabold transition-colors ${
                                        withdrawUnit === 'unidades'
                                          ? 'bg-slate-900 text-white'
                                          : 'text-slate-600 hover:text-slate-900'
                                      }`}
                                    >
                                      Unidades
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setWithdrawUnit('bultos');
                                        setWithdrawQty('1');
                                        setWithdrawError(null);
                                      }}
                                      className={`px-2.5 py-1 rounded-md text-xs font-extrabold transition-colors ${
                                        withdrawUnit === 'bultos'
                                          ? 'bg-orange-600 text-white'
                                          : 'text-slate-600 hover:text-slate-900'
                                      }`}
                                    >
                                      Bultos
                                    </button>
                                  </div>

                                  {withdrawUnit === 'bultos' && parsedUxb > 0 && !editingWithdrawUxb ? (
                                    <div className="flex items-center gap-2 bg-white px-2.5 py-1 rounded-xl border border-orange-200">
                                      <span className="text-xs font-extrabold text-orange-950 font-mono tabular-nums">
                                        × {parsedUxb} u./bulto (Artículos)
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() => setEditingWithdrawUxb(true)}
                                        className="text-[11px] font-bold text-orange-800 hover:text-orange-950 underline"
                                      >
                                        Cambiar
                                      </button>
                                    </div>
                                  ) : withdrawUnit === 'bultos' ? (
                                    <div className="flex items-center gap-1.5 bg-white px-2.5 py-1 rounded-xl border border-orange-300">
                                      <span className="text-[11px] font-bold text-orange-900 whitespace-nowrap">
                                        Unid./bulto:
                                      </span>
                                      <input
                                        type="number"
                                        inputMode="numeric"
                                        min={1}
                                        step={1}
                                        value={withdrawUxbStr}
                                        onChange={(e) => {
                                          setWithdrawUxbStr(e.target.value);
                                          setWithdrawError(null);
                                        }}
                                        placeholder="Ej: 12"
                                        aria-label="Unidades por bulto"
                                        className="w-16 min-h-[30px] px-1.5 rounded-lg border border-slate-200 bg-slate-50 font-mono text-sm font-extrabold text-center text-slate-950 tabular-nums focus:outline-none focus:ring-2 focus:ring-orange-500"
                                      />
                                      {parsedUxb > 0 && (
                                        <button
                                          type="button"
                                          onClick={() => setEditingWithdrawUxb(false)}
                                          className="text-[11px] font-bold text-slate-600 hover:text-slate-900"
                                        >
                                          Listo
                                        </button>
                                      )}
                                    </div>
                                  ) : null}

                                  <div className="flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const curr = Number.parseInt(withdrawQty, 10) || 1;
                                        setWithdrawQty(String(Math.max(1, curr - 1)));
                                        setWithdrawError(null);
                                      }}
                                      className="min-h-[40px] min-w-[40px] rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-900 flex items-center justify-center"
                                      aria-label="Restar 1"
                                    >
                                      <Minus className="w-4 h-4" />
                                    </button>
                                    <input
                                      type="number"
                                      inputMode="numeric"
                                      min={1}
                                      max={
                                        withdrawUnit === 'bultos'
                                          ? Math.max(1, maxBultos)
                                          : item['Stock Actual']
                                      }
                                      step={1}
                                      value={withdrawQty}
                                      onChange={(e) => {
                                        setWithdrawQty(e.target.value);
                                        setWithdrawError(null);
                                      }}
                                      aria-label={
                                        withdrawUnit === 'bultos'
                                          ? 'Cantidad de bultos a retirar'
                                          : 'Cantidad a retirar'
                                      }
                                      className="w-24 min-h-[40px] px-2.5 rounded-xl border border-slate-300 bg-white font-mono text-base font-extrabold text-center text-slate-950 tabular-nums focus:outline-none focus:ring-2 focus:ring-orange-500"
                                    />
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const curr = Number.parseInt(withdrawQty, 10) || 0;
                                        const limit =
                                          withdrawUnit === 'bultos'
                                            ? Math.max(1, maxBultos)
                                            : item['Stock Actual'];
                                        setWithdrawQty(String(Math.min(limit, curr + 1)));
                                        setWithdrawError(null);
                                      }}
                                      className="min-h-[40px] min-w-[40px] rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-900 flex items-center justify-center"
                                      aria-label="Sumar 1"
                                    >
                                      <Plus className="w-4 h-4" />
                                    </button>
                                    {withdrawUnit === 'unidades' ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setWithdrawQty(String(item['Stock Actual']));
                                          setWithdrawError(null);
                                        }}
                                        className="min-h-[40px] px-3 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-xs font-extrabold text-slate-700 whitespace-nowrap tabular-nums"
                                      >
                                        Todo ({item['Stock Actual'].toLocaleString('es-AR')})
                                      </button>
                                    ) : (
                                      parsedUxb > 0 && (
                                        <button
                                          type="button"
                                          disabled={maxBultos <= 0}
                                          onClick={() => {
                                            if (maxBultos > 0) {
                                              setWithdrawQty(String(maxBultos));
                                              setWithdrawError(null);
                                            }
                                          }}
                                          className="min-h-[40px] px-3 rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-xs font-extrabold text-slate-700 whitespace-nowrap tabular-nums disabled:opacity-40"
                                        >
                                          Máx ({maxBultos} b.)
                                        </button>
                                      )
                                    )}
                                  </div>
                                </div>

                                <div className="flex items-center gap-3">
                                  <div className="text-right tabular-nums">
                                    {withdrawUnit === 'bultos' && (
                                      <div className="text-xs font-extrabold text-orange-900">
                                        {parsedUxb > 0
                                          ? `-${unitsToDeduct.toLocaleString('es-AR')} u. (${
                                              Number.isFinite(parsedRaw) && parsedRaw > 0
                                                ? parsedRaw
                                                : 0
                                            } × ${parsedUxb})`
                                          : 'Falta Unid./bulto'}
                                      </div>
                                    )}
                                    <span className="text-xs font-semibold text-slate-700">
                                      Restante:{' '}
                                      <strong
                                        className={`font-mono text-sm ${
                                          validQty ? 'text-slate-950' : 'text-red-700'
                                        }`}
                                      >
                                        {validQty
                                          ? `${previewRemaining.toLocaleString('es-AR')} u.`
                                          : 'Excede stock'}
                                      </strong>
                                    </span>
                                  </div>
                                  <button
                                    type="submit"
                                    disabled={isSavingWithdraw || !validQty}
                                    className="min-h-[40px] px-4 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-xs font-extrabold inline-flex items-center gap-1.5 disabled:opacity-40 whitespace-nowrap"
                                  >
                                    <CheckCircle2 className="w-4 h-4" />
                                    <span>
                                      {isSavingWithdraw
                                        ? 'Guardando...'
                                        : withdrawUnit === 'bultos' && validQty
                                        ? `Descontar ${unitsToDeduct.toLocaleString('es-AR')} u.`
                                        : 'Confirmar descuento'}
                                    </span>
                                  </button>
                                </div>
                              </div>

                              {isDepositoLocation(item.Ubicación) && (
                                <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 space-y-2">
                                  <div className="flex items-center gap-2 text-xs text-red-900">
                                    <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                                    <span className="font-bold">
                                      Retiro desde DEPÓSITO: quedará registrada una alerta automática en Control.
                                    </span>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {DEPOSITO_WITHDRAWAL_REASONS.map((reason) => {
                                      const active = withdrawDepositoReason === reason;
                                      return (
                                        <button
                                          key={reason}
                                          type="button"
                                          onClick={() =>
                                            setWithdrawDepositoReason(active ? '' : reason)
                                          }
                                          className={`px-2 py-1 rounded-lg border text-[11px] font-bold transition-colors ${
                                            active
                                              ? 'bg-red-600 border-red-600 text-white'
                                              : 'bg-white border-red-200 text-red-900 hover:bg-red-100'
                                          }`}
                                        >
                                          {reason}
                                        </button>
                                      );
                                    })}
                                    <input
                                      type="text"
                                      value={withdrawDepositoReason}
                                      onChange={(e) => setWithdrawDepositoReason(e.target.value)}
                                      placeholder="Motivo del retiro (opcional)..."
                                      className="flex-1 min-w-[200px] min-h-[34px] px-2.5 rounded-lg border border-red-200 bg-white text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500"
                                    />
                                  </div>
                                </div>
                              )}

                              {withdrawError && (
                                <p className="text-xs font-bold text-red-700">{withdrawError}</p>
                              )}
                            </form>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Results: Mobile Stacked Cards */}
      <section className="md:hidden space-y-2.5">
        {pageItems.length === 0 ? (
          <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-sm text-slate-500">
            No se encontraron registros con los filtros actuales.
          </div>
        ) : (
          pageItems.map((item) => {
            const isWithdrawing = withdrawingItemId === item.id;
            const parsedRaw = Number.parseInt(withdrawQty, 10);
            const parsedUxb = Math.max(0, Number.parseInt(withdrawUxbStr || '0', 10) || 0);
            const unitsToDeduct = toUnitsFromInput(
              Number.isFinite(parsedRaw) ? parsedRaw : 0,
              withdrawUnit,
              parsedUxb
            );
            const maxBultos = parsedUxb > 0 ? Math.floor(item['Stock Actual'] / parsedUxb) : 0;
            const validQty =
              unitsToDeduct >= 1 &&
              unitsToDeduct <= item['Stock Actual'] &&
              (withdrawUnit === 'unidades' || parsedUxb > 0);
            const previewRemaining = validQty
              ? item['Stock Actual'] - unitsToDeduct
              : item['Stock Actual'];
            const effectiveItemUxb =
              getSkuUnitsPerCase(items, item.Código, articleCatalog) ||
              item.unidadesPorBulto ||
              0;
            const bultosLabel = formatBultosEquivalent(
              item['Stock Actual'],
              effectiveItemUxb
            );

            return (
              <div
                key={item.id}
                className={`rounded-2xl border p-3.5 space-y-2.5 ${
                  isWithdrawing
                    ? 'bg-orange-50/45 border-orange-300'
                    : item.alertaActiva
                    ? 'bg-red-50/35 border-red-300'
                    : 'bg-white border-slate-200'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-bold text-slate-900">{item.Ubicación}</span>
                      <span className="text-slate-300">·</span>
                      <span className="font-mono text-sm font-extrabold text-orange-700">
                        {item.Posicion}
                      </span>
                      {isProvisionalPosition(item.Posicion) ? (
                        <span className="px-1.5 py-0.5 rounded bg-violet-100 border border-violet-200 text-[10px] font-extrabold text-violet-950 uppercase tracking-tight">
                          Provisoria
                        </span>
                      ) : (
                        <NivelBadge nivel={item.nivel} posicion={item.Posicion} compact />
                      )}
                      {renderPriorityFlag(item)}
                    </div>
                    <p className="text-sm font-bold text-slate-900 mt-1 leading-snug">
                      {item.Descripción || 'Sin descripción'}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <div
                      className={`font-mono text-xl font-extrabold tabular-nums leading-none ${
                        item['Stock Actual'] > 0 ? 'text-slate-950' : 'text-slate-400'
                      }`}
                    >
                      {item['Stock Actual'].toLocaleString('es-AR')}
                    </div>
                    <span className="text-[11px] font-semibold text-slate-500">u.</span>
                    {bultosLabel && (
                      <div className="text-[10px] font-mono font-semibold text-orange-700 tabular-nums">
                        {bultosLabel}
                      </div>
                    )}
                  </div>
                </div>

                {item.alertaActiva && (
                  <div className="flex items-center gap-1.5 text-xs font-bold text-red-700">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span className="break-words">
                      Alerta: {item.alertaMotivo || 'Inconsistencia detectada'}
                    </span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-600 font-mono tabular-nums">
                  <span className="font-semibold text-slate-800">{item.Código}</span>
                  <span>·</span>
                  <span>Ing {item['Fecha de Ingreso']}</span>
                  {item['Fecha de Vencimiento'] && (
                    <>
                      <span>·</span>
                      <span className="text-amber-800 font-bold">
                        Vto {item['Fecha de Vencimiento']}
                      </span>
                    </>
                  )}
                </div>

                <div className="space-y-2 pt-2 border-t border-slate-100">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 text-[11px] font-mono text-slate-400 tabular-nums truncate">
                      <Clock className="w-3 h-3 shrink-0" />
                      <span className="truncate">{item['Última Actualizacion']}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingItem({ ...item });
                        setEditError(null);
                      }}
                      className="min-h-[34px] px-2.5 rounded-lg bg-slate-100 text-slate-700 text-xs font-bold inline-flex items-center gap-1 shrink-0"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                      <span>Editar</span>
                    </button>
                  </div>

                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      type="button"
                      disabled={item['Stock Actual'] <= 0}
                      onClick={() => openWithdrawForItem(item)}
                      className={`min-h-[42px] px-2 rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-1 whitespace-nowrap disabled:opacity-40 ${
                        isWithdrawing
                          ? 'bg-slate-200 text-slate-800'
                          : 'bg-orange-600 text-white'
                      }`}
                    >
                      <Minus className="w-3.5 h-3.5 shrink-0" />
                      <span>{isWithdrawing ? 'Cerrar' : 'Retirar'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        onJumpToPosition({
                          ubicacion: item.Ubicación,
                          posicion: item.Posicion,
                          codigo: item.Código,
                          recordId: item.id,
                        })
                      }
                      className="min-h-[42px] px-2 rounded-xl bg-slate-900 text-white text-xs font-extrabold inline-flex items-center justify-center gap-1 whitespace-nowrap"
                    >
                      <span>Operar</span>
                      <ArrowUpRight className="w-3.5 h-3.5 shrink-0" />
                    </button>

                    <button
                      type="button"
                      onClick={() => setAlertModalItem(item)}
                      className={`min-h-[42px] px-2 rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-1 whitespace-nowrap ${
                        item.alertaActiva
                          ? 'bg-red-600 text-white'
                          : 'bg-slate-100 text-slate-700'
                      }`}
                    >
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span>{item.alertaActiva ? 'Con alerta' : 'Alerta'}</span>
                    </button>
                  </div>
                </div>

                {/* Inline Deduction Form on Mobile */}
                {isWithdrawing && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleConfirmWithdraw(item);
                    }}
                    className="pt-2.5 border-t border-orange-200/80 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="inline-flex rounded-lg bg-white p-0.5 border border-orange-200">
                        <button
                          type="button"
                          onClick={() => {
                            setWithdrawUnit('unidades');
                            setWithdrawError(null);
                          }}
                          className={`px-2.5 py-1 rounded-md text-xs font-extrabold transition-colors ${
                            withdrawUnit === 'unidades'
                              ? 'bg-slate-900 text-white'
                              : 'text-slate-600'
                          }`}
                        >
                          Unidades
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setWithdrawUnit('bultos');
                            setWithdrawQty('1');
                            setWithdrawError(null);
                          }}
                          className={`px-2.5 py-1 rounded-md text-xs font-extrabold transition-colors ${
                            withdrawUnit === 'bultos'
                              ? 'bg-orange-600 text-white'
                              : 'text-slate-600'
                          }`}
                        >
                          Bultos
                        </button>
                      </div>

                      {withdrawUnit === 'bultos' && parsedUxb > 0 && !editingWithdrawUxb ? (
                        <div className="flex items-center gap-1.5 bg-white px-2 py-1 rounded-xl border border-orange-200">
                          <span className="text-[11px] font-extrabold text-orange-950 font-mono tabular-nums">
                            ×{parsedUxb} u. (Art.)
                          </span>
                          <button
                            type="button"
                            onClick={() => setEditingWithdrawUxb(true)}
                            className="text-[11px] font-bold text-orange-800 underline"
                          >
                            Cambiar
                          </button>
                        </div>
                      ) : withdrawUnit === 'bultos' ? (
                        <div className="flex items-center gap-1.5 bg-white px-2 py-1 rounded-xl border border-orange-300">
                          <span className="text-[11px] font-bold text-orange-900">Unid./b:</span>
                          <input
                            type="number"
                            inputMode="numeric"
                            min={1}
                            step={1}
                            value={withdrawUxbStr}
                            onChange={(e) => {
                              setWithdrawUxbStr(e.target.value);
                              setWithdrawError(null);
                            }}
                            placeholder="12"
                            aria-label="Unidades por bulto"
                            className="w-14 min-h-[30px] px-1 rounded-lg border border-slate-200 bg-slate-50 font-mono text-sm font-extrabold text-center text-slate-950 tabular-nums"
                          />
                          {parsedUxb > 0 && (
                            <button
                              type="button"
                              onClick={() => setEditingWithdrawUxb(false)}
                              className="text-[11px] font-bold text-slate-600"
                            >
                              OK
                            </button>
                          )}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            const curr = Number.parseInt(withdrawQty, 10) || 1;
                            setWithdrawQty(String(Math.max(1, curr - 1)));
                            setWithdrawError(null);
                          }}
                          className="min-h-[44px] min-w-[44px] rounded-xl bg-white border border-slate-300 text-slate-900 flex items-center justify-center"
                          aria-label="Restar 1"
                        >
                          <Minus className="w-4 h-4" />
                        </button>
                        <input
                          type="number"
                          inputMode="numeric"
                          min={1}
                          max={
                            withdrawUnit === 'bultos'
                              ? Math.max(1, maxBultos)
                              : item['Stock Actual']
                          }
                          step={1}
                          value={withdrawQty}
                          onChange={(e) => {
                            setWithdrawQty(e.target.value);
                            setWithdrawError(null);
                          }}
                          aria-label={
                            withdrawUnit === 'bultos'
                              ? 'Cantidad de bultos a retirar'
                              : 'Cantidad a retirar'
                          }
                          className="w-20 min-h-[44px] px-2 rounded-xl border border-slate-300 bg-white font-mono text-base font-extrabold text-center text-slate-950 tabular-nums focus:outline-none focus:ring-2 focus:ring-orange-500"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const curr = Number.parseInt(withdrawQty, 10) || 0;
                            const limit =
                              withdrawUnit === 'bultos'
                                ? Math.max(1, maxBultos)
                                : item['Stock Actual'];
                            setWithdrawQty(String(Math.min(limit, curr + 1)));
                            setWithdrawError(null);
                          }}
                          className="min-h-[44px] min-w-[44px] rounded-xl bg-white border border-slate-300 text-slate-900 flex items-center justify-center"
                          aria-label="Sumar 1"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      </div>

                      {withdrawUnit === 'unidades' ? (
                        <button
                          type="button"
                          onClick={() => {
                            setWithdrawQty(String(item['Stock Actual']));
                            setWithdrawError(null);
                          }}
                          className="min-h-[44px] px-3 rounded-xl bg-white border border-slate-300 text-xs font-extrabold text-slate-700 whitespace-nowrap tabular-nums"
                        >
                          Todo ({item['Stock Actual'].toLocaleString('es-AR')})
                        </button>
                      ) : (
                        parsedUxb > 0 && (
                          <button
                            type="button"
                            disabled={maxBultos <= 0}
                            onClick={() => {
                              if (maxBultos > 0) {
                                setWithdrawQty(String(maxBultos));
                                setWithdrawError(null);
                              }
                            }}
                            className="min-h-[44px] px-3 rounded-xl bg-white border border-slate-300 text-xs font-extrabold text-slate-700 whitespace-nowrap tabular-nums disabled:opacity-40"
                          >
                            Máx ({maxBultos} b.)
                          </button>
                        )
                      )}
                    </div>

                    {withdrawUnit === 'bultos' && (
                      <p className="text-xs font-extrabold text-orange-900 tabular-nums">
                        {parsedUxb > 0
                          ? `Se descontarán ${unitsToDeduct.toLocaleString('es-AR')} unidades (${
                              Number.isFinite(parsedRaw) && parsedRaw > 0 ? parsedRaw : 0
                            } bultos × ${parsedUxb})`
                          : 'Ingresá cuántas unidades trae el bulto para calcular.'}
                      </p>
                    )}

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-700 tabular-nums">
                        Restante:{' '}
                        <strong
                          className={`font-mono text-sm ${
                            validQty ? 'text-slate-950' : 'text-red-700'
                          }`}
                        >
                          {validQty ? `${previewRemaining.toLocaleString('es-AR')} u.` : 'Excede'}
                        </strong>
                      </span>
                      <button
                        type="submit"
                        disabled={isSavingWithdraw || !validQty}
                        className="min-h-[44px] px-4 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-xs font-extrabold inline-flex items-center gap-1.5 disabled:opacity-40 whitespace-nowrap"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        <span>
                          {isSavingWithdraw
                            ? 'Guardando...'
                            : withdrawUnit === 'bultos' && validQty
                            ? `Descontar ${unitsToDeduct.toLocaleString('es-AR')} u.`
                            : 'Confirmar descuento'}
                        </span>
                      </button>
                    </div>

                    {isDepositoLocation(item.Ubicación) && (
                      <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 space-y-2">
                        <div className="flex items-start gap-1.5 text-xs text-red-900">
                          <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                          <p className="font-bold leading-snug">
                            Retiro de DEPÓSITO: genera alerta automática en Control.
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {DEPOSITO_WITHDRAWAL_REASONS.map((reason) => {
                            const active = withdrawDepositoReason === reason;
                            return (
                              <button
                                key={reason}
                                type="button"
                                onClick={() => setWithdrawDepositoReason(active ? '' : reason)}
                                className={`px-2 py-1 rounded-lg border text-[11px] font-bold ${
                                  active
                                    ? 'bg-red-600 border-red-600 text-white'
                                    : 'bg-white border-red-200 text-red-900'
                                }`}
                              >
                                {reason}
                              </button>
                            );
                          })}
                        </div>
                        <input
                          type="text"
                          value={withdrawDepositoReason}
                          onChange={(e) => setWithdrawDepositoReason(e.target.value)}
                          placeholder="Motivo del retiro (opcional)..."
                          className="w-full min-h-[38px] px-2.5 rounded-lg border border-red-200 bg-white text-xs text-slate-900 placeholder:text-slate-400"
                        />
                      </div>
                    )}

                    {withdrawError && (
                      <p className="text-xs font-bold text-red-700">{withdrawError}</p>
                    )}
                  </form>
                )}
              </div>
            );
          })
        )}
      </section>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between bg-white rounded-2xl border border-slate-200 px-4 py-2.5">
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="min-h-[44px] px-3.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm inline-flex items-center gap-1 disabled:opacity-40"
          >
            <ChevronLeft className="w-4 h-4" />
            <span>Anterior</span>
          </button>

          <span className="text-xs sm:text-sm font-semibold text-slate-700 tabular-nums">
            Página <strong className="font-mono text-slate-950">{safePage}</strong> de{' '}
            <strong className="font-mono text-slate-950">{totalPages}</strong>
          </span>

          <button
            type="button"
            disabled={safePage >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="min-h-[44px] px-3.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm inline-flex items-center gap-1 disabled:opacity-40"
          >
            <span>Siguiente</span>
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Edit Row Modal */}
      {editingItem && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/70 backdrop-blur-sm p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Editar registro de inventario"
        >
          <div className="w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-2xl border border-slate-200 shadow-2xl overflow-hidden max-h-[92dvh] flex flex-col">
            <div className="px-4 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold">Editar registro</h3>
                <p className="text-xs text-slate-300 font-mono">ID: {editingItem.id}</p>
              </div>
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="min-h-[44px] min-w-[44px] rounded-lg bg-slate-800 hover:bg-slate-700 flex items-center justify-center"
                aria-label="Cerrar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="p-4 space-y-3 overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Ubicación
                  </label>
                  <input
                    type="text"
                    required
                    value={editingItem.Ubicación}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, Ubicación: e.target.value })
                    }
                    className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 text-sm font-bold uppercase"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Posición
                  </label>
                  <input
                    type="text"
                    required
                    value={editingItem.Posicion}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, Posicion: e.target.value })
                    }
                    className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 font-mono text-sm font-bold uppercase"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                  Código
                </label>
                <input
                  type="text"
                  required
                  value={editingItem.Código}
                  onChange={(e) => setEditingItem({ ...editingItem, Código: e.target.value })}
                  className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 font-mono text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                  Descripción
                </label>
                <input
                  type="text"
                  required
                  value={editingItem.Descripción}
                  onChange={(e) =>
                    setEditingItem({ ...editingItem, Descripción: e.target.value })
                  }
                  className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 text-sm"
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Marca
                  </label>
                  <input
                    type="text"
                    value={editingItem.MARCA}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, MARCA: e.target.value })
                    }
                    placeholder="Ej: SOFTYS"
                    className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 text-xs font-bold uppercase"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Submarca
                  </label>
                  <input
                    type="text"
                    value={editingItem.SUBMARCA}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, SUBMARCA: e.target.value })
                    }
                    placeholder="Ej: BABYSEC"
                    className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 text-xs font-bold uppercase"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Rubro
                  </label>
                  <input
                    type="text"
                    value={editingItem.RUBRO}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, RUBRO: e.target.value })
                    }
                    placeholder="Ej: PAÑALES"
                    className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 text-xs font-bold uppercase"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Sub Rubro
                  </label>
                  <input
                    type="text"
                    value={editingItem['SUB RUBRO']}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, 'SUB RUBRO': e.target.value })
                    }
                    placeholder="Ej: AEROSOL"
                    className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 text-xs font-bold uppercase"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Ingreso
                  </label>
                  <input
                    type="date"
                    value={editingItem['Fecha de Ingreso']}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, 'Fecha de Ingreso': e.target.value })
                    }
                    className="w-full min-h-[44px] px-2 rounded-xl border border-slate-300 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Vencimiento
                  </label>
                  <input
                    type="date"
                    value={editingItem['Fecha de Vencimiento']}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, 'Fecha de Vencimiento': e.target.value })
                    }
                    className="w-full min-h-[44px] px-2 rounded-xl border border-slate-300 font-mono text-xs"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Stock (u.)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    required
                    value={editingItem['Stock Actual']}
                    onChange={(e) =>
                      setEditingItem({
                        ...editingItem,
                        'Stock Actual': Math.max(0, Number.parseInt(e.target.value || '0', 10) || 0),
                      })
                    }
                    className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 font-mono text-base font-bold text-right tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Unidades por bulto (código)
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={editingItem.unidadesPorBulto || ''}
                    onChange={(e) =>
                      setEditingItem({
                        ...editingItem,
                        unidadesPorBulto: Math.max(
                          0,
                          Number.parseInt(e.target.value || '0', 10) || 0
                        ),
                      })
                    }
                    placeholder="Ej: 12"
                    className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 font-mono text-sm font-bold tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-600 uppercase mb-1">
                    Nivel de posición
                  </label>
                  <select
                    value={
                      editingItem.nivel !== null && editingItem.nivel !== undefined
                        ? String(editingItem.nivel)
                        : ''
                    }
                    onChange={(e) =>
                      setEditingItem({
                        ...editingItem,
                        nivel: e.target.value === '' ? null : Number.parseInt(e.target.value, 10),
                      })
                    }
                    className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-900"
                  >
                    <option value="">Sin nivel asignado</option>
                    <option value="0">Nivel 0 — Piso (acceso directo)</option>
                    <option value="1">Nivel 1 — Primer nivel</option>
                    <option value="2">Nivel 2 — Altura (requiere 3°)</option>
                    <option value="3">Nivel 3 — Depósito alto (3°)</option>
                  </select>
                </div>
              </div>

              {editError && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs font-semibold text-red-800 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{editError}</span>
                </div>
              )}

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingItem(null)}
                  className="flex-1 min-h-[48px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={isSavingEdit}
                  className="flex-1 min-h-[48px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-sm disabled:opacity-40"
                >
                  {isSavingEdit ? 'Guardando...' : 'Guardar cambios'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <BarcodeScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onDetected={(code) => {
          setQuery(code);
          setPage(1);
        }}
        title="Escanear código para buscar en stock"
      />

      <AlertFlagModal
        item={alertModalItem}
        onClose={() => setAlertModalItem(null)}
        onSaved={(updated, action) => {
          onUpsertItem(updated);
          const msg =
            action === 'activated'
              ? `Alerta activada en ${updated.Ubicación} · ${updated.Posicion}: ${updated.alertaMotivo}`
              : `Alerta resuelta en ${updated.Ubicación} · ${updated.Posicion}.`;
          setToastMsg(msg);
          setTimeout(() => setToastMsg(null), 4000);
        }}
      />
    </div>
  );
};
