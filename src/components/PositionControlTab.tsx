import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ScanBarcode,
  Plus,
  Minus,
  Equal,
  MapPin,
  Package,
  CheckCircle2,
  AlertTriangle,
  Calendar,
  FolderPlus,
  Clock,
  ArrowRight,
  ArrowRightLeft,
  X,
  Search,
  CheckSquare,
  Square,
} from 'lucide-react';
import type {
  InventoryItem,
  PositionCatalogSlot,
  QuantityInputUnit,
  StockMovementType,
} from '../types';
import type { ArticleCatalogEntry } from '../lib/csv';
import { compareFefoFifo, formatDateISO, formatTimestamp, sortForPicking } from '../lib/fifo';
import { formatBultosEquivalent, getSkuUnitsPerCase, toUnitsFromInput } from '../lib/bultos';
import {
  generateRecordId,
  isSheetWriteCancelled,
  putInventoryItem,
  putInventoryItemsBatch,
} from '../lib/db';
import { logUserActivity } from '../lib/activityLog';
import {
  buildDepositoWithdrawalAlertMotivo,
  DEPOSITO_WITHDRAWAL_REASONS,
  getEffectiveNivel,
  getNivelDisplayInfo,
  isDepositoLocation,
  isProvisionalPosition,
} from '../lib/warehouseRules';
import { BarcodeScannerModal } from './BarcodeScannerModal';
import { AlertFlagModal } from './AlertFlagModal';
import { NivelBadge } from './NivelBadge';

interface PositionControlTabProps {
  items: InventoryItem[];
  positionCatalog?: PositionCatalogSlot[];
  articleCatalog?: Map<string, ArticleCatalogEntry>;
  onUpsertItem: (item: InventoryItem) => void;
  onUpsertItemsBatch: (items: InventoryItem[]) => void;
  onUpdateUnitsPerCase: (codigo: string, uxb: number) => Promise<void>;
  initialTarget?: { ubicacion: string; posicion: string; codigo?: string; recordId?: string } | null;
  onClearInitialTarget?: () => void;
}

export const PositionControlTab: React.FC<PositionControlTabProps> = ({
  items,
  positionCatalog = [],
  articleCatalog,
  onUpsertItem,
  onUpsertItemsBatch,
  onUpdateUnitsPerCase,
  initialTarget,
  onClearInitialTarget,
}) => {
  // Build unique Ubicación -> Posiciones index combining real catalog positions + inventory items
  const { locationMap, catalogNivelMap } = useMemo(() => {
    const map = new Map<string, Set<string>>();
    const nivelMap = new Map<string, number>();

    const addSlot = (rawUb: string, rawPos: string, nivel?: number | null) => {
      const ub = rawUb.trim().toUpperCase();
      const pos = rawPos.trim().toUpperCase();
      if (!ub || !pos) return;
      let set = map.get(ub);
      if (!set) {
        set = new Set<string>();
        map.set(ub, set);
      }
      set.add(pos);
      if (nivel !== null && nivel !== undefined && Number.isFinite(nivel) && nivel >= 0) {
        nivelMap.set(`${ub}||${pos}`, Math.trunc(nivel));
      }
    };

    for (const slot of positionCatalog) {
      addSlot(slot.ubicacion, slot.posicion, slot.nivel);
    }
    for (const item of items) {
      addSlot(item.Ubicación || 'SIN UBICACION', item.Posicion || 'SIN POSICION', item.nivel);
    }

    const sortedMap = new Map<string, string[]>();
    for (const [ub, posSet] of Array.from(map.entries()).sort((a, b) =>
      a[0].localeCompare(b[0], undefined, { numeric: true })
    )) {
      sortedMap.set(
        ub,
        Array.from(posSet).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      );
    }
    return { locationMap: sortedMap, catalogNivelMap: nivelMap };
  }, [items, positionCatalog]);

  const ubicaciones = useMemo(() => Array.from(locationMap.keys()), [locationMap]);

  // Start unselected so the user chooses either a Position OR directly scans a barcode without confusion
  const [selectedUbicacion, setSelectedUbicacion] = useState<string>('');
  const [selectedPosicion, setSelectedPosicion] = useState<string>('');
  const [positionSearch, setPositionSearch] = useState('');

  // Quick scan/search by barcode when NO position is selected yet
  const [quickScanCode, setQuickScanCode] = useState('');
  const [quickScannerOpen, setQuickScannerOpen] = useState(false);

  // Create new position mode
  const [creatingNewPosition, setCreatingNewPosition] = useState(false);
  const [newUbicacion, setNewUbicacion] = useState('');
  const [newPosicion, setNewPosicion] = useState('');

  // Mobile/inline operation panel state (only opens when tapping an item or tapping "Cargar / Escanear")
  const [showOperationForm, setShowOperationForm] = useState(false);
  const operationFormRef = useRef<HTMLDivElement>(null);

  // Bulk Move Position modal state
  const [moveModalOpen, setMoveModalOpen] = useState(false);
  const [moveDestUbicacion, setMoveDestUbicacion] = useState('');
  const [moveDestPosicion, setMoveDestPosicion] = useState('');
  const [moveDestSearch, setMoveDestSearch] = useState('');
  const [moveDestCustomMode, setMoveDestCustomMode] = useState(false);
  const [moveIncludeZeroStock, setMoveIncludeZeroStock] = useState(false);
  const [moveSelectedIds, setMoveSelectedIds] = useState<Set<string>>(() => new Set());
  const [isMovingPosition, setIsMovingPosition] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);

  // Form state for product movement
  const [editingRecordId, setEditingRecordId] = useState<string | null>(null);
  const [codigo, setCodigo] = useState('');
  const [descripcion, setDescripcion] = useState('');
  const [movementType, setMovementType] = useState<StockMovementType>('egreso');
  const [inputUnit, setInputUnit] = useState<QuantityInputUnit>('unidades');
  const [uxbStr, setUxbStr] = useState('');
  const [editingUxb, setEditingUxb] = useState(false);
  const [cantidadStr, setCantidadStr] = useState('1');
  const [fechaIngreso, setFechaIngreso] = useState(() => formatDateISO());
  const [fechaVencimiento, setFechaVencimiento] = useState('');
  const [depositoWithdrawReason, setDepositoWithdrawReason] = useState('');
  const [scannerOpen, setScannerOpen] = useState(false);
  const [alertModalItem, setAlertModalItem] = useState<InventoryItem | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
    detail?: string;
  } | null>(null);

  // Apply external jump target from Stock, Reposición, or Control
  useEffect(() => {
    if (!initialTarget) return;
    setCreatingNewPosition(false);
    setSelectedUbicacion(initialTarget.ubicacion.trim().toUpperCase());
    setSelectedPosicion(initialTarget.posicion.trim().toUpperCase());
    if (initialTarget.recordId) {
      const rec = items.find((i) => i.id === initialTarget.recordId);
      if (rec) {
        setEditingRecordId(rec.id);
        setCodigo(rec.Código);
        setDescripcion(rec.Descripción);
        setFechaVencimiento(rec['Fecha de Vencimiento']);
        setMovementType('egreso');
        setShowOperationForm(true);
      }
    } else if (initialTarget.codigo) {
      setCodigo(initialTarget.codigo);
      setMovementType('egreso');
      setShowOperationForm(true);
    } else {
      setShowOperationForm(false);
    }
    setFeedback(null);
    onClearInitialTarget?.();
  }, [initialTarget, items, onClearInitialTarget]);

  const activeUbicacion = creatingNewPosition ? newUbicacion.trim().toUpperCase() : selectedUbicacion;
  const activePosicion = creatingNewPosition ? newPosicion.trim().toUpperCase() : selectedPosicion;
  const hasSelectedPosition = Boolean(activeUbicacion && activePosicion);

  const positionsForSelectedUbicacion = useMemo(
    () => locationMap.get(selectedUbicacion) ?? [],
    [locationMap, selectedUbicacion]
  );

  // Global flat index of every (Ubicación, Posición) across the entire warehouse
  const allPositionsIndex = useMemo(() => {
    const list: Array<{ ubicacion: string; posicion: string }> = [];
    for (const [ubicacion, posList] of locationMap.entries()) {
      for (const posicion of posList) {
        list.push({ ubicacion, posicion });
      }
    }
    return list;
  }, [locationMap]);

  // Global search across ALL ubicaciones
  const globalPositionMatches = useMemo(() => {
    const q = positionSearch.trim().toUpperCase();
    if (!q) return [];
    const matches = allPositionsIndex.filter(
      (entry) =>
        entry.posicion.toUpperCase().includes(q) ||
        `${entry.ubicacion} ${entry.posicion}`.toUpperCase().includes(q)
    );
    matches.sort((a, b) => {
      const aExact = a.posicion.toUpperCase() === q ? 0 : 1;
      const bExact = b.posicion.toUpperCase() === q ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const aStarts = a.posicion.toUpperCase().startsWith(q) ? 0 : 1;
      const bStarts = b.posicion.toUpperCase().startsWith(q) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return a.posicion.localeCompare(b.posicion, undefined, { numeric: true });
    });
    return matches;
  }, [allPositionsIndex, positionSearch]);

  // Quick scan matches when no position is selected yet
  const quickScanMatches = useMemo(() => {
    const q = quickScanCode.trim().toLowerCase();
    if (!q) return [];
    return sortForPicking(
      items.filter(
        (i) =>
          i.Código.trim().toLowerCase().includes(q) ||
          i.Descripción.toLowerCase().includes(q)
      ),
      false
    ).slice(0, 12);
  }, [items, quickScanCode]);

  // Items currently stored in the active Ubicación + Posición
  const itemsInPosition = useMemo(() => {
    if (!activeUbicacion || !activePosicion) return [];
    return items
      .filter(
        (i) =>
          i.Ubicación.trim().toUpperCase() === activeUbicacion.toUpperCase() &&
          i.Posicion.trim().toUpperCase() === activePosicion.toUpperCase()
      )
      .sort(compareFefoFifo);
  }, [items, activeUbicacion, activePosicion]);

  const activeStockItemsInPosition = useMemo(
    () => itemsInPosition.filter((i) => i['Stock Actual'] > 0),
    [itemsInPosition]
  );

  const totalUnitsInPosition = useMemo(
    () => itemsInPosition.reduce((sum, i) => sum + i['Stock Actual'], 0),
    [itemsInPosition]
  );

  const alertsInPositionCount = useMemo(
    () => itemsInPosition.filter((i) => i.alertaActiva).length,
    [itemsInPosition]
  );

  const activePositionNivel = useMemo(() => {
    if (!activeUbicacion || !activePosicion) return null;
    const catNivel = catalogNivelMap.get(
      `${activeUbicacion.toUpperCase()}||${activePosicion.toUpperCase()}`
    );
    if (catNivel !== undefined) return catNivel;
    const withExplicit = itemsInPosition.find(
      (i) => i.nivel !== null && i.nivel !== undefined
    );
    return getEffectiveNivel(withExplicit?.nivel ?? null, activePosicion);
  }, [catalogNivelMap, itemsInPosition, activeUbicacion, activePosicion]);

  const isActiveDeposito = useMemo(
    () => isDepositoLocation(activeUbicacion),
    [activeUbicacion]
  );

  const isActiveProvisional = useMemo(
    () => isProvisionalPosition(activePosicion),
    [activePosicion]
  );

  // Track active stock & alert count per position
  const { alertCountByPosition, stockCountByPosition } = useMemo(() => {
    const alertMap = new Map<string, number>();
    const stockMap = new Map<string, number>();
    for (const item of items) {
      const key = `${(item.Ubicación || 'SIN UBICACION').trim().toUpperCase()}||${(
        item.Posicion || 'SIN POSICION'
      ).trim().toUpperCase()}`;
      if (item.alertaActiva) {
        alertMap.set(key, (alertMap.get(key) || 0) + 1);
      }
      if (item['Stock Actual'] > 0) {
        stockMap.set(key, (stockMap.get(key) || 0) + item['Stock Actual']);
      }
    }
    return { alertCountByPosition: alertMap, stockCountByPosition: stockMap };
  }, [items]);

  // Auto-lookup description and unidadesPorBulto in full DB when code changes
  const knownProductByCode = useMemo(() => {
    const clean = codigo.trim();
    if (!clean) return null;
    return items.find((i) => i.Código.trim() === clean && i.Descripción.trim() !== '') ?? null;
  }, [items, codigo]);

  const knownUxbForCode = useMemo(
    () => getSkuUnitsPerCase(items, codigo, articleCatalog),
    [items, codigo, articleCatalog]
  );

  useEffect(() => {
    setUxbStr(knownUxbForCode > 0 ? String(knownUxbForCode) : '');
    setEditingUxb(false);
  }, [codigo, knownUxbForCode]);

  const existingRecordInPosition = useMemo(() => {
    if (editingRecordId) {
      const byId = itemsInPosition.find((i) => i.id === editingRecordId);
      if (byId) return byId;
    }
    const clean = codigo.trim();
    if (!clean) return null;
    return itemsInPosition.find((i) => i.Código.trim() === clean) ?? null;
  }, [editingRecordId, itemsInPosition, codigo]);

  const existingLotsForCodeInPosition = useMemo(() => {
    const clean = codigo.trim();
    if (!clean) return [];
    return itemsInPosition.filter((i) => i.Código.trim() === clean && i['Stock Actual'] > 0);
  }, [itemsInPosition, codigo]);

  const existingUnitsForCodeInPosition = useMemo(
    () => existingLotsForCodeInPosition.reduce((sum, i) => sum + i['Stock Actual'], 0),
    [existingLotsForCodeInPosition]
  );

  const lotCountByCodeInPosition = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of itemsInPosition) {
      const c = item.Código.trim();
      if (!c) continue;
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    return counts;
  }, [itemsInPosition]);

  const backupPositionsForCode = useMemo(() => {
    const clean = codigo.trim();
    if (!clean) return [];
    return sortForPicking(
      items.filter(
        (i) =>
          i.Código.trim() === clean &&
          (!existingRecordInPosition || i.id !== existingRecordInPosition.id)
      ),
      true
    ).slice(0, 4);
  }, [items, codigo, existingRecordInPosition]);

  const handleUbicacionChange = (ub: string) => {
    setSelectedUbicacion(ub);
    setSelectedPosicion('');
    setPositionSearch('');
    setEditingRecordId(null);
    setShowOperationForm(false);
    setFeedback(null);
  };

  const handleClearSelection = () => {
    setCreatingNewPosition(false);
    setSelectedUbicacion('');
    setSelectedPosicion('');
    setPositionSearch('');
    setEditingRecordId(null);
    setShowOperationForm(false);
    setFeedback(null);
  };

  const handleSelectExistingItem = (item: InventoryItem) => {
    setEditingRecordId(item.id);
    setCodigo(item.Código);
    setDescripcion(item.Descripción);
    setFechaVencimiento(item['Fecha de Vencimiento']);
    setMovementType('egreso');
    setShowOperationForm(true);
    setFeedback(null);
    window.setTimeout(() => {
      operationFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 60);
  };

  const handleOpenNewLoadInPosition = (openScannerImmediately = false) => {
    setEditingRecordId(null);
    setCodigo('');
    setDescripcion('');
    setFechaVencimiento('');
    setCantidadStr('1');
    setMovementType('ingreso');
    setShowOperationForm(true);
    setFeedback(null);
    if (openScannerImmediately) {
      setScannerOpen(true);
    } else {
      window.setTimeout(() => {
        operationFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, 60);
    }
  };

  const handleCodeInput = (value: string) => {
    const clean = value.trim();
    setCodigo(value);
    setEditingRecordId(null);
    setFeedback(null);

    if (!clean) return;
    const inPos = itemsInPosition.find((i) => i.Código.trim() === clean);
    if (inPos) {
      setEditingRecordId(inPos.id);
      setDescripcion(inPos.Descripción);
      setFechaVencimiento(inPos['Fecha de Vencimiento']);
      setMovementType('egreso');
      return;
    }
    const globalMatch = items.find((i) => i.Código.trim() === clean && i.Descripción.trim() !== '');
    if (globalMatch) {
      setDescripcion(globalMatch.Descripción);
    }
  };

  const handleScannedBarcode = (scannedCode: string) => {
    handleCodeInput(scannedCode);
    setShowOperationForm(true);
  };

  // ==================== BULK MOVE POSITION LOGIC ====================
  const moveCandidateItems = useMemo(
    () => (moveIncludeZeroStock ? itemsInPosition : activeStockItemsInPosition),
    [moveIncludeZeroStock, itemsInPosition, activeStockItemsInPosition]
  );

  const openMovePositionModal = () => {
    const defaultCandidates =
      activeStockItemsInPosition.length > 0 ? activeStockItemsInPosition : itemsInPosition;
    const includeZero = activeStockItemsInPosition.length === 0;
    setMoveIncludeZeroStock(includeZero);
    setMoveSelectedIds(new Set(defaultCandidates.map((i) => i.id)));
    setMoveDestUbicacion(activeUbicacion);
    setMoveDestPosicion('');
    setMoveDestSearch('');
    setMoveDestCustomMode(false);
    setMoveError(null);
    setMoveModalOpen(true);
  };

  const moveDestPositionsList = useMemo(
    () => locationMap.get(moveDestUbicacion) ?? [],
    [locationMap, moveDestUbicacion]
  );

  const moveDestSearchMatches = useMemo(() => {
    const q = moveDestSearch.trim().toUpperCase();
    if (!q) return [];
    return allPositionsIndex
      .filter(
        (entry) =>
          entry.posicion.toUpperCase().includes(q) ||
          `${entry.ubicacion} ${entry.posicion}`.toUpperCase().includes(q)
      )
      .slice(0, 14);
  }, [allPositionsIndex, moveDestSearch]);

  const moveDestCleanUb = moveDestUbicacion.trim().toUpperCase();
  const moveDestCleanPos = moveDestPosicion.trim().toUpperCase();
  const moveDestNivel = useMemo(() => {
    if (!moveDestCleanUb || !moveDestCleanPos) return null;
    const cat = catalogNivelMap.get(`${moveDestCleanUb}||${moveDestCleanPos}`);
    if (cat !== undefined) return cat;
    return getEffectiveNivel(null, moveDestCleanPos);
  }, [catalogNivelMap, moveDestCleanUb, moveDestCleanPos]);

  const moveDestExistingUnits = useMemo(() => {
    if (!moveDestCleanUb || !moveDestCleanPos) return 0;
    return stockCountByPosition.get(`${moveDestCleanUb}||${moveDestCleanPos}`) ?? 0;
  }, [stockCountByPosition, moveDestCleanUb, moveDestCleanPos]);

  const selectedItemsToMove = useMemo(
    () => moveCandidateItems.filter((i) => moveSelectedIds.has(i.id)),
    [moveCandidateItems, moveSelectedIds]
  );

  const selectedUnitsToMove = useMemo(
    () => selectedItemsToMove.reduce((s, i) => s + i['Stock Actual'], 0),
    [selectedItemsToMove]
  );

  const handleConfirmMovePosition = async () => {
    setMoveError(null);
    if (!moveDestCleanUb || !moveDestCleanPos) {
      setMoveError('Elegí la Ubicación y la Posición destino.');
      return;
    }
    if (
      moveDestCleanUb === activeUbicacion.toUpperCase() &&
      moveDestCleanPos === activePosicion.toUpperCase()
    ) {
      setMoveError('El destino no puede ser la misma posición de origen.');
      return;
    }
    if (selectedItemsToMove.length === 0) {
      setMoveError('Seleccioná al menos una línea para trasladar.');
      return;
    }

    setIsMovingPosition(true);
    try {
      const nowTs = formatTimestamp();
      const updatedBatch: InventoryItem[] = selectedItemsToMove.map((item) => ({
        ...item,
        Ubicación: moveDestCleanUb,
        Posicion: moveDestCleanPos,
        ...(moveDestNivel !== null ? { nivel: moveDestNivel } : {}),
        'Última Actualizacion': nowTs,
      }));

      await putInventoryItemsBatch(updatedBatch);
      onUpsertItemsBatch(updatedBatch);

      const fromLabel = `${activeUbicacion} · ${activePosicion}`;
      const toLabel = `${moveDestCleanUb} · ${moveDestCleanPos}`;
      logUserActivity({
        modulo: 'Posición',
        accion: 'Trasladar posición',
        ubicacion: moveDestCleanUb,
        posicion: moveDestCleanPos,
        codigo:
          updatedBatch.length === 1
            ? updatedBatch[0].Código
            : `VARIOS (${new Set(updatedBatch.map((i) => i.Código)).size} cód.)`,
        descripcion:
          updatedBatch.length === 1
            ? updatedBatch[0].Descripción
            : `Traslado de ${updatedBatch.length} líneas`,
        cantidad: selectedUnitsToMove,
        detalle: `Origen: ${fromLabel} → Destino: ${toLabel}`,
      });
      setMoveModalOpen(false);
      setCreatingNewPosition(false);
      setSelectedUbicacion(moveDestCleanUb);
      setSelectedPosicion(moveDestCleanPos);
      setEditingRecordId(null);
      setShowOperationForm(false);
      setFeedback({
        type: 'success',
        message: `Traslado completado: ${updatedBatch.length} ${
          updatedBatch.length === 1 ? 'línea' : 'líneas'
        } (${selectedUnitsToMove.toLocaleString('es-AR')} u.) movidas de ${fromLabel} → ${toLabel}.`,
        detail: `Última Actualización: ${nowTs}`,
      });
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      setMoveError(err instanceof Error ? err.message : 'No se pudo completar el traslado.');
    } finally {
      setIsMovingPosition(false);
    }
  };

  // ==================== SINGLE MOVEMENT LOGIC ====================
  const cantidadInputNum = Math.max(0, Number.parseInt(cantidadStr || '0', 10) || 0);
  const parsedUxb = Math.max(0, Number.parseInt(uxbStr || '0', 10) || 0);
  const effectiveUnits = toUnitsFromInput(cantidadInputNum, inputUnit, parsedUxb);
  const missingUxb = inputUnit === 'bultos' && parsedUxb <= 0;
  const currentStock = existingRecordInPosition?.['Stock Actual'] ?? 0;

  let projectedStock = currentStock;
  let shortfall = 0;
  if (movementType === 'ingreso') {
    projectedStock = effectiveUnits;
  } else if (movementType === 'fijar') {
    projectedStock = effectiveUnits;
  } else if (movementType === 'egreso') {
    if (effectiveUnits > currentStock) {
      shortfall = effectiveUnits - currentStock;
      projectedStock = 0;
    } else {
      projectedStock = currentStock - effectiveUnits;
    }
  }

  const handleConfirmMovement = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    const ub = activeUbicacion;
    const pos = activePosicion;
    const cleanCode = codigo.trim();
    const cleanDesc = descripcion.trim() || knownProductByCode?.Descripción || '';

    if (!ub || !pos) {
      setFeedback({
        type: 'error',
        message: 'Seleccioná o escribí una Ubicación y Posición válidas.',
      });
      return;
    }
    if (!cleanCode) {
      setFeedback({
        type: 'error',
        message: 'Escaneá o ingresá un Código de barras.',
      });
      return;
    }
    if (!existingRecordInPosition && !cleanDesc) {
      setFeedback({
        type: 'error',
        message: 'Es un código nuevo: ingresá la Descripción del producto.',
      });
      return;
    }
    if (missingUxb) {
      setFeedback({
        type: 'error',
        message: 'Indicá cuántas unidades por bulto tiene este artículo para operar por bulto.',
      });
      return;
    }

    if (movementType === 'ingreso' && effectiveUnits <= 0) {
      setFeedback({
        type: 'error',
        message:
          inputUnit === 'bultos'
            ? 'Para registrar un ingreso por bulto, indicá una cantidad de bultos mayor a 0.'
            : 'Para registrar un ingreso, la cantidad debe ser mayor a 0.',
      });
      return;
    }

    if (movementType === 'egreso') {
      if (effectiveUnits <= 0) {
        setFeedback({
          type: 'error',
          message: 'Ingresá una cantidad mayor a 0 para descontar.',
        });
        return;
      }
      if (!existingRecordInPosition) {
        setFeedback({
          type: 'error',
          message: `Este producto no tiene stock cargado en ${ub} · ${pos}. No se permite stock negativo.`,
        });
        return;
      }
      if (effectiveUnits > existingRecordInPosition['Stock Actual']) {
        const nextHint = backupPositionsForCode[0]
          ? `Sugerencia FEFO/FIFO: completá el faltante desde ${backupPositionsForCode[0].Ubicación} · ${backupPositionsForCode[0].Posicion} (${backupPositionsForCode[0]['Stock Actual']} u. disp.).`
          : 'No hay otras posiciones con stock disponible para este código.';
        setFeedback({
          type: 'error',
          message: `Stock insuficiente: hay ${existingRecordInPosition['Stock Actual']} u. y pediste sacar ${effectiveUnits} u.${
            inputUnit === 'bultos' ? ` (${cantidadInputNum} bultos × ${parsedUxb})` : ''
          } (faltan ${effectiveUnits - existingRecordInPosition['Stock Actual']} u.).`,
          detail: nextHint,
        });
        return;
      }
    }

    setIsSaving(true);
    try {
      const nowTs = formatTimestamp();
      const targetIngresoDate = fechaIngreso.trim() || formatDateISO();
      const resolvedUxb =
        parsedUxb > 0 ? parsedUxb : existingRecordInPosition?.unidadesPorBulto ?? knownUxbForCode;
      const bultoNote =
        inputUnit === 'bultos'
          ? ` (${cantidadInputNum} ${cantidadInputNum === 1 ? 'bulto' : 'bultos'} × ${parsedUxb})`
          : '';
      const isDepositoEgreso = movementType === 'egreso' && isDepositoLocation(ub);
      let savedRecord: InventoryItem;

      if (movementType === 'ingreso') {
        const taxSource = existingRecordInPosition ?? knownProductByCode;
        savedRecord = {
          id: generateRecordId(),
          Ubicación: ub,
          Posicion: pos,
          Código: cleanCode,
          Descripción: cleanDesc || existingRecordInPosition?.Descripción || `PRODUCTO ${cleanCode}`,
          'Fecha de Ingreso': targetIngresoDate,
          'Fecha de Vencimiento': fechaVencimiento.trim(),
          'Última Actualizacion': nowTs,
          'Stock Actual': effectiveUnits,
          RUBRO: taxSource?.RUBRO ?? '',
          'SUB RUBRO': taxSource?.['SUB RUBRO'] ?? '',
          MARCA: taxSource?.MARCA ?? '',
          SUBMARCA: taxSource?.SUBMARCA ?? '',
          unidadesPorBulto: resolvedUxb,
          nivel: activePositionNivel,
        };
      } else if (existingRecordInPosition) {
        savedRecord = {
          ...existingRecordInPosition,
          Descripción: cleanDesc || existingRecordInPosition.Descripción,
          'Fecha de Vencimiento': fechaVencimiento.trim(),
          'Stock Actual': Math.max(0, projectedStock),
          'Última Actualizacion': nowTs,
          unidadesPorBulto: resolvedUxb,
          ...(isDepositoEgreso
            ? {
                alertaActiva: true,
                alertaMotivo: buildDepositoWithdrawalAlertMotivo(
                  effectiveUnits,
                  depositoWithdrawReason,
                  bultoNote,
                  existingRecordInPosition.alertaMotivo
                ),
                alertaFecha: nowTs,
              }
            : {}),
        };
      } else {
        savedRecord = {
          id: generateRecordId(),
          Ubicación: ub,
          Posicion: pos,
          Código: cleanCode,
          Descripción: cleanDesc,
          'Fecha de Ingreso': targetIngresoDate,
          'Fecha de Vencimiento': fechaVencimiento.trim(),
          'Última Actualizacion': nowTs,
          'Stock Actual': Math.max(0, projectedStock),
          RUBRO: knownProductByCode?.RUBRO ?? '',
          'SUB RUBRO': knownProductByCode?.['SUB RUBRO'] ?? '',
          MARCA: knownProductByCode?.MARCA ?? '',
          SUBMARCA: knownProductByCode?.SUBMARCA ?? '',
          unidadesPorBulto: resolvedUxb,
          nivel: activePositionNivel,
        };
      }

      const saved = await putInventoryItem(savedRecord);
      logUserActivity({
        modulo: 'Posición',
        accion:
          movementType === 'ingreso'
            ? 'Ingreso de stock'
            : movementType === 'egreso'
            ? 'Egreso de stock'
            : 'Fijar stock',
        ubicacion: saved.Ubicación,
        posicion: saved.Posicion,
        codigo: saved.Código,
        descripcion: saved.Descripción,
        cantidad:
          movementType === 'egreso' ? -effectiveUnits : effectiveUnits,
        detalle: `Stock actual: ${saved['Stock Actual']} u.${bultoNote}${
          isDepositoEgreso ? ' · Retiro Depósito' : ''
        }`,
      });
      onUpsertItem(saved);

      if (resolvedUxb > 0 && resolvedUxb !== knownUxbForCode) {
        await onUpdateUnitsPerCase(cleanCode, resolvedUxb);
      }

      if (creatingNewPosition) {
        setCreatingNewPosition(false);
        setSelectedUbicacion(ub);
        setSelectedPosicion(pos);
        setNewUbicacion('');
        setNewPosicion('');
      }

      setEditingRecordId(saved.id);
      if (isDepositoEgreso) {
        setDepositoWithdrawReason('');
      }
      const hadExistingLots = existingLotsForCodeInPosition.length > 0;
      const message =
        movementType === 'ingreso'
          ? `Nuevo lote ingresado (+${effectiveUnits} u.${bultoNote}, Ing. ${saved['Fecha de Ingreso']}) en ${ub} · ${pos}${
              hadExistingLots ? ' — Separado de los lotes anteriores' : ''
            }`
          : movementType === 'egreso'
          ? `Egreso -${effectiveUnits} u.${bultoNote} guardado en ${ub} · ${pos} (lote Ing. ${saved['Fecha de Ingreso']}) — Stock restante: ${saved['Stock Actual']} u.${
              isDepositoEgreso ? ' · Alerta de Retiro de Depósito registrada' : ''
            }`
          : `Conteo fijado en ${effectiveUnits} u.${bultoNote} en ${ub} · ${pos} (lote Ing. ${saved['Fecha de Ingreso']})`;

      setFeedback({
        type: 'success',
        message,
        detail: `Última Actualización: ${nowTs}`,
      });
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      setFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'No se pudo guardar el movimiento.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto w-full space-y-4 pb-4">
      {/* Global Success/Error Feedback when operating */}
      {feedback && !showOperationForm && (
        <div
          className={`p-3.5 rounded-2xl border flex items-start justify-between gap-2.5 text-sm ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
              : 'bg-red-50 border-red-200 text-red-950'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
            )}
            <div className="min-w-0 space-y-0.5">
              <p className="font-bold leading-snug">{feedback.message}</p>
              {feedback.detail && (
                <p className="text-xs opacity-85 font-mono tabular-nums">{feedback.detail}</p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="p-1 rounded-lg hover:bg-black/5 shrink-0"
            aria-label="Cerrar aviso"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* STEP 1: Selector de Posición (siempre limpio arriba) */}
      <section className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <MapPin className="w-5 h-5 text-orange-600 shrink-0" />
            <h2 className="text-base font-bold text-slate-900 truncate">
              Posición de trabajo
            </h2>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {hasSelectedPosition && !creatingNewPosition && (
              <button
                type="button"
                onClick={handleClearSelection}
                className="min-h-[40px] px-3 rounded-lg text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 inline-flex items-center gap-1 transition-colors"
              >
                <X className="w-3.5 h-3.5" />
                <span>Cambiar / Escanear</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setCreatingNewPosition((v) => !v);
                if (!creatingNewPosition) {
                  setNewUbicacion(selectedUbicacion || '');
                  setNewPosicion('');
                  setShowOperationForm(true);
                } else {
                  setShowOperationForm(false);
                }
                setEditingRecordId(null);
                setFeedback(null);
              }}
              className={`min-h-[40px] px-3 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-colors shrink-0 ${
                creatingNewPosition
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 hover:bg-slate-200 text-slate-800'
              }`}
            >
              <FolderPlus className="w-4 h-4" />
              <span>{creatingNewPosition ? 'Usar existente' : 'Nueva posición'}</span>
            </button>
          </div>
        </div>

        {!creatingNewPosition ? (
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
            <div className="md:col-span-4">
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Ubicación / Pasillo
              </label>
              <select
                value={selectedUbicacion}
                onChange={(e) => handleUbicacionChange(e.target.value)}
                className="w-full min-h-[48px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500"
              >
                <option value="">Elegir pasillo o depósito...</option>
                {ubicaciones.map((ub) => (
                  <option key={ub} value={ub}>
                    {ub} ({locationMap.get(ub)?.length ?? 0} pos.)
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-4">
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Posición
              </label>
              <select
                value={selectedPosicion}
                disabled={!selectedUbicacion}
                onChange={(e) => {
                  setSelectedPosicion(e.target.value);
                  setEditingRecordId(null);
                  setShowOperationForm(false);
                  setFeedback(null);
                }}
                className="w-full min-h-[48px] px-3 rounded-xl border border-slate-300 bg-slate-50 font-mono text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-50"
              >
                <option value="">
                  {selectedUbicacion ? 'Elegir posición...' : 'Primero elegí ubicación'}
                </option>
                {positionsForSelectedUbicacion.map((pos) => {
                  const key = `${selectedUbicacion.toUpperCase()}||${pos.toUpperCase()}`;
                  const alertCnt = alertCountByPosition.get(key) || 0;
                  const stockSum = stockCountByPosition.get(key) || 0;
                  const suffix =
                    alertCnt > 0
                      ? ` [⚠ ${alertCnt}]`
                      : stockSum === 0
                      ? ' (Libre)'
                      : '';
                  return (
                    <option key={pos} value={pos}>
                      {pos}
                      {suffix}
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="md:col-span-4">
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Búsqueda rápida de posición
              </label>
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={positionSearch}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPositionSearch(val);
                    const q = val.trim().toUpperCase();
                    if (!q) return;
                    const exactMatches = allPositionsIndex.filter(
                      (entry) => entry.posicion.toUpperCase() === q
                    );
                    const chosen =
                      exactMatches.find((m) => m.ubicacion === selectedUbicacion) ??
                      exactMatches[0];
                    if (chosen) {
                      setSelectedUbicacion(chosen.ubicacion);
                      setSelectedPosicion(chosen.posicion);
                      setEditingRecordId(null);
                      setShowOperationForm(false);
                      setFeedback(null);
                    }
                  }}
                  placeholder="Ej: A28, P17, TECHO..."
                  className="w-full min-h-[48px] pl-9 pr-9 rounded-xl border border-slate-200 bg-white text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
                {positionSearch && (
                  <button
                    type="button"
                    onClick={() => setPositionSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700"
                    aria-label="Limpiar búsqueda de posición"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
            </div>

            {positionSearch.trim() !== '' && (
              <div className="md:col-span-12 rounded-xl border border-slate-200 bg-slate-50 p-2.5 space-y-1.5">
                {globalPositionMatches.length === 0 ? (
                  <p className="text-xs text-slate-500 px-1.5 py-1">
                    Sin coincidencias en ninguna ubicación para "{positionSearch.trim()}".
                  </p>
                ) : (
                  <>
                    <p className="text-xs font-semibold text-slate-500 px-1 tabular-nums">
                      {globalPositionMatches.length}{' '}
                      {globalPositionMatches.length === 1
                        ? 'posición encontrada'
                        : 'posiciones encontradas'}
                    </p>
                    <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto">
                      {globalPositionMatches.slice(0, 18).map((entry) => {
                        const isCurrent =
                          entry.ubicacion === selectedUbicacion &&
                          entry.posicion === selectedPosicion;
                        const hasAlert =
                          (alertCountByPosition.get(
                            `${entry.ubicacion.toUpperCase()}||${entry.posicion.toUpperCase()}`
                          ) || 0) > 0;
                        return (
                          <button
                            key={`${entry.ubicacion}||${entry.posicion}`}
                            type="button"
                            onClick={() => {
                              setSelectedUbicacion(entry.ubicacion);
                              setSelectedPosicion(entry.posicion);
                              setPositionSearch('');
                              setEditingRecordId(null);
                              setShowOperationForm(false);
                              setFeedback(null);
                            }}
                            className={`min-h-[40px] px-3 py-1 rounded-lg border text-xs font-bold inline-flex items-center gap-1.5 transition-colors ${
                              isCurrent
                                ? 'bg-orange-600 border-orange-600 text-white'
                                : hasAlert
                                ? 'bg-red-50 border-red-300 hover:border-red-400 text-red-900'
                                : 'bg-white border-slate-200 hover:border-orange-400 text-slate-800'
                            }`}
                          >
                            {hasAlert && (
                              <AlertTriangle
                                className={`w-3.5 h-3.5 shrink-0 ${
                                  isCurrent ? 'text-white' : 'text-red-600'
                                }`}
                              />
                            )}
                            <span className="font-mono font-extrabold">{entry.posicion}</span>
                            <span
                              className={`text-[11px] font-semibold ${
                                isCurrent
                                  ? 'text-orange-100'
                                  : hasAlert
                                  ? 'text-red-700'
                                  : 'text-slate-500'
                              }`}
                            >
                              · {entry.ubicacion}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-xl bg-orange-50/70 border border-orange-200">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Ubicación (nueva o existente)
              </label>
              <input
                type="text"
                list="ubicaciones-datalist"
                value={newUbicacion}
                onChange={(e) => setNewUbicacion(e.target.value)}
                placeholder="Ej: PASILLO 1, DEPOSITO"
                className="w-full min-h-[48px] px-3 rounded-xl border border-slate-300 bg-white text-sm font-bold text-slate-900 uppercase focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
              <datalist id="ubicaciones-datalist">
                {ubicaciones.map((ub) => (
                  <option key={ub} value={ub} />
                ))}
              </datalist>
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Nueva Posición
              </label>
              <input
                type="text"
                value={newPosicion}
                onChange={(e) => setNewPosicion(e.target.value)}
                placeholder="Ej: A28, P17, RACK-4"
                className="w-full min-h-[48px] px-3 rounded-xl border border-slate-300 bg-white font-mono text-sm font-bold text-slate-900 uppercase focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
            </div>
          </div>
        )}
      </section>

      {/* STATE A: NO POSITION SELECTED -> Direct Camera Scanner to find/jump to product position */}
      {!hasSelectedPosition ? (
        <section className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4">
          <div className="space-y-1">
            <h3 className="text-base font-bold text-slate-900">
              O escaneá un producto directamente
            </h3>
            <p className="text-xs sm:text-sm text-slate-500">
              Si todavía no elegiste una posición arriba, escaneá el código de barras para ver en qué posiciones está guardado y abrirla al instante.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5">
            <button
              type="button"
              onClick={() => setQuickScannerOpen(true)}
              className="min-h-[54px] px-5 rounded-xl bg-orange-600 hover:bg-orange-700 active:scale-[0.98] text-white font-extrabold text-sm sm:text-base flex items-center justify-center gap-2.5 shadow-sm transition-all shrink-0"
            >
              <ScanBarcode className="w-5 h-5 shrink-0" />
              <span>Escanear Código con Cámara</span>
            </button>

            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={quickScanCode}
                onChange={(e) => setQuickScanCode(e.target.value)}
                placeholder="O escribí el código EAN / nombre del producto..."
                className="w-full min-h-[54px] pl-10 pr-9 rounded-xl border border-slate-300 bg-slate-50 font-mono text-sm font-semibold text-slate-900 placeholder:font-sans placeholder:font-normal placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
              />
              {quickScanCode && (
                <button
                  type="button"
                  onClick={() => setQuickScanCode('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700"
                  aria-label="Limpiar código"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {quickScanCode.trim() !== '' && (
            <div className="border-t border-slate-100 pt-3 space-y-2">
              {quickScanMatches.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No se encontraron posiciones con "{quickScanCode.trim()}". Elegí una posición arriba si querés cargarlo como ingreso nuevo.
                </p>
              ) : (
                <>
                  <p className="text-xs font-semibold text-slate-500 tabular-nums">
                    Posiciones donde está cargado (ordenadas por prioridad FEFO / FIFO):
                  </p>
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden">
                    {quickScanMatches.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setSelectedUbicacion(item.Ubicación.trim().toUpperCase());
                          setSelectedPosicion(item.Posicion.trim().toUpperCase());
                          setEditingRecordId(item.id);
                          setCodigo(item.Código);
                          setDescripcion(item.Descripción);
                          setFechaVencimiento(item['Fecha de Vencimiento']);
                          setMovementType('egreso');
                          setShowOperationForm(true);
                          setQuickScanCode('');
                        }}
                        className="w-full text-left px-4 py-3 bg-white hover:bg-orange-50/50 transition-colors flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-extrabold text-slate-900">
                              {item.Ubicación}
                            </span>
                            <span className="font-mono text-sm font-extrabold text-orange-700">
                              {item.Posicion}
                            </span>
                            <NivelBadge nivel={item.nivel} posicion={item.Posicion} compact />
                          </div>
                          <p className="text-sm font-semibold text-slate-800 truncate">
                            {item.Descripción}
                          </p>
                          <p className="text-xs text-slate-500 font-mono tabular-nums">
                            {item.Código} · Ing. {item['Fecha de Ingreso']}
                          </p>
                        </div>
                        <div className="text-right shrink-0 flex items-center gap-2.5">
                          <div>
                            <div className="font-mono text-base font-extrabold text-slate-950 tabular-nums">
                              {item['Stock Actual'].toLocaleString('es-AR')}
                            </div>
                            <span className="text-[11px] text-slate-500">u.</span>
                          </div>
                          <ArrowRight className="w-4 h-4 text-orange-600" />
                        </div>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      ) : (
        /* STATE B: POSITION SELECTED -> Immediately list what is inside the position FIRST, then operation panel on demand / side-by-side on desktop */
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* PRIMARY PANEL (comes FIRST on mobile right below the position selector!): Products inside position */}
          <div className={showOperationForm ? 'lg:col-span-7' : 'lg:col-span-12'}>
            <section className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
              <div className="px-4 py-3.5 border-b border-slate-200 bg-slate-900 text-white flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Package className="w-5 h-5 text-orange-400 shrink-0" />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base font-bold leading-tight truncate">
                        {activeUbicacion} ·{' '}
                        <span className="font-mono text-orange-300">{activePosicion}</span>
                      </h3>
                      {isActiveProvisional ? (
                        <span className="px-2 py-0.5 rounded bg-violet-500 text-white text-[11px] font-extrabold">
                          Provisoria
                        </span>
                      ) : (
                        <NivelBadge nivel={activePositionNivel} posicion={activePosicion} />
                      )}
                    </div>
                    <p className="text-xs text-slate-300 tabular-nums flex flex-wrap items-center gap-x-1.5 mt-0.5">
                      <span>
                        {itemsInPosition.length}{' '}
                        {itemsInPosition.length === 1 ? 'línea' : 'líneas'} ·{' '}
                        {totalUnitsInPosition.toLocaleString('es-AR')} unidades totales
                      </span>
                      {alertsInPositionCount > 0 && (
                        <span className="inline-flex items-center gap-1 text-red-300 font-bold">
                          · <AlertTriangle className="w-3.5 h-3.5" />
                          {alertsInPositionCount}{' '}
                          {alertsInPositionCount === 1 ? 'alerta activa' : 'alertas activas'}
                        </span>
                      )}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {itemsInPosition.length > 0 && (
                    <button
                      type="button"
                      onClick={openMovePositionModal}
                      className="min-h-[42px] px-3.5 rounded-xl bg-white hover:bg-slate-100 text-slate-950 text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                      title="Trasladar toda esta posición o líneas elegidas a otra ubicación en un solo paso"
                    >
                      <ArrowRightLeft className="w-4 h-4 text-orange-600" />
                      <span>Mover posición</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => handleOpenNewLoadInPosition(false)}
                    className="min-h-[42px] px-3.5 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                  >
                    <ScanBarcode className="w-4 h-4" />
                    <span>Escanear / Cargar aquí</span>
                  </button>
                </div>
              </div>

              {isActiveProvisional && (
                <div className="px-4 py-2.5 bg-violet-50 border-b border-violet-200 text-xs font-semibold text-violet-950 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <MapPin className="w-4 h-4 text-violet-700 shrink-0" />
                    <span>
                      Posición provisoria: usá <strong>Mover posición</strong> para pasarla completa a su lugar definitivo en altura.
                    </span>
                  </div>
                </div>
              )}

              {itemsInPosition.length === 0 ? (
                <div className="p-8 text-center space-y-3">
                  <Package className="w-10 h-10 text-slate-300 mx-auto" />
                  <div className="space-y-1">
                    <p className="text-sm font-bold text-slate-800">
                      Esta posición está vacía
                    </p>
                    <p className="text-xs text-slate-500 max-w-sm mx-auto">
                      Podés escanear un código de barras o ingresar un artículo manualmente para cargarlo en{' '}
                      <span className="font-mono font-bold text-slate-700">
                        {activeUbicacion} · {activePosicion}
                      </span>
                      .
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => handleOpenNewLoadInPosition(true)}
                      className="min-h-[44px] px-4 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-xs font-extrabold inline-flex items-center gap-1.5"
                    >
                      <ScanBarcode className="w-4 h-4" />
                      <span>Escanear con cámara</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleOpenNewLoadInPosition(false)}
                      className="min-h-[44px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold inline-flex items-center gap-1.5"
                    >
                      <Plus className="w-4 h-4" />
                      <span>Cargar manualmente</span>
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="px-4 py-2 bg-slate-50 border-b border-slate-100 text-xs text-slate-500 flex items-center justify-between gap-2">
                    <span>Tocá cualquier producto para descontar, sumar o ajustar conteo</span>
                    <span className="font-mono tabular-nums text-[11px]">
                      Orden FEFO / FIFO
                    </span>
                  </div>
                  <div className="divide-y divide-slate-100 max-h-[64vh] overflow-y-auto">
                    {itemsInPosition.map((item) => {
                      const isSelected = showOperationForm && editingRecordId === item.id;
                      const hasStock = item['Stock Actual'] > 0;
                      const hasAlert = Boolean(item.alertaActiva);
                      const multiLotSameCode =
                        (lotCountByCodeInPosition.get(item.Código.trim()) ?? 0) > 1;
                      const effectiveItemUxb =
                        getSkuUnitsPerCase(items, item.Código, articleCatalog) ||
                        item.unidadesPorBulto ||
                        0;
                      return (
                        <div
                          key={item.id}
                          onClick={() => handleSelectExistingItem(item)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleSelectExistingItem(item);
                            }
                          }}
                          className={`w-full text-left px-4 py-3.5 transition-colors flex items-start justify-between gap-3 cursor-pointer ${
                            isSelected
                              ? hasAlert
                                ? 'bg-red-50/70 ring-1 ring-inset ring-red-400'
                                : 'bg-orange-50/80 ring-1 ring-inset ring-orange-300'
                              : hasAlert
                              ? 'bg-red-50/40 hover:bg-red-50/70'
                              : 'hover:bg-slate-50'
                          }`}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <p className="text-sm font-bold text-slate-900 leading-snug break-words">
                              {item.Descripción || 'Sin descripción'}
                            </p>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600 tabular-nums">
                              <span
                                className={`font-mono font-bold ${
                                  hasAlert ? 'text-red-700' : 'text-slate-800'
                                }`}
                              >
                                {item.Código}
                              </span>
                              {hasAlert && (
                                <span className="inline-flex items-center gap-1 text-[11px] font-extrabold text-red-700">
                                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                  <span>Alerta activa</span>
                                </span>
                              )}
                              <span>·</span>
                              <span
                                className={
                                  multiLotSameCode
                                    ? 'px-1.5 py-0.5 rounded bg-amber-100 text-amber-950 font-mono font-bold text-[11px]'
                                    : 'font-mono'
                                }
                              >
                                Ing. {item['Fecha de Ingreso']}
                              </span>
                              {item['Fecha de Vencimiento'] && (
                                <>
                                  <span>·</span>
                                  <span className="font-semibold text-amber-700">
                                    Vence {item['Fecha de Vencimiento']}
                                  </span>
                                </>
                              )}
                            </div>
                            {hasAlert && (
                              <p className="text-xs font-bold text-red-700 break-words">
                                Motivo: {item.alertaMotivo || 'Inconsistencia detectada'}
                                {item.alertaFecha ? ` · ${item.alertaFecha}` : ''}
                              </p>
                            )}
                            <div className="flex items-center gap-1 text-[11px] text-slate-400 font-mono tabular-nums">
                              <Clock className="w-3 h-3" />
                              <span>Act. {item['Última Actualizacion']}</span>
                            </div>
                          </div>

                          <div className="flex flex-col items-end gap-2 shrink-0">
                            <div className="text-right">
                              <div
                                className={`font-mono text-xl font-extrabold tabular-nums leading-none ${
                                  hasStock ? 'text-slate-950' : 'text-slate-400'
                                }`}
                              >
                                {item['Stock Actual'].toLocaleString('es-AR')}
                              </div>
                              <span className="text-[11px] font-semibold text-slate-500">
                                unidades
                              </span>
                              {formatBultosEquivalent(item['Stock Actual'], effectiveItemUxb) && (
                                <div className="text-[11px] font-mono font-semibold text-orange-700 tabular-nums mt-0.5">
                                  {formatBultosEquivalent(item['Stock Actual'], effectiveItemUxb)}
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setAlertModalItem(item);
                              }}
                              className={`min-h-[34px] px-2.5 rounded-lg text-[11px] font-extrabold inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
                                hasAlert
                                  ? 'bg-red-600 hover:bg-red-700 text-white'
                                  : 'bg-slate-100 hover:bg-red-50 text-slate-600 hover:text-red-700'
                              }`}
                              title={
                                hasAlert
                                  ? 'Ver o resolver alerta activa'
                                  : 'Marcar alerta de inconsistencia'
                              }
                            >
                              <AlertTriangle className="w-3 h-3 shrink-0" />
                              <span>{hasAlert ? 'Con alerta' : 'Alerta'}</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </section>
          </div>

          {/* SECONDARY PANEL: Movement Form (appears cleanly when user selects a product or clicks "Escanear / Cargar aquí") */}
          {showOperationForm && (
            <div ref={operationFormRef} className="lg:col-span-5">
              <section className="bg-white rounded-2xl border border-slate-200 p-4 space-y-4">
                <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100">
                  <div className="min-w-0">
                    <h3 className="text-sm font-extrabold text-slate-900 truncate">
                      Operar en {activeUbicacion} · {activePosicion}
                    </h3>
                    <p className="text-xs text-slate-500">
                      Registrá egreso, ingreso o conteo físico
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowOperationForm(false)}
                    className="min-h-[36px] min-w-[36px] rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center shrink-0"
                    aria-label="Cerrar panel de operación"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setScannerOpen(true)}
                  className="w-full min-h-[48px] px-4 rounded-xl bg-orange-600 hover:bg-orange-700 active:scale-[0.98] text-white font-extrabold text-sm flex items-center justify-center gap-2 transition-all"
                >
                  <ScanBarcode className="w-5 h-5 shrink-0" />
                  <span>Escanear Código con Cámara</span>
                </button>

                <form onSubmit={handleConfirmMovement} className="space-y-3.5">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label
                        htmlFor="pos-codigo"
                        className="text-xs font-semibold text-slate-600"
                      >
                        Código de barras / EAN
                      </label>
                      {codigo.trim() && (
                        <span
                          className={`text-[11px] font-bold ${
                            knownProductByCode ? 'text-emerald-700' : 'text-amber-700'
                          }`}
                        >
                          {knownProductByCode ? 'Reconocido en base' : 'Código nuevo'}
                        </span>
                      )}
                    </div>
                    <input
                      id="pos-codigo"
                      type="text"
                      inputMode="numeric"
                      value={codigo}
                      onChange={(e) => handleCodeInput(e.target.value)}
                      placeholder="Escaneá o escribí el código EAN..."
                      className="w-full min-h-[46px] px-3.5 rounded-xl border border-slate-300 bg-slate-50 font-mono text-base font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="pos-descripcion"
                      className="block text-xs font-semibold text-slate-600 mb-1"
                    >
                      Descripción del producto
                    </label>
                    <input
                      id="pos-descripcion"
                      type="text"
                      value={descripcion}
                      onChange={(e) => setDescripcion(e.target.value)}
                      placeholder="Se autocompleta al escanear o escribir el código..."
                      className="w-full min-h-[46px] px-3.5 rounded-xl border border-slate-300 bg-white text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500"
                    />
                  </div>

                  {existingRecordInPosition?.alertaActiva && (
                    <div className="p-3 rounded-xl bg-red-50 border border-red-200 flex items-start justify-between gap-2.5">
                      <div className="flex items-start gap-2 min-w-0">
                        <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                        <div className="min-w-0 space-y-0.5">
                          <p className="text-xs font-extrabold text-red-900">
                            Código con alerta activa
                          </p>
                          <p className="text-xs font-semibold text-red-800 break-words">
                            {existingRecordInPosition.alertaMotivo || 'Inconsistencia detectada'}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setAlertModalItem(existingRecordInPosition)}
                        className="min-h-[34px] px-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-bold shrink-0 whitespace-nowrap"
                      >
                        Gestionar
                      </button>
                    </div>
                  )}

                  {/* Movement Mode Selector */}
                  <div>
                    <span className="block text-xs font-semibold text-slate-600 mb-1.5">
                      Tipo de operación
                    </span>
                    <div className="grid grid-cols-3 gap-2">
                      <button
                        type="button"
                        onClick={() => setMovementType('egreso')}
                        className={`min-h-[46px] px-2 rounded-xl border font-bold text-xs sm:text-sm flex items-center justify-center gap-1 transition-all ${
                          movementType === 'egreso'
                            ? 'bg-red-600 border-red-600 text-white'
                            : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        <Minus className="w-4 h-4 shrink-0" />
                        <span>Egreso</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setMovementType('ingreso')}
                        className={`min-h-[46px] px-2 rounded-xl border font-bold text-xs sm:text-sm flex items-center justify-center gap-1 transition-all ${
                          movementType === 'ingreso'
                            ? 'bg-emerald-600 border-emerald-600 text-white'
                            : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        <Plus className="w-4 h-4 shrink-0" />
                        <span>Ingreso</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setMovementType('fijar')}
                        className={`min-h-[46px] px-2 rounded-xl border font-bold text-xs sm:text-sm flex items-center justify-center gap-1 transition-all ${
                          movementType === 'fijar'
                            ? 'bg-slate-900 border-slate-900 text-white'
                            : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                        }`}
                      >
                        <Equal className="w-4 h-4 shrink-0" />
                        <span>Fijar</span>
                      </button>
                    </div>
                  </div>

                  {/* Quantity + Date */}
                  <div className="space-y-3">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="pos-cantidad"
                          className="block text-xs font-semibold text-slate-600"
                        >
                          {inputUnit === 'bultos' ? 'Cantidad (bultos)' : 'Cantidad (unidades)'}
                        </label>
                        <div className="inline-flex rounded-lg bg-slate-100 p-0.5 border border-slate-200">
                          <button
                            type="button"
                            onClick={() => setInputUnit('unidades')}
                            className={`px-2.5 py-1 rounded-md text-[11px] font-extrabold transition-colors ${
                              inputUnit === 'unidades'
                                ? 'bg-slate-900 text-white'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            Unidades
                          </button>
                          <button
                            type="button"
                            onClick={() => setInputUnit('bultos')}
                            className={`px-2.5 py-1 rounded-md text-[11px] font-extrabold transition-colors ${
                              inputUnit === 'bultos'
                                ? 'bg-orange-600 text-white'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            Bultos
                          </button>
                        </div>
                      </div>

                      {inputUnit === 'bultos' && (
                        <div className="p-2.5 rounded-xl bg-orange-50/70 border border-orange-200 space-y-1.5">
                          {parsedUxb > 0 && !editingUxb ? (
                            <div className="flex items-center justify-between gap-2">
                              <p className="text-[11px] font-bold text-orange-950 tabular-nums">
                                {cantidadInputNum} {cantidadInputNum === 1 ? 'bulto' : 'bultos'} ×{' '}
                                <span className="font-mono">{parsedUxb} u.</span> (Artículos) ={' '}
                                <span className="font-mono text-xs font-extrabold text-slate-950">
                                  {effectiveUnits.toLocaleString('es-AR')} u.
                                </span>
                              </p>
                              <button
                                type="button"
                                onClick={() => setEditingUxb(true)}
                                className="text-[11px] font-bold text-orange-800 hover:text-orange-950 underline shrink-0"
                              >
                                Cambiar
                              </button>
                            </div>
                          ) : (
                            <div className="flex items-center justify-between gap-2">
                              <label
                                htmlFor="pos-uxb"
                                className="text-[11px] font-bold text-orange-950"
                              >
                                Unid. por bulto
                              </label>
                              <div className="flex items-center gap-1.5">
                                <input
                                  id="pos-uxb"
                                  type="number"
                                  min={1}
                                  step={1}
                                  inputMode="numeric"
                                  value={uxbStr}
                                  onChange={(e) => setUxbStr(e.target.value)}
                                  placeholder="Ej: 12"
                                  className="w-20 min-h-[34px] px-2 rounded-lg border border-orange-300 bg-white font-mono text-sm font-extrabold text-center text-slate-950 tabular-nums focus:outline-none focus:ring-2 focus:ring-orange-500"
                                />
                                {parsedUxb > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => setEditingUxb(false)}
                                    className="text-[11px] font-bold text-slate-600 hover:text-slate-900"
                                  >
                                    Listo
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setCantidadStr(String(Math.max(0, cantidadInputNum - 1)))}
                          className="min-h-[46px] min-w-[44px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 font-bold flex items-center justify-center"
                          aria-label="Restar 1"
                        >
                          <Minus className="w-4 h-4" />
                        </button>
                        <input
                          id="pos-cantidad"
                          type="number"
                          min={0}
                          step={1}
                          inputMode="numeric"
                          value={cantidadStr}
                          onChange={(e) => setCantidadStr(e.target.value)}
                          className="w-full min-h-[46px] px-3 rounded-xl border border-slate-300 bg-slate-50 font-mono text-lg font-bold text-center text-slate-900 tabular-nums focus:outline-none focus:ring-2 focus:ring-orange-500"
                        />
                        <button
                          type="button"
                          onClick={() => setCantidadStr(String(cantidadInputNum + 1))}
                          className="min-h-[46px] min-w-[44px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 font-bold flex items-center justify-center"
                          aria-label="Sumar 1"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      </div>
                      <div className="flex gap-1.5">
                        {(inputUnit === 'bultos' ? [1, 2, 5, 10] : [6, 12, 24, 48]).map((pack) => (
                          <button
                            key={pack}
                            type="button"
                            onClick={() => setCantidadStr(String(cantidadInputNum + pack))}
                            className="flex-1 min-h-[34px] rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-mono font-bold text-slate-700"
                          >
                            +{pack}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {movementType === 'ingreso' && (
                        <div>
                          <label
                            htmlFor="pos-fecha-ingreso"
                            className="flex items-center gap-1 text-xs font-semibold text-slate-600 mb-1"
                          >
                            <Calendar className="w-3.5 h-3.5 text-emerald-600" />
                            Fecha de ingreso
                          </label>
                          <input
                            id="pos-fecha-ingreso"
                            type="date"
                            value={fechaIngreso}
                            onChange={(e) => setFechaIngreso(e.target.value)}
                            className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 bg-white font-mono text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500"
                          />
                        </div>
                      )}

                      <div className={movementType === 'ingreso' ? '' : 'sm:col-span-2'}>
                        <label
                          htmlFor="pos-vencimiento"
                          className="flex items-center gap-1 text-xs font-semibold text-slate-600 mb-1"
                        >
                          <Calendar className="w-3.5 h-3.5" />
                          Vencimiento (opcional)
                        </label>
                        <input
                          id="pos-vencimiento"
                          type="date"
                          value={fechaVencimiento}
                          onChange={(e) => setFechaVencimiento(e.target.value)}
                          className="w-full min-h-[42px] px-3 rounded-xl border border-slate-300 bg-white font-mono text-sm font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500"
                        />
                        {fechaVencimiento && (
                          <button
                            type="button"
                            onClick={() => setFechaVencimiento('')}
                            className="mt-1 text-xs font-semibold text-slate-500 hover:text-slate-800 underline"
                          >
                            Quitar vencimiento
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Live stock preview */}
                  {codigo.trim() && (
                    <div
                      className={`p-3 rounded-xl border text-xs sm:text-sm ${
                        shortfall > 0
                          ? 'bg-red-50 border-red-200 text-red-900'
                          : movementType === 'ingreso' && existingLotsForCodeInPosition.length > 0
                          ? 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
                          : 'bg-slate-50 border-slate-200 text-slate-700'
                      }`}
                    >
                      {movementType === 'ingreso' ? (
                        <div className="space-y-1 tabular-nums">
                          <div className="flex items-center justify-between gap-2 font-semibold">
                            <span>
                              Nuevo lote (Ing.{' '}
                              <strong className="font-mono text-slate-950">
                                {fechaIngreso || formatDateISO()}
                              </strong>
                              )
                            </span>
                            <strong className="font-mono text-emerald-800">
                              +{effectiveUnits} u.
                            </strong>
                          </div>
                          {existingLotsForCodeInPosition.length > 0 && (
                            <p className="text-xs text-emerald-900">
                              Ya hay{' '}
                              <strong className="font-mono">
                                {existingUnitsForCodeInPosition} u.
                              </strong>{' '}
                              en {existingLotsForCodeInPosition.length} lote(s) previo(s). Se
                              guardará como registro independiente.
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-2 font-semibold tabular-nums">
                          <span>
                            {existingRecordInPosition
                              ? `Lote ${existingRecordInPosition['Fecha de Ingreso']}: `
                              : 'Stock actual: '}
                            <strong className="font-mono text-slate-950">{currentStock} u.</strong>
                          </span>
                          <span className="flex items-center gap-1">
                            <ArrowRight className="w-3.5 h-3.5" />
                            <strong className="font-mono text-slate-950">
                              {shortfall > 0 ? 'Bloqueado' : `${projectedStock} u.`}
                            </strong>
                          </span>
                        </div>
                      )}

                      {shortfall > 0 && (
                        <div className="mt-2 space-y-1.5 text-xs text-red-800">
                          <p className="font-bold">
                            Faltan {shortfall} u. en esta posición (no se permite stock negativo).
                          </p>
                          {backupPositionsForCode.length > 0 && (
                            <div className="pt-1 border-t border-red-200">
                              <p className="font-semibold text-red-900 mb-1">
                                Siguientes posiciones sugeridas (FEFO / FIFO):
                              </p>
                              <ul className="space-y-1">
                                {backupPositionsForCode.map((b) => (
                                  <li key={b.id} className="flex items-center justify-between gap-2">
                                    <span className="font-mono font-bold">
                                      {b.Ubicación} · {b.Posicion}
                                    </span>
                                    <span className="tabular-nums">
                                      {b['Stock Actual']} u. · Ing. {b['Fecha de Ingreso']}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {movementType === 'egreso' && isActiveDeposito && (
                    <div className="p-3 rounded-xl bg-red-50 border border-red-200 space-y-2">
                      <div className="flex items-start gap-2 text-xs text-red-900">
                        <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                        <p className="font-bold leading-snug">
                          Retiro desde DEPÓSITO: quedará registrada una alerta automática en Control.
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {DEPOSITO_WITHDRAWAL_REASONS.map((reason) => {
                          const active = depositoWithdrawReason === reason;
                          return (
                            <button
                              key={reason}
                              type="button"
                              onClick={() => setDepositoWithdrawReason(active ? '' : reason)}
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
                        value={depositoWithdrawReason}
                        onChange={(e) => setDepositoWithdrawReason(e.target.value)}
                        placeholder="Motivo del retiro (opcional)..."
                        className="w-full min-h-[38px] px-3 rounded-lg border border-red-200 bg-white text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500"
                      />
                    </div>
                  )}

                  {feedback && (
                    <div
                      className={`p-3 rounded-xl border flex items-start gap-2 text-xs sm:text-sm ${
                        feedback.type === 'success'
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                          : 'bg-red-50 border-red-200 text-red-950'
                      }`}
                    >
                      {feedback.type === 'success' ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                      ) : (
                        <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-bold leading-snug">{feedback.message}</p>
                        {feedback.detail && (
                          <p className="text-[11px] opacity-85 font-mono tabular-nums">
                            {feedback.detail}
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={isSaving || shortfall > 0 || missingUxb}
                    className="w-full min-h-[50px] rounded-xl bg-slate-900 hover:bg-slate-800 active:scale-[0.98] text-white font-bold text-sm sm:text-base transition-all disabled:opacity-40"
                  >
                    {isSaving
                      ? 'Guardando...'
                      : movementType === 'ingreso'
                      ? inputUnit === 'bultos' && effectiveUnits > 0
                        ? `Confirmar Ingreso (+${effectiveUnits.toLocaleString('es-AR')} u.)`
                        : 'Confirmar Ingreso'
                      : movementType === 'egreso'
                      ? inputUnit === 'bultos' && effectiveUnits > 0
                        ? `Confirmar Egreso (-${effectiveUnits.toLocaleString('es-AR')} u.)`
                        : 'Confirmar Egreso'
                      : 'Confirmar Stock Contado'}
                  </button>
                </form>
              </section>
            </div>
          )}
        </div>
      )}

      {/* ==================== MODAL: MOVER POSICIÓN COMPLETA ==================== */}
      {moveModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Mover posición completa"
        >
          <div className="w-full sm:max-w-xl bg-white rounded-t-3xl sm:rounded-2xl shadow-2xl border border-slate-200 max-h-[90dvh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 bg-slate-950 text-white flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <ArrowRightLeft className="w-5 h-5 text-orange-400 shrink-0" />
                <div className="min-w-0">
                  <h3 className="text-base font-extrabold leading-tight truncate">
                    Mover posición en bloque
                  </h3>
                  <p className="text-xs text-slate-300 truncate">
                    Origen: <strong className="font-mono text-orange-300">{activeUbicacion} · {activePosicion}</strong>
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isMovingPosition}
                onClick={() => setMoveModalOpen(false)}
                className="min-h-[38px] min-w-[38px] rounded-lg hover:bg-slate-800 text-slate-300 flex items-center justify-center"
                aria-label="Cerrar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto space-y-4 flex-1">
              {/* Destination Picker */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-extrabold text-slate-700">
                    1. Elegí el destino
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setMoveDestCustomMode((v) => !v);
                      setMoveError(null);
                    }}
                    className="text-xs font-bold text-orange-700 hover:text-orange-800 underline"
                  >
                    {moveDestCustomMode ? 'Elegir de la lista' : 'Escribir posición nueva'}
                  </button>
                </div>

                {!moveDestCustomMode ? (
                  <div className="space-y-2.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">
                          Ubicación destino
                        </label>
                        <select
                          value={moveDestUbicacion}
                          onChange={(e) => {
                            setMoveDestUbicacion(e.target.value);
                            setMoveDestPosicion('');
                            setMoveError(null);
                          }}
                          className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500"
                        >
                          <option value="">Elegir ubicación...</option>
                          {ubicaciones.map((ub) => (
                            <option key={ub} value={ub}>
                              {ub}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">
                          Posición destino
                        </label>
                        <select
                          value={moveDestPosicion}
                          disabled={!moveDestUbicacion}
                          onChange={(e) => {
                            setMoveDestPosicion(e.target.value);
                            setMoveError(null);
                          }}
                          className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 bg-slate-50 font-mono text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-50"
                        >
                          <option value="">Elegir posición...</option>
                          {moveDestPositionsList.map((pos) => {
                            const key = `${moveDestUbicacion.toUpperCase()}||${pos.toUpperCase()}`;
                            const st = stockCountByPosition.get(key) || 0;
                            return (
                              <option key={pos} value={pos}>
                                {pos} {st === 0 ? '(Libre)' : `(${st} u.)`}
                              </option>
                            );
                          })}
                        </select>
                      </div>
                    </div>

                    <div className="relative">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={moveDestSearch}
                        onChange={(e) => setMoveDestSearch(e.target.value)}
                        placeholder="Buscar destino rápido (ej: B12, P8, TECHO)..."
                        className="w-full min-h-[42px] pl-9 pr-3 rounded-xl border border-slate-200 bg-white text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
                      />
                    </div>

                    {moveDestSearch.trim() !== '' && moveDestSearchMatches.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto p-2 rounded-xl bg-slate-50 border border-slate-200">
                        {moveDestSearchMatches.map((entry) => (
                          <button
                            key={`${entry.ubicacion}||${entry.posicion}`}
                            type="button"
                            onClick={() => {
                              setMoveDestUbicacion(entry.ubicacion);
                              setMoveDestPosicion(entry.posicion);
                              setMoveDestSearch('');
                              setMoveError(null);
                            }}
                            className="min-h-[34px] px-2.5 rounded-lg bg-white border border-slate-200 hover:border-orange-400 text-xs font-bold text-slate-800"
                          >
                            <span className="font-mono font-extrabold">{entry.posicion}</span>{' '}
                            <span className="text-slate-500">· {entry.ubicacion}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 mb-1">
                        Ubicación destino
                      </label>
                      <input
                        type="text"
                        list="ubicaciones-datalist-move"
                        value={moveDestUbicacion}
                        onChange={(e) => setMoveDestUbicacion(e.target.value)}
                        placeholder="Ej: PASILLO 8"
                        className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 bg-white text-sm font-bold uppercase focus:outline-none focus:ring-2 focus:ring-orange-500"
                      />
                      <datalist id="ubicaciones-datalist-move">
                        {ubicaciones.map((ub) => (
                          <option key={ub} value={ub} />
                        ))}
                      </datalist>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-slate-600 mb-1">
                        Posición destino
                      </label>
                      <input
                        type="text"
                        value={moveDestPosicion}
                        onChange={(e) => setMoveDestPosicion(e.target.value)}
                        placeholder="Ej: B14"
                        className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 bg-white font-mono text-sm font-bold uppercase focus:outline-none focus:ring-2 focus:ring-orange-500"
                      />
                    </div>
                  </div>
                )}

                {moveDestCleanUb && moveDestCleanPos && (
                  <div className="px-3 py-2 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      Destino:{' '}
                      <strong className="font-mono text-slate-950">
                        {moveDestCleanUb} · {moveDestCleanPos}
                      </strong>{' '}
                      · {getNivelDisplayInfo(moveDestNivel, moveDestCleanPos).shortLabel}
                    </span>
                    <span
                      className={`font-bold ${
                        moveDestExistingUnits === 0 ? 'text-emerald-700' : 'text-amber-700'
                      }`}
                    >
                      {moveDestExistingUnits === 0
                        ? 'Posición libre'
                        : `Ya tiene ${moveDestExistingUnits.toLocaleString('es-AR')} u.`}
                    </span>
                  </div>
                )}
              </div>

              {/* Lines checklist */}
              <div className="space-y-2 border-t border-slate-100 pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-extrabold text-slate-700">
                    2. Líneas a mover ({selectedItemsToMove.length} de {moveCandidateItems.length})
                  </span>
                  <div className="flex items-center gap-3 text-xs">
                    {itemsInPosition.length > activeStockItemsInPosition.length && (
                      <label className="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={moveIncludeZeroStock}
                          onChange={(e) => {
                            const nextInc = e.target.checked;
                            setMoveIncludeZeroStock(nextInc);
                            const nextList = nextInc ? itemsInPosition : activeStockItemsInPosition;
                            setMoveSelectedIds(new Set(nextList.map((i) => i.id)));
                          }}
                          className="rounded border-slate-300 text-orange-600 focus:ring-orange-500"
                        />
                        <span>Incluir stock 0</span>
                      </label>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        if (selectedItemsToMove.length === moveCandidateItems.length) {
                          setMoveSelectedIds(new Set());
                        } else {
                          setMoveSelectedIds(new Set(moveCandidateItems.map((i) => i.id)));
                        }
                      }}
                      className="font-bold text-orange-700 hover:text-orange-800 underline"
                    >
                      {selectedItemsToMove.length === moveCandidateItems.length
                        ? 'Destildar todo'
                        : 'Tildar todo'}
                    </button>
                  </div>
                </div>

                <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 border border-slate-200 rounded-xl">
                  {moveCandidateItems.map((item) => {
                    const checked = moveSelectedIds.has(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setMoveSelectedIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(item.id)) next.delete(item.id);
                            else next.add(item.id);
                            return next;
                          });
                        }}
                        className={`w-full text-left px-3 py-2.5 flex items-center justify-between gap-2.5 text-xs transition-colors ${
                          checked ? 'bg-orange-50/40' : 'bg-white opacity-60'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {checked ? (
                            <CheckSquare className="w-4 h-4 text-orange-600 shrink-0" />
                          ) : (
                            <Square className="w-4 h-4 text-slate-400 shrink-0" />
                          )}
                          <div className="min-w-0">
                            <p className="font-bold text-slate-900 truncate">
                              {item.Descripción}
                            </p>
                            <p className="font-mono text-[11px] text-slate-500">
                              {item.Código} · Ing. {item['Fecha de Ingreso']}
                            </p>
                          </div>
                        </div>
                        <span className="font-mono font-extrabold text-slate-900 shrink-0 tabular-nums">
                          {item['Stock Actual'].toLocaleString('es-AR')} u.
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {moveError && (
                <p className="text-xs font-bold text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">
                  {moveError}
                </p>
              )}
            </div>

            <div className="px-4 sm:px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3 shrink-0">
              <div className="text-xs text-slate-600 tabular-nums">
                <strong className="font-mono text-slate-950">{selectedItemsToMove.length}</strong>{' '}
                líneas ·{' '}
                <strong className="font-mono text-slate-950">
                  {selectedUnitsToMove.toLocaleString('es-AR')}
                </strong>{' '}
                u.
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isMovingPosition}
                  onClick={() => setMoveModalOpen(false)}
                  className="min-h-[44px] px-4 rounded-xl bg-white border border-slate-300 text-slate-700 text-xs font-bold hover:bg-slate-100"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={
                    isMovingPosition ||
                    selectedItemsToMove.length === 0 ||
                    !moveDestCleanUb ||
                    !moveDestCleanPos
                  }
                  onClick={() => void handleConfirmMovePosition()}
                  className="min-h-[44px] px-4 rounded-xl bg-orange-600 hover:bg-orange-700 text-white text-xs font-extrabold inline-flex items-center gap-1.5 disabled:opacity-40"
                >
                  <ArrowRightLeft className="w-4 h-4" />
                  <span>{isMovingPosition ? 'Trasladando...' : 'Confirmar traslado'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <BarcodeScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onDetected={handleScannedBarcode}
        title={`Escanear en ${activeUbicacion || 'Depósito'} · ${activePosicion || ''}`}
      />

      <BarcodeScannerModal
        isOpen={quickScannerOpen}
        onClose={() => setQuickScannerOpen(false)}
        onDetected={(code) => setQuickScanCode(code)}
        title="Escanear código para ubicar posición"
      />

      <AlertFlagModal
        item={alertModalItem}
        onClose={() => setAlertModalItem(null)}
        onSaved={(updated, action) => {
          onUpsertItem(updated);
          setFeedback({
            type: 'success',
            message:
              action === 'activated'
                ? `Alerta activada en ${updated.Código} (${updated.Ubicación} · ${updated.Posicion})`
                : `Alerta resuelta en ${updated.Código} (${updated.Ubicación} · ${updated.Posicion})`,
            detail: action === 'activated' ? updated.alertaMotivo : undefined,
          });
        }}
      />
    </div>
  );
};
