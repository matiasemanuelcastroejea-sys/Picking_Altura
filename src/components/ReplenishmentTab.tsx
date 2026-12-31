import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpRight,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FileSpreadsheet,
  Filter,
  Minus,
  PackageCheck,
  Plus,
  RotateCcw,
  Search,
  Truck,
  Upload,
  X,
} from 'lucide-react';
import type {
  ExternalReplenisherRule,
  InventoryItem,
  QuantityInputUnit,
  ReplenishmentActorType,
  ReplenishmentShift,
  ScheduledReplenishment,
} from '../types';
import type { ArticleCatalogEntry } from '../lib/csv';
import { compareFefoFifo, formatTimestamp, parseISODateToEpoch } from '../lib/fifo';
import { formatBultosEquivalent, getSkuUnitsPerCase, toUnitsFromInput } from '../lib/bultos';
import {
  buildReplenishmentExcelRows,
  exportReplenishmentExcel,
} from '../lib/replenishmentExport';
import {
  evaluateScopeProductsAndLevel2,
  formatScopeLabel,
  getRelativeDateLabel,
  getShiftLabel,
  getTodayISO,
  getTomorrowISO,
} from '../lib/replenishmentSchedule';
import { isSheetWriteCancelled, putInventoryItem } from '../lib/db';
import { logUserActivity } from '../lib/activityLog';
import {
  buildDepositoWithdrawalAlertMotivo,
  DEPOSITO_WITHDRAWAL_REASONS,
  getEffectiveNivel,
  isDepositoLocation,
  isProvisionalPosition,
} from '../lib/warehouseRules';
import { AlertFlagModal } from './AlertFlagModal';
import { NivelBadge } from './NivelBadge';
import { ReplenishmentScheduleSection } from './ReplenishmentScheduleSection';

interface ReplenishmentTabProps {
  items: InventoryItem[];
  articleCatalog?: Map<string, ArticleCatalogEntry>;
  scheduledReplenishments: ScheduledReplenishment[];
  externalReplenisherRules: ExternalReplenisherRule[];
  onSaveSchedule: (
    nextPlans: ScheduledReplenishment[],
    nextExternalRules: ExternalReplenisherRule[]
  ) => Promise<void>;
  onUpsertItem: (item: InventoryItem) => void;
  onUpdateUnitsPerCase: (codigo: string, uxb: number) => Promise<void>;
  onJumpToPosition: (target: { ubicacion: string; posicion: string; codigo: string; recordId: string }) => void;
  onOpenControlLevel2?: () => void;
  onTriggerImportBase: () => void;
}

interface ProductGroup {
  groupKey: string;
  codigo: string;
  descripcion: string;
  marca: string;
  submarca: string;
  rubro: string;
  subrubro: string;
  activePositions: InventoryItem[];
  zeroPositionsCount: number;
  totalStock: number;
  earliestIngreso: string;
  earliestIngresoEpoch: number | null;
  earliestExpiry: string;
  isRestockAlert: boolean;
  restockReason: string;
}

const PAGE_SIZE = 40;
const UNCLASSIFIED_VALUE = '__SIN_CLASIFICAR__';

function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export const ReplenishmentTab: React.FC<ReplenishmentTabProps> = ({
  items,
  articleCatalog,
  scheduledReplenishments,
  externalReplenisherRules,
  onSaveSchedule,
  onUpsertItem,
  onUpdateUnitsPerCase,
  onJumpToPosition,
  onOpenControlLevel2,
  onTriggerImportBase,
}) => {
  const [activeSubView, setActiveSubView] = useState<'operar' | 'programadas' | 'externos'>(
    'operar'
  );
  const [showScheduleForm, setShowScheduleForm] = useState(false);
  const [schedDate, setSchedDate] = useState<string>(() => getTomorrowISO());
  const [schedShift, setSchedShift] = useState<ReplenishmentShift>('MANANA');
  const [schedActor, setSchedActor] = useState<ReplenishmentActorType>('INTERNO');
  const [schedResponsable, setSchedResponsable] = useState<string>('');
  const [schedNotas, setSchedNotas] = useState<string>('');
  const [isSavingSchedule, setIsSavingSchedule] = useState(false);

  const [selectedMarca, setSelectedMarca] = useState<string>('');
  const [selectedSubmarca, setSelectedSubmarca] = useState<string>('');
  const [selectedRubro, setSelectedRubro] = useState<string>('');
  const [selectedSubrubro, setSelectedSubrubro] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [recentDays, setRecentDays] = useState<number>(7);
  const [onlyRestockAlerts, setOnlyRestockAlerts] = useState<boolean>(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [page, setPage] = useState<number>(1);

  // Inline withdrawal state (deduct stock directly without leaving this tab)
  const [withdrawingPosId, setWithdrawingPosId] = useState<string | null>(null);
  const [withdrawUnit, setWithdrawUnit] = useState<QuantityInputUnit>('unidades');
  const [withdrawUxbStr, setWithdrawUxbStr] = useState<string>('');
  const [editingWithdrawUxb, setEditingWithdrawUxb] = useState<boolean>(false);
  const [withdrawQty, setWithdrawQty] = useState<string>('1');
  const [withdrawDepositoReason, setWithdrawDepositoReason] = useState<string>('');
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [isSavingWithdraw, setIsSavingWithdraw] = useState<boolean>(false);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [alertModalItem, setAlertModalItem] = useState<InventoryItem | null>(null);

  const openWithdrawForPosition = (pos: InventoryItem) => {
    if (withdrawingPosId === pos.id) {
      setWithdrawingPosId(null);
      setWithdrawDepositoReason('');
      setEditingWithdrawUxb(false);
      setWithdrawError(null);
      return;
    }
    const skuUxb =
      getSkuUnitsPerCase(items, pos.Código, articleCatalog) ||
      (pos.unidadesPorBulto && pos.unidadesPorBulto > 0 ? pos.unidadesPorBulto : 0);
    setWithdrawingPosId(pos.id);
    setWithdrawUnit('unidades');
    setWithdrawUxbStr(skuUxb > 0 ? String(skuUxb) : '');
    setEditingWithdrawUxb(false);
    setWithdrawQty('1');
    setWithdrawDepositoReason('');
    setWithdrawError(null);
  };

  const handleConfirmWithdraw = async (pos: InventoryItem) => {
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
    if (unitsToDeduct > pos['Stock Actual']) {
      setWithdrawError(
        `No podés descontar ${unitsToDeduct.toLocaleString('es-AR')} u.${
          withdrawUnit === 'bultos' ? ` (${parsedRaw} bultos × ${parsedUxb})` : ''
        }: solo hay ${pos['Stock Actual'].toLocaleString('es-AR')} u. disponibles en ${pos.Ubicación} · ${pos.Posicion}.`
      );
      return;
    }

    setIsSavingWithdraw(true);
    try {
      const nowTs = formatTimestamp();
      const remaining = pos['Stock Actual'] - unitsToDeduct;
      const resolvedUxb = parsedUxb > 0 ? parsedUxb : pos.unidadesPorBulto ?? 0;
      const bultoDetail =
        withdrawUnit === 'bultos'
          ? ` (${parsedRaw} ${parsedRaw === 1 ? 'bulto' : 'bultos'} × ${parsedUxb})`
          : '';
      const fromDeposito = isDepositoLocation(pos.Ubicación);
      const updated: InventoryItem = {
        ...pos,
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
                pos.alertaMotivo
              ),
              alertaFecha: nowTs,
            }
          : {}),
      };
      const saved = await putInventoryItem(updated);
      logUserActivity({
        modulo: 'Reposición',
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
      if (resolvedUxb > 0 && resolvedUxb !== (pos.unidadesPorBulto ?? 0)) {
        await onUpdateUnitsPerCase(pos.Código, resolvedUxb);
      }
      setWithdrawingPosId(null);
      setWithdrawQty('1');
      setWithdrawDepositoReason('');
      const msg = `Descontadas ${unitsToDeduct.toLocaleString('es-AR')} u.${bultoDetail} de ${pos.Ubicación} · ${pos.Posicion} — Stock restante: ${remaining.toLocaleString('es-AR')} u.${
        fromDeposito ? ' · Alerta de Retiro de Depósito generada' : ''
      }`;
      setToast({ type: 'success', text: msg });
      window.setTimeout(() => {
        setToast((curr) => (curr?.text === msg ? null : curr));
      }, 5000);
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      setWithdrawError(err instanceof Error ? err.message : 'No se pudo guardar el descuento.');
    } finally {
      setIsSavingWithdraw(false);
    }
  };

  // Detect whether the currently loaded DB has any taxonomy columns populated
  const hasTaxonomyData = useMemo(() => {
    return items.some(
      (i) =>
        Boolean(i.MARCA?.trim()) ||
        Boolean(i.SUBMARCA?.trim()) ||
        Boolean(i.RUBRO?.trim()) ||
        Boolean(i['SUB RUBRO']?.trim())
    );
  }, [items]);

  // Reference epoch for "fecha de ingreso reciente":
  // Anchored to the latest Fecha de Ingreso present in the warehouse database
  const referenceEpoch = useMemo(() => {
    const now = new Date();
    const todayEpoch = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    let maxEpoch = 0;
    for (const item of items) {
      if (item['Stock Actual'] <= 0) continue;
      const e = parseISODateToEpoch(item['Fecha de Ingreso']);
      if (e !== null && e > maxEpoch) {
        maxEpoch = e;
      }
    }
    return maxEpoch > 0 ? maxEpoch : todayEpoch;
  }, [items]);

  const referenceDateLabel = useMemo(() => {
    const d = new Date(referenceEpoch);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }, [referenceEpoch]);

  // Group all inventory items by product (SKU) and evaluate FIFO order + out-of-stock replenishment flag
  const allProducts = useMemo<ProductGroup[]>(() => {
    const map = new Map<string, InventoryItem[]>();

    for (const item of items) {
      const code = item.Código?.trim();
      const key =
        code && code !== 'NO DISPONIBLE' && code !== 'ADMIN'
          ? code
          : `DESC::${(item.Descripción || item.id).trim().toUpperCase()}`;
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
      }
      list.push(item);
    }

    const groups: ProductGroup[] = [];
    const windowMs = recentDays * 86_400_000;

    for (const [groupKey, records] of map.entries()) {
      const activePositions = records
        .filter((r) => r['Stock Actual'] > 0)
        .sort(compareFefoFifo);

      // Replenishment view only lists products with available warehouse stock to pull
      if (activePositions.length === 0) continue;

      const zeroPositions = records.filter((r) => r['Stock Actual'] <= 0);

      // Extract representative metadata (preferring non-empty taxonomy fields across any record of this SKU)
      const firstActive = activePositions[0];
      const codigo = firstActive.Código?.trim() || '';
      const descripcion =
        records.find((r) => r.Descripción?.trim())?.Descripción?.trim() || 'Sin descripción';
      const marca = records.find((r) => r.MARCA?.trim())?.MARCA?.trim() || '';
      const submarca = records.find((r) => r.SUBMARCA?.trim())?.SUBMARCA?.trim() || '';
      const rubro = records.find((r) => r.RUBRO?.trim())?.RUBRO?.trim() || '';
      const subrubro = records.find((r) => r['SUB RUBRO']?.trim())?.['SUB RUBRO']?.trim() || '';

      const totalStock = activePositions.reduce((sum, r) => sum + r['Stock Actual'], 0);

      // Earliest Fecha de Ingreso among active stock positions
      let earliestActiveEpoch: number | null = null;
      let earliestActiveDate = '';
      for (const pos of activePositions) {
        const e = parseISODateToEpoch(pos['Fecha de Ingreso']);
        if (e !== null && (earliestActiveEpoch === null || e < earliestActiveEpoch)) {
          earliestActiveEpoch = e;
          earliestActiveDate = pos['Fecha de Ingreso'];
        }
      }

      // Check if ANY older position exists for this product (earlier than the recency window)
      const hasOlderActivePosition = activePositions.some((pos) => {
        const e = parseISODateToEpoch(pos['Fecha de Ingreso']);
        return e !== null && referenceEpoch - e > windowMs;
      });

      const hasOlderRegisteredRecord = records.some((pos) => {
        const e = parseISODateToEpoch(pos['Fecha de Ingreso']);
        return e !== null && earliestActiveEpoch !== null && e < earliestActiveEpoch;
      });

      const isEarliestRecent =
        earliestActiveEpoch !== null &&
        referenceEpoch - earliestActiveEpoch >= 0 &&
        referenceEpoch - earliestActiveEpoch <= windowMs;

      // Highlight as "estaba en falta -> reponer" when:
      // 1) Earliest active stock has a recent Fecha de Ingreso (within recentDays)
      // 2) There is NO older active position carrying prior stock
      // (And explicitly indicate whether there was no older position registered at all vs prior position depleted to 0)
      const isRestockAlert = isEarliestRecent && !hasOlderActivePosition;

      let restockReason = '';
      if (isRestockAlert) {
        if (!hasOlderRegisteredRecord) {
          restockReason = `Ingreso reciente (${earliestActiveDate}) sin posición anterior registrada — Estaba en falta`;
        } else {
          restockReason = `Ingreso reciente (${earliestActiveDate}) · Posición anterior agotada en 0 u. — Estaba en falta`;
        }
      }

      groups.push({
        groupKey,
        codigo,
        descripcion,
        marca,
        submarca,
        rubro,
        subrubro,
        activePositions,
        zeroPositionsCount: zeroPositions.length,
        totalStock,
        earliestIngreso: earliestActiveDate || firstActive['Fecha de Ingreso'],
        earliestIngresoEpoch: earliestActiveEpoch,
        earliestExpiry: firstActive['Fecha de Vencimiento'] || '',
        isRestockAlert,
        restockReason,
      });
    }

    // Sort: Restock alerts FIRST (most recent first), then normal products by earliest FIFO / description
    groups.sort((a, b) => {
      if (a.isRestockAlert !== b.isRestockAlert) {
        return a.isRestockAlert ? -1 : 1;
      }
      if (a.isRestockAlert && b.isRestockAlert) {
        const ea = a.earliestIngresoEpoch ?? 0;
        const eb = b.earliestIngresoEpoch ?? 0;
        if (ea !== eb) return eb - ea;
      }
      return a.descripcion.localeCompare(b.descripcion);
    });

    return groups;
  }, [items, recentDays, referenceEpoch]);

  // Todas las marcas del depósito (para el formulario de Externos en la sub-pestaña Agenda)
  const allMarcaOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of allProducts) {
      if (!p.marca) continue;
      counts.set(p.marca, (counts.get(p.marca) || 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [allProducts]);

  // Filtros cruzados bidireccionales: Marca <-> Submarca <-> Rubro <-> Sub Rubro
  // Cada selector filtra sus opciones usando los otros 3 filtros activos.
  const matchesMarca = (p: { marca: string }, marca: string): boolean => {
    if (!marca) return true;
    if (marca === UNCLASSIFIED_VALUE) return !p.marca;
    return p.marca === marca;
  };

  const { marcaOptions, unclassifiedMarcaCount } = useMemo(() => {
    const counts = new Map<string, number>();
    let unclassified = 0;
    for (const p of allProducts) {
      if (selectedSubmarca && p.submarca !== selectedSubmarca) continue;
      if (selectedRubro && p.rubro !== selectedRubro) continue;
      if (selectedSubrubro && p.subrubro !== selectedSubrubro) continue;
      if (!p.marca) {
        unclassified++;
        continue;
      }
      counts.set(p.marca, (counts.get(p.marca) || 0) + 1);
    }
    return {
      marcaOptions: Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0])),
      unclassifiedMarcaCount: unclassified,
    };
  }, [allProducts, selectedSubmarca, selectedRubro, selectedSubrubro]);

  const submarcaOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of allProducts) {
      if (!matchesMarca(p, selectedMarca)) continue;
      if (selectedRubro && p.rubro !== selectedRubro) continue;
      if (selectedSubrubro && p.subrubro !== selectedSubrubro) continue;
      if (!p.submarca) continue;
      counts.set(p.submarca, (counts.get(p.submarca) || 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [allProducts, selectedMarca, selectedRubro, selectedSubrubro]);

  const rubroOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of allProducts) {
      if (!matchesMarca(p, selectedMarca)) continue;
      if (selectedSubmarca && p.submarca !== selectedSubmarca) continue;
      if (selectedSubrubro && p.subrubro !== selectedSubrubro) continue;
      if (!p.rubro) continue;
      counts.set(p.rubro, (counts.get(p.rubro) || 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [allProducts, selectedMarca, selectedSubmarca, selectedSubrubro]);

  const subrubroOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of allProducts) {
      if (!matchesMarca(p, selectedMarca)) continue;
      if (selectedSubmarca && p.submarca !== selectedSubmarca) continue;
      if (selectedRubro && p.rubro !== selectedRubro) continue;
      if (!p.subrubro) continue;
      counts.set(p.subrubro, (counts.get(p.subrubro) || 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [allProducts, selectedMarca, selectedSubmarca, selectedRubro]);

  // Limpiar automáticamente cualquier filtro que quede sin coincidencias (p. ej. tras sincronizar)
  useEffect(() => {
    if (
      selectedMarca &&
      selectedMarca !== UNCLASSIFIED_VALUE &&
      !marcaOptions.some(([v]) => v === selectedMarca)
    ) {
      setSelectedMarca('');
    } else if (selectedMarca === UNCLASSIFIED_VALUE && unclassifiedMarcaCount === 0) {
      setSelectedMarca('');
    }
  }, [selectedMarca, marcaOptions, unclassifiedMarcaCount]);

  useEffect(() => {
    if (selectedSubmarca && !submarcaOptions.some(([v]) => v === selectedSubmarca)) {
      setSelectedSubmarca('');
    }
  }, [selectedSubmarca, submarcaOptions]);

  useEffect(() => {
    if (selectedRubro && !rubroOptions.some(([v]) => v === selectedRubro)) {
      setSelectedRubro('');
    }
  }, [selectedRubro, rubroOptions]);

  useEffect(() => {
    if (selectedSubrubro && !subrubroOptions.some(([v]) => v === selectedSubrubro)) {
      setSelectedSubrubro('');
    }
  }, [selectedSubrubro, subrubroOptions]);

  const taxonomyFilteredProducts = useMemo(() => {
    return allProducts.filter((p) => {
      if (!matchesMarca(p, selectedMarca)) return false;
      if (selectedSubmarca && p.submarca !== selectedSubmarca) return false;
      if (selectedRubro && p.rubro !== selectedRubro) return false;
      if (selectedSubrubro && p.subrubro !== selectedSubrubro) return false;
      return true;
    });
  }, [allProducts, selectedMarca, selectedSubmarca, selectedRubro, selectedSubrubro]);

  // Final filtered product list
  const filteredProducts = useMemo(() => {
    const tokens = normalizeText(searchQuery)
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    return taxonomyFilteredProducts.filter((p) => {
      if (onlyRestockAlerts && !p.isRestockAlert) return false;
      if (tokens.length > 0) {
        const hay = normalizeText(
          `${p.codigo} ${p.descripcion} ${p.marca} ${p.submarca} ${p.rubro} ${p.subrubro}`
        );
        if (!tokens.every((t) => hay.includes(t))) return false;
      }
      return true;
    });
  }, [taxonomyFilteredProducts, onlyRestockAlerts, searchQuery]);

  const restockAlertCountInScope = useMemo(
    () => taxonomyFilteredProducts.filter((p) => p.isRestockAlert).length,
    [taxonomyFilteredProducts]
  );

  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageProducts = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredProducts.slice(start, start + PAGE_SIZE);
  }, [filteredProducts, safePage]);

  const hasAnyFilter =
    Boolean(selectedMarca) ||
    Boolean(selectedSubmarca) ||
    Boolean(selectedRubro) ||
    Boolean(selectedSubrubro) ||
    Boolean(searchQuery.trim()) ||
    onlyRestockAlerts;

  const showSuccessToast = (msg: string) => {
    setToast({ type: 'success', text: msg });
    window.setTimeout(() => {
      setToast((curr) => (curr?.text === msg ? null : curr));
    }, 5000);
  };

  const exportLinesCount = useMemo(
    () => buildReplenishmentExcelRows(filteredProducts).length,
    [filteredProducts]
  );

  // Vista previa en vivo de cuántas posiciones en Nivel 2+ requerirá la reposición actual si se programa
  const currentScopeLevel2Preview = useMemo(() => {
    const evalList = evaluateScopeProductsAndLevel2(
      items,
      {
        marca: selectedMarca,
        submarca: selectedSubmarca,
        rubro: selectedRubro,
        subrubro: selectedSubrubro,
        onlyRestockAlerts,
        codigosEspecificos: searchQuery.trim()
          ? filteredProducts.map((p) => p.codigo).filter(Boolean)
          : undefined,
      },
      recentDays
    );
    const level2Positions = evalList.reduce((s, p) => s + p.level2Positions.length, 0);
    return {
      productsCount: evalList.length,
      level2Positions,
    };
  }, [
    items,
    selectedMarca,
    selectedSubmarca,
    selectedRubro,
    selectedSubrubro,
    onlyRestockAlerts,
    searchQuery,
    filteredProducts,
    recentDays,
  ]);

  const activeScheduledCount = useMemo(
    () => scheduledReplenishments.filter((p) => p.estado !== 'COMPLETADA').length,
    [scheduledReplenishments]
  );

  const handleDownloadReplenishmentExcel = () => {
    if (filteredProducts.length === 0) return;
    const { rowsCount, primaryRowsCount, totalUnits } = exportReplenishmentExcel(
      filteredProducts,
      {
        marca: selectedMarca,
        submarca: selectedSubmarca,
        rubro: selectedRubro,
        subrubro: selectedSubrubro,
        onlyRestockAlerts,
        searchQuery,
      }
    );
    const scopeParts = [
      selectedMarca === UNCLASSIFIED_VALUE ? 'Sin clasificar' : selectedMarca,
      selectedSubmarca,
      selectedRubro,
      selectedSubrubro,
    ].filter(Boolean);
    const scopeText = scopeParts.length > 0 ? ` (${scopeParts.join(' · ')})` : '';
    logUserActivity({
      modulo: 'Reposición',
      accion: 'Descargar Excel',
      descripcion: scopeParts.length > 0 ? scopeParts.join(' · ') : 'Listado completo',
      cantidad: primaryRowsCount,
      detalle: `${primaryRowsCount} SKUs Prioridad #1 · ${rowsCount} líneas (${totalUnits.toLocaleString('es-AR')} u.)`,
    });
    showSuccessToast(
      `Excel descargado${scopeText}: ${primaryRowsCount.toLocaleString('es-AR')} productos en "Prioridad #1" (FEFO/FIFO) y ${rowsCount.toLocaleString('es-AR')} líneas totales (${totalUnits.toLocaleString('es-AR')} u.).`
    );
  };

  const handleCreateScheduledReplenishment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (filteredProducts.length === 0) return;
    setIsSavingSchedule(true);
    try {
      const specificCodes = searchQuery.trim()
        ? filteredProducts.map((p) => p.codigo).filter(Boolean)
        : [];
      const newPlan: ScheduledReplenishment = {
        id: `rep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        fechaProgramada: schedDate || getTomorrowISO(),
        turno: schedShift,
        tipoRepositor: schedActor,
        responsable:
          schedResponsable.trim() ||
          (schedActor === 'INTERNO' ? 'Repositor interno' : 'Repositor externo'),
        marca: selectedMarca,
        submarca: selectedSubmarca,
        rubro: selectedRubro,
        subrubro: selectedSubrubro,
        onlyRestockAlerts,
        codigosEspecificos: specificCodes,
        notas: schedNotas.trim(),
        estado: 'PROGRAMADA',
        bajadasConfirmadas: [],
        creadaEn: formatTimestamp(),
      };
      await onSaveSchedule([newPlan, ...scheduledReplenishments], externalReplenisherRules);
      logUserActivity({
        modulo: 'Reposición',
        accion: 'Programar reposición',
        descripcion: formatScopeLabel(newPlan),
        cantidad: filteredProducts.length,
        detalle: `${newPlan.fechaProgramada} · ${getShiftLabel(newPlan.turno)} · ${newPlan.responsable}`,
      });
      setShowScheduleForm(false);
      setSchedNotas('');
      showSuccessToast(
        `Reposición programada para ${getRelativeDateLabel(newPlan.fechaProgramada)} (${getShiftLabel(newPlan.turno)}) — ${formatScopeLabel(newPlan)}${
          currentScopeLevel2Preview.level2Positions > 0
            ? ` · ${currentScopeLevel2Preview.level2Positions} alertas Nivel 1+ enviadas a Control`
            : ''
        }.`
      );
    } finally {
      setIsSavingSchedule(false);
    }
  };

  const handleRequestUrgentLevel2Pull = async (pos: InventoryItem) => {
    setIsSavingSchedule(true);
    try {
      const effNiv = getEffectiveNivel(pos.nivel, pos.Posicion);
      const posSpec = `${pos.Ubicación.trim()} · ${pos.Posicion.trim()}`;
      const newPlan: ScheduledReplenishment = {
        id: `urg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        fechaProgramada: getTodayISO(),
        turno: new Date().getHours() < 13 ? 'MANANA' : 'TARDE',
        tipoRepositor: 'EXTERNO',
        responsable: 'Pedido en piso (Urgente)',
        marca: pos.MARCA || '',
        submarca: pos.SUBMARCA || '',
        rubro: pos.RUBRO || '',
        subrubro: pos['SUB RUBRO'] || '',
        onlyRestockAlerts: false,
        codigosEspecificos: pos.Código ? [pos.Código.trim()] : [],
        posicionesEspecificas: [posSpec],
        notas: `Bajada urgente solicitada para ${pos.Ubicación} · ${pos.Posicion} (${pos.Descripción})`,
        estado: 'PROGRAMADA',
        bajadasConfirmadas: [],
        creadaEn: formatTimestamp(),
        esUrgente: true,
      };
      await onSaveSchedule([newPlan, ...scheduledReplenishments], externalReplenisherRules);
      logUserActivity({
        modulo: 'Reposición',
        accion: 'Pedir bajada urgente',
        ubicacion: pos.Ubicación,
        posicion: pos.Posicion,
        codigo: pos.Código,
        descripcion: pos.Descripción,
        cantidad: pos['Stock Actual'],
        detalle: `Solicitud puntual de bajada (${effNiv !== null ? `Nivel ${effNiv}` : 'Altura'})`,
      });
      showSuccessToast(
        `Alerta URGENTE de bajada (${effNiv !== null ? `Nivel ${effNiv}` : 'Altura'}) enviada a Control únicamente para ${posSpec} (${pos.Descripción}).`
      );
    } finally {
      setIsSavingSchedule(false);
    }
  };

  const clearAllFilters = () => {
    setSelectedMarca('');
    setSelectedSubmarca('');
    setSelectedRubro('');
    setSelectedSubrubro('');
    setSearchQuery('');
    setOnlyRestockAlerts(false);
    setPage(1);
  };

  return (
    <div className="max-w-7xl mx-auto w-full space-y-4 pb-6">
      {/* Inline feedback toast */}
      {toast && (
        <div
          className={`rounded-xl px-4 py-3 border text-xs sm:text-sm font-semibold flex items-center justify-between gap-2 ${
            toast.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
              : 'bg-red-50 border-red-200 text-red-950'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="break-words">{toast.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="p-1 rounded hover:bg-black/5 shrink-0"
            aria-label="Cerrar aviso"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Banner if current DB doesn't yet have MARCA/RUBRO columns populated */}
      {!hasTaxonomyData && (
        <section className="bg-amber-50 border border-amber-300 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="text-sm font-extrabold text-amber-950">
                Faltan las columnas MARCA, SUBMARCA, RUBRO y SUB RUBRO en la base actual
              </p>
              <p className="text-xs text-amber-900 leading-relaxed">
                Descargá tu planilla actualizada desde Google Drive (en formato <strong>.csv</strong> o <strong>.xlsx</strong>) e importala con este botón para activar al instante los filtros progresivos de Reposición.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onTriggerImportBase}
            className="min-h-[44px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-extrabold inline-flex items-center justify-center gap-2 shrink-0"
          >
            <Upload className="w-4 h-4 text-orange-400" />
            <span>Importar Base (CSV / Excel)</span>
          </button>
        </section>
      )}

      {/* Sub-view Switcher: Operar / Programadas / Externos */}
      <div className="bg-white rounded-2xl border border-slate-200 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-xl w-fit">
          <button
            type="button"
            onClick={() => setActiveSubView('operar')}
            className={`min-h-[38px] px-3.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors ${
              activeSubView === 'operar'
                ? 'bg-white text-slate-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <PackageCheck className="w-4 h-4 text-orange-600" />
            <span>Operar / Filtrar</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveSubView('programadas')}
            className={`min-h-[38px] px-3.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors tabular-nums ${
              activeSubView === 'programadas'
                ? 'bg-white text-slate-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <CalendarClock className="w-4 h-4 text-sky-600" />
            <span>Programadas ({activeScheduledCount})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveSubView('externos')}
            className={`min-h-[38px] px-3.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors tabular-nums ${
              activeSubView === 'externos'
                ? 'bg-white text-slate-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Truck className="w-4 h-4 text-violet-600" />
            <span>Externos · Días fijos ({externalReplenisherRules.length})</span>
          </button>
        </div>

        <span className="text-[11px] text-slate-500">
          Las programaciones con stock en Primer nivel o superior generan alerta automática en <strong>Control → Bajada en Altura</strong>
        </span>
      </div>

      {activeSubView !== 'operar' ? (
        <ReplenishmentScheduleSection
          mode={activeSubView}
          items={items}
          marcaOptions={allMarcaOptions}
          scheduledReplenishments={scheduledReplenishments}
          externalReplenisherRules={externalReplenisherRules}
          onSaveSchedule={onSaveSchedule}
          onApplyScopeToFilter={(scope) => {
            setSelectedMarca(scope.marca);
            setSelectedSubmarca(scope.submarca);
            setSelectedRubro(scope.rubro);
            setSelectedSubrubro(scope.subrubro);
            setOnlyRestockAlerts(Boolean(scope.onlyRestockAlerts));
            setSearchQuery('');
            setPage(1);
            setActiveSubView('operar');
          }}
          onOpenControlLevel2={onOpenControlLevel2}
          onNotify={showSuccessToast}
        />
      ) : (
        <>
      {/* Bidirectional Cross-Filter Panel */}
      <section className="bg-white rounded-2xl border border-slate-200 p-4 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-slate-900 text-orange-400 flex items-center justify-center shrink-0">
              <PackageCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-extrabold text-slate-900 leading-tight">
                Reposición de Góndola (FIFO)
              </h2>
              <p className="text-xs text-slate-500">
                Filtros cruzados Marca ↔ Submarca ↔ Rubro ↔ Sub Rubro · Programá reposiciones y descargá el Excel en orden estricto de prioridad FEFO/FIFO
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
            {hasAnyFilter && (
              <button
                type="button"
                onClick={clearAllFilters}
                className="min-h-[40px] px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold inline-flex items-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Limpiar filtros</span>
              </button>
            )}

            <button
              type="button"
              disabled={filteredProducts.length === 0}
              onClick={() => setShowScheduleForm((v) => !v)}
              className={`min-h-[40px] px-3.5 rounded-xl text-xs font-extrabold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-40 transition-colors ${
                showScheduleForm
                  ? 'bg-slate-900 text-white'
                  : 'bg-orange-600 hover:bg-orange-700 text-white'
              }`}
            >
              <CalendarClock className="w-4 h-4 shrink-0" />
              <span>{showScheduleForm ? 'Cerrar agenda' : 'Programar reposición'}</span>
            </button>

            <button
              type="button"
              disabled={exportLinesCount === 0}
              onClick={handleDownloadReplenishmentExcel}
              className="min-h-[40px] px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-40 disabled:cursor-not-allowed transition-colors tabular-nums"
              title="Descargar Excel respetando el orden exacto de prioridad FEFO/FIFO (Hoja 1: Prioridad #1 · Hoja 2: Todas las Posiciones)"
            >
              <FileSpreadsheet className="w-4 h-4 shrink-0" />
              <span>Descargar Excel ({filteredProducts.length.toLocaleString('es-AR')} SKUs)</span>
            </button>
          </div>
        </div>

        {/* Inline Schedule Creation Drawer */}
        {showScheduleForm && (
          <form
            onSubmit={(e) => void handleCreateScheduledReplenishment(e)}
            className="rounded-2xl bg-orange-50/70 border border-orange-200 p-4 space-y-3"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="space-y-0.5">
                <p className="text-xs font-extrabold uppercase tracking-wide text-orange-950">
                  Programar reposición para el filtro actual:{' '}
                  <span className="text-slate-950">
                    {formatScopeLabel({
                      marca: selectedMarca,
                      submarca: selectedSubmarca,
                      rubro: selectedRubro,
                      subrubro: selectedSubrubro,
                      onlyRestockAlerts,
                    })}
                  </span>
                </p>
                <p className="text-xs text-slate-700">
                  Incluye <strong className="font-mono">{currentScopeLevel2Preview.productsCount}</strong> productos ·{' '}
                  {currentScopeLevel2Preview.level2Positions > 0 ? (
                    <span className="font-extrabold text-orange-800">
                      Detectadas {currentScopeLevel2Preview.level2Positions} posiciones en Nivel 1+ → generará alerta automática en Control para el mulero
                    </span>
                  ) : (
                    <span className="text-emerald-800 font-semibold">
                      Sin posiciones en altura (todo accesible desde piso · Nivel 0)
                    </span>
                  )}
                </p>
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setSchedDate(getTodayISO());
                    setSchedShift('TARDE');
                  }}
                  className="px-2.5 py-1 rounded-lg bg-white border border-orange-200 hover:bg-orange-100 text-[11px] font-bold text-slate-800"
                >
                  Hoy · Tarde
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSchedDate(getTomorrowISO());
                    setSchedShift('MANANA');
                  }}
                  className="px-2.5 py-1 rounded-lg bg-white border border-orange-200 hover:bg-orange-100 text-[11px] font-bold text-slate-800"
                >
                  Mañana · Mañana
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSchedDate(getTomorrowISO());
                    setSchedShift('TARDE');
                  }}
                  className="px-2.5 py-1 rounded-lg bg-white border border-orange-200 hover:bg-orange-100 text-[11px] font-bold text-slate-800"
                >
                  Mañana · Tarde
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 mb-1">
                  Fecha
                </label>
                <input
                  type="date"
                  value={schedDate}
                  onChange={(e) => setSchedDate(e.target.value)}
                  required
                  className="w-full min-h-[40px] px-2.5 rounded-xl border border-slate-300 bg-white font-mono text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 mb-1">
                  Turno
                </label>
                <select
                  value={schedShift}
                  onChange={(e) => setSchedShift(e.target.value as ReplenishmentShift)}
                  className="w-full min-h-[40px] px-2.5 rounded-xl border border-slate-300 bg-white text-xs font-bold"
                >
                  <option value="MANANA">Turno Mañana</option>
                  <option value="TARDE">Turno Tarde</option>
                  <option value="TODO_EL_DIA">Todo el día</option>
                </select>
              </div>

              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 mb-1">
                  Tipo de repositor
                </label>
                <select
                  value={schedActor}
                  onChange={(e) => setSchedActor(e.target.value as ReplenishmentActorType)}
                  className="w-full min-h-[40px] px-2.5 rounded-xl border border-slate-300 bg-white text-xs font-bold"
                >
                  <option value="INTERNO">Repositor Interno</option>
                  <option value="EXTERNO">Repositor Externo</option>
                </select>
              </div>

              <div>
                <label className="block text-[10px] font-bold uppercase text-slate-600 mb-1">
                  Responsable (opcional)
                </label>
                <input
                  type="text"
                  value={schedResponsable}
                  onChange={(e) => setSchedResponsable(e.target.value)}
                  placeholder="Ej: Lucas / Repositor Lux"
                  className="w-full min-h-[40px] px-2.5 rounded-xl border border-slate-300 bg-white text-xs"
                />
              </div>

              <div className="flex items-end">
                <button
                  type="submit"
                  disabled={isSavingSchedule}
                  className="w-full min-h-[40px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold inline-flex items-center justify-center gap-1.5 disabled:opacity-50"
                >
                  <CheckCircle2 className="w-4 h-4 text-orange-400" />
                  <span>{isSavingSchedule ? 'Guardando...' : 'Confirmar agenda'}</span>
                </button>
              </div>
            </div>

            <input
              type="text"
              value={schedNotas}
              onChange={(e) => setSchedNotas(e.target.value)}
              placeholder="Nota opcional para el repositor o el mulero..."
              className="w-full min-h-[36px] px-3 rounded-xl border border-slate-300 bg-white text-xs"
            />
          </form>
        )}

        {/* 4 Progressive Cascading Selectors */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {/* 1. MARCA */}
          <div>
            <label className="flex items-center justify-between text-[11px] font-bold text-slate-600 uppercase tracking-wide mb-1">
              <span>1. Marca</span>
              <span className="font-mono text-slate-400 tabular-nums">{marcaOptions.length}</span>
            </label>
            <select
              value={selectedMarca}
              onChange={(e) => {
                setSelectedMarca(e.target.value);
                setPage(1);
              }}
              disabled={marcaOptions.length === 0}
              className="w-full min-h-[46px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-50"
            >
              <option value="">
                {marcaOptions.length === 0 ? 'Sin marcas cargadas' : 'Todas las marcas'}
              </option>
              {marcaOptions.map(([val, count]) => (
                <option key={val} value={val}>
                  {val} ({count})
                </option>
              ))}
              {unclassifiedMarcaCount > 0 && (
                <option value={UNCLASSIFIED_VALUE}>
                  SIN CLASIFICAR ({unclassifiedMarcaCount})
                </option>
              )}
            </select>
          </div>

          {/* 2. SUBMARCA */}
          <div>
            <label className="flex items-center justify-between text-[11px] font-bold text-slate-600 uppercase tracking-wide mb-1">
              <span>2. Submarca</span>
              <span className="font-mono text-slate-400 tabular-nums">{submarcaOptions.length}</span>
            </label>
            <select
              value={selectedSubmarca}
              onChange={(e) => {
                setSelectedSubmarca(e.target.value);
                setPage(1);
              }}
              disabled={submarcaOptions.length === 0}
              className="w-full min-h-[46px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-50"
            >
              <option value="">
                {submarcaOptions.length === 0 ? 'Sin submarcas' : 'Todas las submarcas'}
              </option>
              {submarcaOptions.map(([val, count]) => (
                <option key={val} value={val}>
                  {val} ({count})
                </option>
              ))}
            </select>
          </div>

          {/* 3. RUBRO */}
          <div>
            <label className="flex items-center justify-between text-[11px] font-bold text-slate-600 uppercase tracking-wide mb-1">
              <span>3. Rubro</span>
              <span className="font-mono text-slate-400 tabular-nums">{rubroOptions.length}</span>
            </label>
            <select
              value={selectedRubro}
              onChange={(e) => {
                setSelectedRubro(e.target.value);
                setPage(1);
              }}
              disabled={rubroOptions.length === 0}
              className="w-full min-h-[46px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-50"
            >
              <option value="">
                {rubroOptions.length === 0 ? 'Sin rubros cargados' : 'Todos los rubros'}
              </option>
              {rubroOptions.map(([val, count]) => (
                <option key={val} value={val}>
                  {val} ({count})
                </option>
              ))}
            </select>
          </div>

          {/* 4. SUB RUBRO */}
          <div>
            <label className="flex items-center justify-between text-[11px] font-bold text-slate-600 uppercase tracking-wide mb-1">
              <span>4. Sub Rubro</span>
              <span className="font-mono text-slate-400 tabular-nums">{subrubroOptions.length}</span>
            </label>
            <select
              value={selectedSubrubro}
              onChange={(e) => {
                setSelectedSubrubro(e.target.value);
                setPage(1);
              }}
              disabled={subrubroOptions.length === 0}
              className="w-full min-h-[46px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-50"
            >
              <option value="">
                {subrubroOptions.length === 0 ? 'Sin sub rubros' : 'Todos los sub rubros'}
              </option>
              {subrubroOptions.map(([val, count]) => (
                <option key={val} value={val}>
                  {val} ({count})
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Search + Recency Window + Out-of-Stock Alert Toggle */}
        <div className="pt-2 border-t border-slate-100 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setPage(1);
              }}
              placeholder="Buscar producto o código dentro del filtro..."
              className="w-full min-h-[44px] pl-10 pr-9 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setPage(1);
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700"
                aria-label="Limpiar búsqueda"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-2.5 min-h-[42px]">
              <Filter className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span className="text-[11px] font-bold text-slate-600 whitespace-nowrap">
                Ingreso reciente:
              </span>
              <select
                value={recentDays}
                onChange={(e) => {
                  setRecentDays(Number(e.target.value));
                  setPage(1);
                }}
                aria-label="Ventana de días de ingreso reciente"
                className="bg-transparent text-xs font-extrabold text-slate-900 focus:outline-none"
              >
                <option value={1}>Últimas 24h</option>
                <option value={3}>Últimos 3 días</option>
                <option value={7}>Últimos 7 días</option>
                <option value={14}>Últimos 14 días</option>
                <option value={30}>Últimos 30 días</option>
              </select>
            </div>

            <button
              type="button"
              onClick={() => {
                setOnlyRestockAlerts((v) => !v);
                setPage(1);
              }}
              className={`min-h-[42px] px-3.5 rounded-xl text-xs font-extrabold border transition-colors inline-flex items-center gap-1.5 tabular-nums ${
                onlyRestockAlerts
                  ? 'bg-orange-600 border-orange-600 text-white'
                  : 'bg-orange-50 border-orange-200 text-orange-950 hover:bg-orange-100'
              }`}
            >
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>
                Estaban en falta ({restockAlertCountInScope.toLocaleString('es-AR')})
              </span>
            </button>
          </div>
        </div>

        {/* Clean Unboxed Status Line */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 tabular-nums">
          <span>
            Mostrando{' '}
            <strong className="font-mono text-slate-950">
              {filteredProducts.length.toLocaleString('es-AR')}
            </strong>{' '}
            productos con stock · Referencia último ingreso:{' '}
            <strong className="font-mono text-slate-800">{referenceDateLabel}</strong>
          </span>
          <span className="text-slate-500">
            Tocá un producto para desplegar sus posiciones en orden FIFO
          </span>
        </div>
      </section>

      {/* Product List with Expandable FIFO Positions */}
      <section className="space-y-2.5">
        {pageProducts.length === 0 ? (
          <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center space-y-2">
            <PackageCheck className="w-10 h-10 text-slate-300 mx-auto" />
            <p className="text-sm font-bold text-slate-700">
              No hay productos con stock para los filtros seleccionados.
            </p>
            {hasAnyFilter && (
              <button
                type="button"
                onClick={clearAllFilters}
                className="mt-1 min-h-[40px] px-4 rounded-xl bg-slate-900 text-white text-xs font-bold"
              >
                Ver todos los productos
              </button>
            )}
          </div>
        ) : (
          pageProducts.map((product) => {
            const isExpanded = expandedKey === product.groupKey;
            const firstPos = product.activePositions[0];
            const flaggedPositionsCount = product.activePositions.filter((p) => p.alertaActiva).length;
            const provisionalCount = product.activePositions.filter((p) =>
              isProvisionalPosition(p.Posicion)
            ).length;

            return (
              <div
                key={product.groupKey}
                className={`rounded-2xl border overflow-hidden transition-colors ${
                  flaggedPositionsCount > 0
                    ? 'bg-red-50/25 border-red-300'
                    : provisionalCount > 0
                    ? 'bg-violet-50/25 border-violet-300'
                    : product.isRestockAlert
                    ? 'bg-orange-50/40 border-orange-300'
                    : 'bg-white border-slate-200'
                }`}
              >
                {/* Product Header Row (Clickable to toggle positions) */}
                <button
                  type="button"
                  onClick={() => setExpandedKey(isExpanded ? null : product.groupKey)}
                  className="w-full text-left p-4 hover:bg-black/[0.02] transition-colors flex items-start justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    {(product.isRestockAlert || flaggedPositionsCount > 0 || provisionalCount > 0) && (
                      <div className="flex flex-wrap items-center gap-2 text-xs font-extrabold">
                        {provisionalCount > 0 && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-violet-100 text-violet-950 border border-violet-200 text-[11px] uppercase tracking-tight">
                            Provisoria · Pendiente subir
                          </span>
                        )}
                        {product.isRestockAlert && (
                          <span className="inline-flex items-center gap-1 text-orange-700">
                            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                            <span>Reponer · Estaba en falta</span>
                          </span>
                        )}
                        {product.isRestockAlert && flaggedPositionsCount > 0 && (
                          <span className="text-slate-300">·</span>
                        )}
                        {flaggedPositionsCount > 0 && (
                          <span className="inline-flex items-center gap-1 text-red-700 tabular-nums">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span>
                              Alerta activa ({flaggedPositionsCount}{' '}
                              {flaggedPositionsCount === 1 ? 'pos.' : 'pos.'})
                            </span>
                          </span>
                        )}
                      </div>
                    )}

                    <h3 className="text-sm sm:text-base font-extrabold text-slate-950 leading-snug break-words">
                      {product.descripcion}
                    </h3>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-600">
                      {product.codigo && (
                        <span className="font-mono font-bold text-slate-800 tabular-nums">
                          {product.codigo}
                        </span>
                      )}
                      {product.marca && (
                        <>
                          <span className="text-slate-300">·</span>
                          <span className="font-bold text-slate-800">{product.marca}</span>
                        </>
                      )}
                      {product.submarca && (
                        <>
                          <span className="text-slate-300">/</span>
                          <span>{product.submarca}</span>
                        </>
                      )}
                      {product.rubro && (
                        <>
                          <span className="text-slate-300">·</span>
                          <span>{product.rubro}</span>
                        </>
                      )}
                      {product.subrubro && (
                        <>
                          <span className="text-slate-300">/</span>
                          <span>{product.subrubro}</span>
                        </>
                      )}
                    </div>

                    {product.isRestockAlert ? (
                      <p className="text-xs font-semibold text-orange-900">
                        {product.restockReason}
                      </p>
                    ) : (
                      <p className="text-xs text-slate-500 tabular-nums">
                        1° FIFO:{' '}
                        <strong className="font-mono text-slate-800">
                          {firstPos.Ubicación} · {firstPos.Posicion}
                        </strong>{' '}
                        (Ing. {firstPos['Fecha de Ingreso']})
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <div className="text-right">
                      <div className="font-mono text-lg sm:text-xl font-extrabold text-slate-950 tabular-nums leading-none">
                        {product.totalStock.toLocaleString('es-AR')}
                      </div>
                      <span className="text-[11px] font-semibold text-slate-500 tabular-nums">
                        {product.activePositions.length}{' '}
                        {product.activePositions.length === 1 ? 'posición' : 'posiciones'}
                      </span>
                    </div>
                    <div className="w-9 h-9 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center">
                      {isExpanded ? (
                        <ChevronUp className="w-5 h-5" />
                      ) : (
                        <ChevronDown className="w-5 h-5" />
                      )}
                    </div>
                  </div>
                </button>

                {/* Expanded FIFO Positions Panel */}
                {isExpanded && (
                  <div className="border-t border-slate-200 bg-white px-4 py-3 space-y-2.5">
                    <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      <span>Posiciones ordenadas por prioridad FIFO / FEFO</span>
                      <span className="tabular-nums">
                        {product.activePositions.length} activas
                      </span>
                    </div>

                    <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
                      {product.activePositions.map((pos, idx) => {
                        const isFirst = idx === 0;
                        const isWithdrawing = withdrawingPosId === pos.id;
                        const parsedRaw = Number.parseInt(withdrawQty, 10);
                        const parsedUxb = Math.max(0, Number.parseInt(withdrawUxbStr || '0', 10) || 0);
                        const unitsToDeduct = toUnitsFromInput(
                          Number.isFinite(parsedRaw) ? parsedRaw : 0,
                          withdrawUnit,
                          parsedUxb
                        );
                        const maxBultos =
                          parsedUxb > 0 ? Math.floor(pos['Stock Actual'] / parsedUxb) : 0;
                        const validQty =
                          unitsToDeduct >= 1 &&
                          unitsToDeduct <= pos['Stock Actual'] &&
                          (withdrawUnit === 'unidades' || parsedUxb > 0);
                        const previewRemaining = validQty
                          ? pos['Stock Actual'] - unitsToDeduct
                          : pos['Stock Actual'];
                        const effectivePosUxb =
                          getSkuUnitsPerCase(items, pos.Código, articleCatalog) ||
                          pos.unidadesPorBulto ||
                          0;
                        const bultosLabel = formatBultosEquivalent(
                          pos['Stock Actual'],
                          effectivePosUxb
                        );

                        return (
                          <div
                            key={pos.id}
                            className={`p-3 sm:px-4 space-y-3 ${
                              isWithdrawing
                                ? 'bg-orange-50/50'
                                : isFirst
                                ? 'bg-slate-50'
                                : 'bg-white'
                            }`}
                          >
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                              <div className="min-w-0 space-y-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[11px] font-extrabold uppercase tracking-tight ${
                                      isFirst
                                        ? 'bg-slate-900 text-white'
                                        : 'bg-slate-100 text-slate-600'
                                    }`}
                                  >
                                    #{idx + 1}{' '}
                                    {isFirst
                                      ? pos['Fecha de Vencimiento']
                                        ? 'Prioridad FEFO'
                                        : 'Prioridad FIFO'
                                      : 'Respaldo'}
                                  </span>
                                  <span className="text-sm font-extrabold text-slate-950">
                                    {pos.Ubicación}
                                  </span>
                                  <span className="font-mono text-sm font-extrabold text-orange-700">
                                    {pos.Posicion}
                                  </span>
                                  {isProvisionalPosition(pos.Posicion) ? (
                                    <span className="px-1.5 py-0.5 rounded bg-violet-100 border border-violet-200 text-[10px] font-extrabold text-violet-950 uppercase tracking-tight">
                                      Provisoria · Pendiente subir
                                    </span>
                                  ) : (
                                    <NivelBadge nivel={pos.nivel} posicion={pos.Posicion} />
                                  )}
                                  {isDepositoLocation(pos.Ubicación) && (
                                    <span className="px-1.5 py-0.5 rounded bg-red-50 border border-red-200 text-[10px] font-extrabold text-red-800 uppercase tracking-tight">
                                      Depósito · Alerta al retirar
                                    </span>
                                  )}
                                </div>

                                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs font-mono text-slate-600 tabular-nums">
                                  <span>Ingreso: {pos['Fecha de Ingreso']}</span>
                                  {pos['Fecha de Vencimiento'] && (
                                    <span className="font-bold text-amber-800">
                                      Vto: {pos['Fecha de Vencimiento']}
                                    </span>
                                  )}
                                </div>

                                {pos.alertaActiva && (
                                  <div className="flex items-center gap-1.5 text-xs font-bold text-red-700 pt-0.5">
                                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                    <span className="break-words">
                                      Alerta: {pos.alertaMotivo || 'Inconsistencia detectada'}
                                    </span>
                                  </div>
                                )}
                              </div>

                              <div className="flex items-center justify-between sm:justify-end gap-2.5 shrink-0">
                                <div className="text-left sm:text-right">
                                  <div className="font-mono text-lg font-extrabold text-slate-950 tabular-nums leading-none">
                                    {pos['Stock Actual'].toLocaleString('es-AR')} u.
                                  </div>
                                  <span className="text-[11px] text-slate-500">
                                    {bultosLabel ?? 'disponibles'}
                                  </span>
                                </div>

                                <div className="flex flex-wrap items-center gap-1.5">
                                  {(getEffectiveNivel(pos.nivel, pos.Posicion) ?? 0) >= 1 && (
                                    <button
                                      type="button"
                                      disabled={isSavingSchedule}
                                      onClick={() => void handleRequestUrgentLevel2Pull(pos)}
                                      className="min-h-[42px] px-3 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-300 text-xs font-extrabold inline-flex items-center gap-1 transition-colors whitespace-nowrap disabled:opacity-50"
                                      title="Enviar alerta inmediata a Control para bajar esta posición de altura"
                                    >
                                      <ArrowDownToLine className="w-3.5 h-3.5" />
                                      <span>
                                        Pedir bajada N{getEffectiveNivel(pos.nivel, pos.Posicion)}
                                      </span>
                                    </button>
                                  )}

                                  <button
                                    type="button"
                                    onClick={() => openWithdrawForPosition(pos)}
                                    className={`min-h-[42px] px-3.5 rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                                      isWithdrawing
                                        ? 'bg-slate-200 text-slate-800 hover:bg-slate-300'
                                        : 'bg-orange-600 hover:bg-orange-700 text-white'
                                    }`}
                                  >
                                    <Minus className="w-4 h-4" />
                                    <span>{isWithdrawing ? 'Cerrar' : 'Retirar'}</span>
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => setAlertModalItem(pos)}
                                    className={`min-h-[42px] px-3 rounded-xl text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                                      pos.alertaActiva
                                        ? 'bg-red-600 hover:bg-red-700 text-white'
                                        : 'bg-slate-100 hover:bg-red-50 text-slate-700 hover:text-red-700'
                                    }`}
                                    title={
                                      pos.alertaActiva
                                        ? 'Ver o quitar alerta activa'
                                        : 'Marcar alerta de inconsistencia'
                                    }
                                  >
                                    <AlertTriangle className="w-4 h-4 shrink-0" />
                                    <span>{pos.alertaActiva ? 'Con alerta' : 'Alerta'}</span>
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() =>
                                      onJumpToPosition({
                                        ubicacion: pos.Ubicación,
                                        posicion: pos.Posicion,
                                        codigo: pos.Código,
                                        recordId: pos.id,
                                      })
                                    }
                                    className="min-h-[42px] min-w-[42px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 inline-flex items-center justify-center"
                                    title="Abrir posición completa en pestaña Posición"
                                    aria-label="Abrir posición completa"
                                  >
                                    <ArrowUpRight className="w-4 h-4" />
                                  </button>
                                </div>
                              </div>
                            </div>

                            {/* Inline Deduction Form (stays in Reposición without resetting filters) */}
                            {isWithdrawing && (
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void handleConfirmWithdraw(pos);
                                }}
                                className="pt-2.5 border-t border-orange-200/80 space-y-2.5"
                              >
                                <div className="flex flex-wrap items-center gap-2">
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
                                      <span className="text-xs font-extrabold text-orange-950 tabular-nums">
                                        {Number.isFinite(parsedRaw) && parsedRaw > 0 ? parsedRaw : 0}{' '}
                                        {parsedRaw === 1 ? 'bulto' : 'bultos'} ×{' '}
                                        <span className="font-mono">{parsedUxb} u.</span> (Artículos) ={' '}
                                        <span className="font-mono text-slate-950">
                                          {unitsToDeduct.toLocaleString('es-AR')} u.
                                        </span>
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
                                    <>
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
                                      <span className="text-xs font-extrabold text-orange-900 tabular-nums">
                                        {parsedUxb > 0
                                          ? `${
                                              Number.isFinite(parsedRaw) && parsedRaw > 0
                                                ? parsedRaw
                                                : 0
                                            } bultos × ${parsedUxb} u. = ${unitsToDeduct.toLocaleString(
                                              'es-AR'
                                            )} u.`
                                          : 'Sin dato en Artículos (Col. G): indicalo una vez'}
                                      </span>
                                    </>
                                  ) : null}
                                </div>

                                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                                  <div className="flex items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const curr = Number.parseInt(withdrawQty, 10) || 1;
                                        setWithdrawQty(String(Math.max(1, curr - 1)));
                                        setWithdrawError(null);
                                      }}
                                      className="min-h-[44px] min-w-[44px] rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-900 flex items-center justify-center"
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
                                          : pos['Stock Actual']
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
                                      className="w-24 min-h-[44px] px-2.5 rounded-xl border border-slate-300 bg-white font-mono text-base font-extrabold text-center text-slate-950 tabular-nums focus:outline-none focus:ring-2 focus:ring-orange-500"
                                    />

                                    <button
                                      type="button"
                                      onClick={() => {
                                        const curr = Number.parseInt(withdrawQty, 10) || 0;
                                        const limit =
                                          withdrawUnit === 'bultos'
                                            ? Math.max(1, maxBultos)
                                            : pos['Stock Actual'];
                                        setWithdrawQty(String(Math.min(limit, curr + 1)));
                                        setWithdrawError(null);
                                      }}
                                      className="min-h-[44px] min-w-[44px] rounded-xl bg-white border border-slate-300 hover:bg-slate-100 text-slate-900 flex items-center justify-center"
                                      aria-label="Sumar 1"
                                    >
                                      <Plus className="w-4 h-4" />
                                    </button>

                                    {withdrawUnit === 'unidades' ? (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setWithdrawQty(String(pos['Stock Actual']));
                                          setWithdrawError(null);
                                        }}
                                        className="min-h-[44px] px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold whitespace-nowrap tabular-nums"
                                      >
                                        Todo ({pos['Stock Actual']})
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
                                          className="min-h-[44px] px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold whitespace-nowrap tabular-nums disabled:opacity-40"
                                        >
                                          Máx ({maxBultos} b.)
                                        </button>
                                      )
                                    )}
                                  </div>

                                  <div className="flex items-center justify-between sm:justify-end gap-2.5">
                                    <span className="text-xs font-semibold text-slate-600 tabular-nums">
                                      Quedará:{' '}
                                      <strong
                                        className={`font-mono ${
                                          validQty ? 'text-slate-950' : 'text-red-700'
                                        }`}
                                      >
                                        {validQty
                                          ? `${previewRemaining.toLocaleString('es-AR')} u.`
                                          : 'Inválido'}
                                      </strong>
                                    </span>

                                    <button
                                      type="submit"
                                      disabled={!validQty || isSavingWithdraw}
                                      className="min-h-[44px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-extrabold disabled:opacity-40 whitespace-nowrap"
                                    >
                                      {isSavingWithdraw
                                        ? 'Guardando...'
                                        : withdrawUnit === 'bultos' && validQty
                                        ? `Descontar ${unitsToDeduct.toLocaleString('es-AR')} u.`
                                        : 'Descontar'}
                                    </button>
                                  </div>
                                </div>

                                {isDepositoLocation(pos.Ubicación) && (
                                  <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 space-y-2">
                                    <div className="flex items-start gap-2 text-xs text-red-900">
                                      <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                                      <p className="font-bold leading-snug">
                                        Retiro desde DEPÓSITO: quedará una alerta automática en Control para auditoría.
                                      </p>
                                    </div>
                                    <div className="flex flex-wrap gap-1.5">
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
                                    </div>
                                    <input
                                      type="text"
                                      value={withdrawDepositoReason}
                                      onChange={(e) => setWithdrawDepositoReason(e.target.value)}
                                      placeholder="Motivo del retiro en Depósito (opcional, ej: reposición pasillo 3)..."
                                      className="w-full min-h-[38px] px-3 rounded-lg border border-red-200 bg-white text-xs font-medium text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500"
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
                      })}
                    </div>
                  </div>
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
        </>
      )}

      <AlertFlagModal
        item={alertModalItem}
        onClose={() => setAlertModalItem(null)}
        onSaved={(updated, action) => {
          onUpsertItem(updated);
          const msg =
            action === 'activated'
              ? `Alerta activada en ${updated.Ubicación} · ${updated.Posicion}: ${updated.alertaMotivo}`
              : `Alerta resuelta en ${updated.Ubicación} · ${updated.Posicion}.`;
          setToast({ type: 'success', text: msg });
          window.setTimeout(() => {
            setToast((curr) => (curr?.text === msg ? null : curr));
          }, 4500);
        }}
      />
    </div>
  );
};
