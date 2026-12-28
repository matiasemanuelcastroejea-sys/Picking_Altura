import React, { useMemo, useRef, useState } from 'react';
import {
  FileSpreadsheet,
  Upload,
  Download,
  CheckCircle2,
  AlertTriangle,
  Layers,
  MapPin,
  Plus,
  Trash2,
  ScanBarcode,
  Sparkles,
  Check,
  ChevronDown,
  ChevronUp,
  Info,
  Tag,
} from 'lucide-react';
import type { InventoryItem, PositionCatalogSlot, QuantityInputUnit } from '../types';
import { lookupArticleCatalogEntry, type ArticleCatalogEntry } from '../lib/csv';
import {
  downloadExampleExcelTemplate,
  exportPutawayLabelsExcel,
  exportPutawayPlanExcel,
  generatePutawayPlan,
  parsePutawayExcelFile,
  type IncomingExcelRow,
  type PutawayPlanRow,
  type PutawayStrategy,
} from '../lib/putaway';
import { formatDateISO, formatTimestamp } from '../lib/fifo';
import { getSkuUnitsPerCase, toUnitsFromInput } from '../lib/bultos';
import { getNivelDisplayInfo, isProvisionalPosition } from '../lib/warehouseRules';
import {
  appendInventoryItemsBatch,
  generateRecordId,
  isSheetWriteCancelled,
  putInventoryItem,
} from '../lib/db';
import { logUserActivity } from '../lib/activityLog';
import { BarcodeScannerModal } from './BarcodeScannerModal';
import { NivelBadge } from './NivelBadge';

interface PutawayExcelTabProps {
  items: InventoryItem[];
  positionCatalog?: PositionCatalogSlot[];
  articleCatalog?: Map<string, ArticleCatalogEntry>;
  onUpsertItem: (item: InventoryItem) => void;
  onUpdateUnitsPerCase: (codigo: string, uxb: number) => Promise<void>;
  onJumpToPosition: (target: { ubicacion: string; posicion: string; codigo: string; recordId: string }) => void;
}

type PlanFilter = 'todos' | 'provisorias' | 'misma' | 'vacia' | 'nuevos' | 'pendientes';

export const PutawayExcelTab: React.FC<PutawayExcelTabProps> = ({
  items,
  positionCatalog = [],
  articleCatalog,
  onUpsertItem,
  onUpdateUnitsPerCase,
  onJumpToPosition,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [incomingRows, setIncomingRows] = useState<IncomingExcelRow[]>([]);
  const [planRows, setPlanRows] = useState<PutawayPlanRow[]>([]);
  const [strategy, setStrategy] = useState<PutawayStrategy>('nicho_cascada');
  const [preferredUbicacion, setPreferredUbicacion] = useState<string>('TODAS');
  const [planFilter, setPlanFilter] = useState<PlanFilter>('todos');
  const [fileSummary, setFileSummary] = useState<{
    fileName: string;
    sheetName: string;
    codigoCol: string;
    cantidadCol: string;
    skippedRows: number;
  } | null>(null);

  const [isParsing, setIsParsing] = useState(false);
  const [isApplyingAll, setIsApplyingAll] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [showEmptyList, setShowEmptyList] = useState(false);

  // Manual quick-add line form
  const [manualOpen, setManualOpen] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [manualUnit, setManualUnit] = useState<QuantityInputUnit>('unidades');
  const [manualUxbStr, setManualUxbStr] = useState('');
  const [editingManualUxb, setEditingManualUxb] = useState(false);
  const [manualQty, setManualQty] = useState('12');
  const [manualDesc, setManualDesc] = useState('');
  const [manualExpiry, setManualExpiry] = useState('');
  const [labelFechaIngreso, setLabelFechaIngreso] = useState(() => formatDateISO());
  const [scannerOpen, setScannerOpen] = useState(false);

  // Per-row bulto helper state for pending plan rows
  const [rowBultoMode, setRowBultoMode] = useState<
    Record<string, { unit: QuantityInputUnit; bultosStr: string; uxbStr: string; editingUxb?: boolean }>
  >({});

  const { ubicaciones, emptySlotsList } = useMemo(() => {
    const ubSet = new Set<string>();
    const posStock = new Map<
      string,
      { ubicacion: string; posicion: string; total: number; nivel: number | null }
    >();

    for (const slot of positionCatalog) {
      if (!slot.ubicacion || !slot.posicion) continue;
      ubSet.add(slot.ubicacion);
      posStock.set(`${slot.ubicacion}||${slot.posicion}`, {
        ubicacion: slot.ubicacion,
        posicion: slot.posicion,
        total: 0,
        nivel: slot.nivel,
      });
    }

    for (const item of items) {
      const ub = item.Ubicación.trim().toUpperCase() || 'SIN UBICACION';
      const pos = item.Posicion.trim().toUpperCase() || 'SIN POSICION';
      ubSet.add(ub);
      const key = `${ub}||${pos}`;
      const existing = posStock.get(key);
      if (existing) {
        existing.total += item['Stock Actual'];
        if (existing.nivel === null && item.nivel !== null && item.nivel !== undefined) {
          existing.nivel = item.nivel;
        }
      } else {
        posStock.set(key, {
          ubicacion: ub,
          posicion: pos,
          total: item['Stock Actual'],
          nivel: item.nivel ?? null,
        });
      }
    }

    const empties = Array.from(posStock.values())
      .filter((p) => p.total === 0 && !isProvisionalPosition(p.posicion))
      .sort((a, b) => {
        const u = a.ubicacion.localeCompare(b.ubicacion, undefined, { numeric: true });
        if (u !== 0) return u;
        return a.posicion.localeCompare(b.posicion, undefined, { numeric: true });
      });

    return {
      ubicaciones: Array.from(ubSet).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      emptySlotsList: empties,
    };
  }, [items, positionCatalog]);

  const rebuildPlan = (
    rows: IncomingExcelRow[],
    nextStrategy: PutawayStrategy,
    nextPrefUb: string
  ) => {
    if (rows.length === 0) {
      setPlanRows([]);
      return;
    }
    const { plan } = generatePutawayPlan(
      rows,
      items,
      nextStrategy,
      nextPrefUb,
      positionCatalog,
      articleCatalog
    );
    setPlanRows(plan);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setErrorMsg(null);
    setSuccessMsg(null);
    setIsParsing(true);

    try {
      const parsed = await parsePutawayExcelFile(file);
      if (parsed.rows.length === 0) {
        setErrorMsg(
          'No se encontraron filas válidas con Código de barras y Cantidad mayor a 0 en el archivo.'
        );
        return;
      }

      let convertedBultosCount = 0;
      let missingUxbCount = 0;
      const initialRowDrafts: Record<
        string,
        { unit: QuantityInputUnit; bultosStr: string; uxbStr: string }
      > = {};

      const preparedRows = parsed.rows.map((r) => {
        if (!parsed.detectedColumns.isBultosColumn) return r;
        const uxb = getSkuUnitsPerCase(items, r.codigo, articleCatalog);
        if (uxb > 0) {
          convertedBultosCount++;
          initialRowDrafts[r.rowId] = {
            unit: 'bultos',
            bultosStr: String(r.cantidad),
            uxbStr: String(uxb),
          };
          return { ...r, cantidad: r.cantidad * uxb };
        }
        missingUxbCount++;
        initialRowDrafts[r.rowId] = {
          unit: 'bultos',
          bultosStr: String(r.cantidad),
          uxbStr: '',
        };
        return r;
      });

      setIncomingRows(preparedRows);
      setRowBultoMode(initialRowDrafts);
      setFileSummary({
        fileName: file.name,
        sheetName: parsed.sheetName,
        codigoCol: parsed.detectedColumns.codigoCol,
        cantidadCol: parsed.detectedColumns.cantidadCol,
        skippedRows: parsed.skippedRows,
      });

      const { plan } = generatePutawayPlan(
        preparedRows,
        items,
        strategy,
        preferredUbicacion,
        positionCatalog,
        articleCatalog
      );
      setPlanRows(plan);
      setPlanFilter('todos');
      const bultoSummary = parsed.detectedColumns.isBultosColumn
        ? ` Columna de bultos detectada: ${convertedBultosCount} convertidos a unidades${
            missingUxbCount > 0 ? ` (${missingUxbCount} sin Unid./bulto cargadas)` : ''
          }.`
        : '';
      setSuccessMsg(
        `Se analizaron ${preparedRows.length} códigos de "${file.name}" y se generaron sugerencias de ubicación.${bultoSummary}`
      );
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'No se pudo leer el archivo Excel. Verificá que sea .xlsx, .xls o .csv.'
      );
    } finally {
      setIsParsing(false);
    }
  };

  const handleStrategyChange = (nextStrategy: PutawayStrategy) => {
    setStrategy(nextStrategy);
    if (incomingRows.length > 0) {
      // Preserve already-applied rows and recompute pending ones
      const appliedById = new Map(planRows.filter((r) => r.applied).map((r) => [r.rowId, r]));
      const { plan } = generatePutawayPlan(
        incomingRows,
        items,
        nextStrategy,
        preferredUbicacion,
        positionCatalog,
        articleCatalog
      );
      setPlanRows(plan.map((row) => appliedById.get(row.rowId) ?? row));
    }
  };

  const handlePreferredUbicacionChange = (nextUb: string) => {
    setPreferredUbicacion(nextUb);
    if (incomingRows.length > 0) {
      const appliedById = new Map(planRows.filter((r) => r.applied).map((r) => [r.rowId, r]));
      const { plan } = generatePutawayPlan(
        incomingRows,
        items,
        strategy,
        nextUb,
        positionCatalog,
        articleCatalog
      );
      setPlanRows(plan.map((row) => appliedById.get(row.rowId) ?? row));
    }
  };

  const handleManualCodeChange = (nextCode: string) => {
    setManualCode(nextCode);
    setEditingManualUxb(false);
    const clean = nextCode.trim();
    if (!clean) {
      setManualUxbStr('');
      return;
    }
    const catEntry = lookupArticleCatalogEntry(articleCatalog, clean);
    const knownUxb = getSkuUnitsPerCase(items, clean, articleCatalog);
    setManualUxbStr(knownUxb > 0 ? String(knownUxb) : '');
    const known = items.find((i) => i.Código.trim() === clean && i.Descripción.trim());
    const resolvedDesc = known?.Descripción || catEntry?.descripcion || '';
    if (resolvedDesc && !manualDesc.trim()) {
      setManualDesc(resolvedDesc);
    }
  };

  const manualRawQty = Math.max(0, Number.parseInt(manualQty || '0', 10) || 0);
  const manualParsedUxb = Math.max(0, Number.parseInt(manualUxbStr || '0', 10) || 0);
  const manualTotalUnits = toUnitsFromInput(manualRawQty, manualUnit, manualParsedUxb);

  const handleAddManualLine = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanCode = manualCode.trim();
    if (!cleanCode) return;
    if (manualUnit === 'bultos' && manualParsedUxb <= 0) {
      setErrorMsg('Indicá cuántas unidades trae el bulto para agregar la línea por bulto.');
      return;
    }
    const qty = Math.max(1, manualTotalUnits);

    const rowId = `man-${Date.now()}-${cleanCode}`;
    const newRow: IncomingExcelRow = {
      rowId,
      codigo: cleanCode,
      cantidad: qty,
      descripcionExcel: manualDesc.trim(),
      fechaVencimiento: manualExpiry.trim(),
      mergedCount: 1,
    };

    const nextIncoming = [newRow, ...incomingRows];
    setIncomingRows(nextIncoming);

    if (manualUnit === 'bultos' && manualParsedUxb > 0) {
      setRowBultoMode((prev) => ({
        ...prev,
        [rowId]: {
          unit: 'bultos',
          bultosStr: String(Math.max(1, manualRawQty)),
          uxbStr: String(manualParsedUxb),
        },
      }));
      const existingUxb = getSkuUnitsPerCase(items, cleanCode, articleCatalog);
      if (manualParsedUxb !== existingUxb) {
        await onUpdateUnitsPerCase(cleanCode, manualParsedUxb);
      }
    }

    const appliedById = new Map(planRows.filter((r) => r.applied).map((r) => [r.rowId, r]));
    const { plan } = generatePutawayPlan(
      nextIncoming,
      items,
      strategy,
      preferredUbicacion,
      positionCatalog,
      articleCatalog
    );
    setPlanRows(plan.map((row) => appliedById.get(row.rowId) ?? row));

    setManualCode('');
    setManualDesc('');
    setManualExpiry('');
    setManualUxbStr('');
    setEditingManualUxb(false);
    setManualQty(manualUnit === 'bultos' ? '1' : '12');
    setErrorMsg(null);
  };

  const handleRemoveRow = (rowId: string) => {
    setIncomingRows((prev) => prev.filter((r) => r.rowId !== rowId));
    setPlanRows((prev) => prev.filter((r) => r.rowId !== rowId));
  };

  const updatePlanRow = (rowId: string, patch: Partial<PutawayPlanRow>) => {
    setPlanRows((prev) => prev.map((r) => (r.rowId === rowId ? { ...r, ...patch } : r)));
  };

  const applySingleRow = async (row: PutawayPlanRow): Promise<boolean> => {
    if (row.applied) return true;

    const selectedCandidate = row.candidates.find((c) => c.key === row.selectedCandidateKey);
    const targetUbicacion = selectedCandidate
      ? selectedCandidate.ubicacion.trim().toUpperCase()
      : row.customUbicacion.trim().toUpperCase();
    const targetPosicion = selectedCandidate
      ? selectedCandidate.posicion.trim().toUpperCase()
      : row.customPosicion.trim().toUpperCase();

    if (!targetUbicacion || !targetPosicion) {
      setErrorMsg(`Definí Ubicación y Posición para el código ${row.codigo} antes de cargar.`);
      return false;
    }

    const rowDraft = rowBultoMode[row.rowId];
    const draftUxb = rowDraft ? Math.max(0, Number.parseInt(rowDraft.uxbStr || '0', 10) || 0) : 0;
    const catEntry = lookupArticleCatalogEntry(articleCatalog, row.codigo);
    const knownUxb = getSkuUnitsPerCase(items, row.codigo, articleCatalog);
    const resolvedUxb = draftUxb > 0 ? draftUxb : knownUxb;

    const qty = Math.max(1, Math.trunc(Number(row.cantidad) || 0));
    const desc = row.descripcion.trim() || catEntry?.descripcion || `PRODUCTO ${row.codigo}`;
    const nowTs = formatTimestamp();
    const incomingDate = labelFechaIngreso || formatDateISO();

    // Nunca consolidar con unidades ya existentes en la posición:
    // siempre registrar un lote separado diferenciado por su Fecha de Ingreso.
    const knownTax = items.find((i) => i.Código.trim() === row.codigo.trim());
    const savedRecord: InventoryItem = {
      id: generateRecordId(),
      Ubicación: targetUbicacion,
      Posicion: targetPosicion,
      Código: row.codigo.trim(),
      Descripción: desc,
      'Fecha de Ingreso': incomingDate,
      'Fecha de Vencimiento': row.fechaVencimiento.trim(),
      'Última Actualizacion': nowTs,
      'Stock Actual': qty,
      RUBRO: knownTax?.RUBRO || catEntry?.RUBRO || '',
      'SUB RUBRO': knownTax?.['SUB RUBRO'] || catEntry?.['SUB RUBRO'] || '',
      MARCA: knownTax?.MARCA || catEntry?.MARCA || '',
      SUBMARCA: knownTax?.SUBMARCA || catEntry?.SUBMARCA || '',
      unidadesPorBulto: resolvedUxb,
      ...(selectedCandidate?.nivel !== null && selectedCandidate?.nivel !== undefined
        ? { nivel: selectedCandidate.nivel }
        : {}),
    };

    try {
      const saved = await putInventoryItem(savedRecord);
      logUserActivity({
        modulo: 'Ingresar Excel',
        accion: 'Ingreso desde Excel',
        ubicacion: saved.Ubicación,
        posicion: saved.Posicion,
        codigo: saved.Código,
        descripcion: saved.Descripción,
        cantidad: qty,
        detalle: `Ing. ${incomingDate}`,
      });
      onUpsertItem(saved);
      if (resolvedUxb > 0 && resolvedUxb !== knownUxb) {
        await onUpdateUnitsPerCase(row.codigo, resolvedUxb);
      }

      const bultoNote =
        rowDraft?.unit === 'bultos' && draftUxb > 0
          ? ` (${Math.max(1, Number.parseInt(rowDraft.bultosStr || '1', 10) || 1)} bultos × ${draftUxb})`
          : '';

      updatePlanRow(row.rowId, {
        applied: true,
        appliedTimestamp: nowTs,
        appliedSummary: `Nuevo lote +${qty} u.${bultoNote} en ${targetUbicacion} · ${targetPosicion} (Ing. ${incomingDate})`,
      });

      return true;
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return false;
      setErrorMsg(err instanceof Error ? err.message : 'No se pudo guardar el ingreso.');
      return false;
    }
  };

  const handleApplyAllPending = async () => {
    setErrorMsg(null);
    setSuccessMsg(null);
    const pending = planRows.filter((r) => !r.applied);
    if (pending.length === 0) return;

    const prepared: Array<{
      row: PutawayPlanRow;
      record: InventoryItem;
      summary: string;
      resolvedUxb: number;
      knownUxb: number;
    }> = [];
    const nowTs = formatTimestamp();
    const incomingDate = labelFechaIngreso || formatDateISO();

    for (const row of pending) {
      const selected = row.candidates.find((c) => c.key === row.selectedCandidateKey);
      const targetUbicacion = selected
        ? selected.ubicacion.trim().toUpperCase()
        : row.customUbicacion.trim().toUpperCase();
      const targetPosicion = selected
        ? selected.posicion.trim().toUpperCase()
        : row.customPosicion.trim().toUpperCase();
      if (!targetUbicacion || !targetPosicion) {
        setErrorMsg(
          `El código ${row.codigo} no tiene Ubicación/Posición asignada. Completala antes de confirmar todo.`
        );
        return;
      }

      const rowDraft = rowBultoMode[row.rowId];
      const draftUxb = rowDraft ? Math.max(0, Number.parseInt(rowDraft.uxbStr || '0', 10) || 0) : 0;
      const catEntry = lookupArticleCatalogEntry(articleCatalog, row.codigo);
      const knownUxb = getSkuUnitsPerCase(items, row.codigo, articleCatalog);
      const resolvedUxb = draftUxb > 0 ? draftUxb : knownUxb;
      const qty = Math.max(1, Math.trunc(Number(row.cantidad) || 0));
      const desc = row.descripcion.trim() || catEntry?.descripcion || `PRODUCTO ${row.codigo}`;
      const knownTax = items.find((i) => i.Código.trim() === row.codigo.trim());

      const record: InventoryItem = {
        id: generateRecordId(),
        Ubicación: targetUbicacion,
        Posicion: targetPosicion,
        Código: row.codigo.trim(),
        Descripción: desc,
        'Fecha de Ingreso': incomingDate,
        'Fecha de Vencimiento': row.fechaVencimiento.trim(),
        'Última Actualizacion': nowTs,
        'Stock Actual': qty,
        RUBRO: knownTax?.RUBRO || catEntry?.RUBRO || '',
        'SUB RUBRO': knownTax?.['SUB RUBRO'] || catEntry?.['SUB RUBRO'] || '',
        MARCA: knownTax?.MARCA || catEntry?.MARCA || '',
        SUBMARCA: knownTax?.SUBMARCA || catEntry?.SUBMARCA || '',
        unidadesPorBulto: resolvedUxb,
        ...(selected?.nivel !== null && selected?.nivel !== undefined
          ? { nivel: selected.nivel }
          : {}),
      };

      const bultoNote =
        rowDraft?.unit === 'bultos' && draftUxb > 0
          ? ` (${Math.max(1, Number.parseInt(rowDraft.bultosStr || '1', 10) || 1)} bultos × ${draftUxb})`
          : '';

      prepared.push({
        row,
        record,
        summary: `Nuevo lote +${qty} u.${bultoNote} en ${targetUbicacion} · ${targetPosicion} (Ing. ${incomingDate})`,
        resolvedUxb,
        knownUxb,
      });
    }

    setIsApplyingAll(true);
    try {
      const savedRecords = await appendInventoryItemsBatch(prepared.map((p) => p.record));
      const totalUnitsBatch = savedRecords.reduce((sum, r) => sum + r['Stock Actual'], 0);
      const distinctCodesBatch = new Set(savedRecords.map((r) => r.Código.trim())).size;
      logUserActivity({
        modulo: 'Ingresar Excel',
        accion: 'Ingreso masivo Excel',
        codigo:
          savedRecords.length === 1
            ? savedRecords[0].Código
            : `VARIOS (${distinctCodesBatch} cód.)`,
        descripcion:
          savedRecords.length === 1
            ? savedRecords[0].Descripción
            : `Carga masiva desde Excel (${savedRecords.length} líneas)`,
        cantidad: totalUnitsBatch,
        detalle: `${savedRecords.length} lotes ingresados · Ing. ${incomingDate}`,
      });
      const summaryByRowId = new Map<string, string>();
      savedRecords.forEach((saved, idx) => {
        onUpsertItem(saved);
        summaryByRowId.set(prepared[idx].row.rowId, prepared[idx].summary);
      });

      setPlanRows((prev) =>
        prev.map((r) => {
          const sum = summaryByRowId.get(r.rowId);
          return sum
            ? { ...r, applied: true, appliedTimestamp: nowTs, appliedSummary: sum }
            : r;
        })
      );

      setSuccessMsg(
        `Se cargaron ${savedRecords.length} ${savedRecords.length === 1 ? 'producto' : 'productos'} en Google Sheets con fecha y hora actualizada.`
      );
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      setErrorMsg(
        err instanceof Error ? err.message : 'Ocurrió un error al guardar el ingreso masivo.'
      );
    } finally {
      setIsApplyingAll(false);
    }
  };

  // Plan summary metrics
  const planStats = useMemo(() => {
    let provisionalCount = 0;
    let sameCount = 0;
    let emptyCount = 0;
    let newCount = 0;
    let pendingCount = 0;
    let pendingUnits = 0;
    let appliedCount = 0;

    for (const r of planRows) {
      const cand = r.candidates.find((c) => c.key === r.selectedCandidateKey);
      if (!r.isKnownInDb) newCount++;
      if (cand?.reason === 'POSICION_PROVISORIA') {
        provisionalCount++;
      } else if (
        cand?.reason === 'MISMO_PRODUCTO_ACTIVO' ||
        cand?.reason === 'MISMO_PRODUCTO_HISTORICO'
      ) {
        sameCount++;
      } else if (
        cand?.reason === 'NICHO_PASILLO_1_7' ||
        cand?.reason === 'PASILLO_1_7_LIBRE' ||
        cand?.reason === 'REBALSE_PASILLO_8_11' ||
        cand?.reason === 'DEPOSITO_NIVEL' ||
        cand?.reason === 'POSICION_VACIA'
      ) {
        emptyCount++;
      }
      if (r.applied) {
        appliedCount++;
      } else {
        pendingCount++;
        pendingUnits += r.cantidad;
      }
    }

    return {
      provisionalCount,
      sameCount,
      emptyCount,
      newCount,
      pendingCount,
      pendingUnits,
      appliedCount,
    };
  }, [planRows]);

  const filteredPlanRows = useMemo(() => {
    return planRows.filter((r) => {
      const cand = r.candidates.find((c) => c.key === r.selectedCandidateKey);
      if (planFilter === 'provisorias') {
        return cand?.reason === 'POSICION_PROVISORIA';
      }
      if (planFilter === 'misma') {
        return cand?.reason === 'MISMO_PRODUCTO_ACTIVO' || cand?.reason === 'MISMO_PRODUCTO_HISTORICO';
      }
      if (planFilter === 'vacia') {
        return (
          cand?.reason === 'NICHO_PASILLO_1_7' ||
          cand?.reason === 'PASILLO_1_7_LIBRE' ||
          cand?.reason === 'REBALSE_PASILLO_8_11' ||
          cand?.reason === 'DEPOSITO_NIVEL' ||
          cand?.reason === 'POSICION_VACIA'
        );
      }
      if (planFilter === 'nuevos') {
        return !r.isKnownInDb;
      }
      if (planFilter === 'pendientes') {
        return !r.applied;
      }
      return true;
    });
  }, [planRows, planFilter]);

  const renderBadge = (row: PutawayPlanRow) => {
    if (row.applied) {
      return (
        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 text-[11px] font-bold uppercase tracking-tight">
          <Check className="w-3 h-3" />
          Cargado
        </span>
      );
    }
    const cand = row.candidates.find((c) => c.key === row.selectedCandidateKey);
    if (!cand) {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-slate-200 text-slate-800 text-[11px] font-bold uppercase tracking-tight">
          Posición nueva
        </span>
      );
    }
    if (cand.reason === 'POSICION_PROVISORIA') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-violet-100 text-violet-950 border border-violet-200 text-[11px] font-extrabold uppercase tracking-tight">
          Provisoria · Pendiente subir
        </span>
      );
    }
    if (cand.reason === 'NICHO_PASILLO_1_7') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 text-[11px] font-bold uppercase tracking-tight">
          {cand.reasonLabel}
        </span>
      );
    }
    if (cand.reason === 'PASILLO_1_7_LIBRE') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-sky-100 text-sky-900 text-[11px] font-bold uppercase tracking-tight">
          Pasillo 1–7 libre
        </span>
      );
    }
    if (cand.reason === 'REBALSE_PASILLO_8_11') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-900 text-[11px] font-bold uppercase tracking-tight">
          Rebalse P8–11
        </span>
      );
    }
    if (cand.reason === 'DEPOSITO_NIVEL') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-orange-100 text-orange-950 text-[11px] font-bold uppercase tracking-tight">
          Depósito · Control
        </span>
      );
    }
    if (cand.reason === 'MISMO_PRODUCTO_ACTIVO') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 text-[11px] font-bold uppercase tracking-tight">
          Misma mercadería (lote nuevo)
        </span>
      );
    }
    if (cand.reason === 'MISMO_PRODUCTO_HISTORICO') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-teal-100 text-teal-900 text-[11px] font-bold uppercase tracking-tight">
          Posición habitual
        </span>
      );
    }
    if (cand.reason === 'POSICION_VACIA') {
      return (
        <span className="inline-block px-1.5 py-0.5 rounded bg-sky-100 text-sky-900 text-[11px] font-bold uppercase tracking-tight">
          Posición vacía
        </span>
      );
    }
    return (
      <span className="inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[11px] font-bold uppercase tracking-tight">
        Baja ocupación
      </span>
    );
  };

  return (
    <div className="max-w-7xl mx-auto w-full space-y-4 pb-6">
      {/* Hidden Excel input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".xlsx,.xls,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv"
        onChange={handleFileChange}
        className="hidden"
      />

      {/* Top Upload + Strategy Card */}
      <section className="bg-white rounded-2xl border border-slate-200 p-4 sm:p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-slate-900 text-orange-400 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-extrabold text-slate-900 leading-tight">
                Ingresar Mercadería
              </h2>
              <p className="text-xs sm:text-sm text-slate-600 mt-0.5">
                <strong>Orden estricto:</strong> lo más nuevo siempre va con el <strong>último ingreso activo</strong> sin saltear zonas hacia atrás (si el último lote está en P8–11 o Depósito, continúa ahí).{' '}
                <strong>Sin posición previa:</strong> crea <strong>PROVISORIA</strong> en su pasillo nicho (P1–7).
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => downloadExampleExcelTemplate(items)}
              className="min-h-[44px] px-3.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs sm:text-sm font-bold flex items-center gap-1.5 transition-colors"
            >
              <Download className="w-4 h-4 text-slate-600" />
              <span>Plantilla .xlsx</span>
            </button>

            <button
              type="button"
              onClick={() => setManualOpen((v) => !v)}
              className="min-h-[44px] px-3.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs sm:text-sm font-bold flex items-center gap-1.5 transition-colors"
            >
              <Plus className="w-4 h-4" />
              <span>Agregar línea</span>
            </button>

            <button
              type="button"
              disabled={isParsing}
              onClick={() => fileInputRef.current?.click()}
              className="min-h-[44px] px-4 rounded-xl bg-orange-600 hover:bg-orange-700 active:scale-[0.98] text-white text-xs sm:text-sm font-extrabold flex items-center gap-2 shadow-xs transition-all disabled:opacity-50"
            >
              <Upload className="w-4 h-4" />
              <span>{isParsing ? 'Leyendo Excel...' : 'Importar Excel (.xlsx / .csv)'}</span>
            </button>
          </div>
        </div>

        {/* Manual Quick-Add Drawer */}
        {manualOpen && (
          <form
            onSubmit={(e) => void handleAddManualLine(e)}
            className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3"
          >
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
              <div className="sm:col-span-3">
                <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                  Código de barras
                </label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    required
                    value={manualCode}
                    onChange={(e) => handleManualCodeChange(e.target.value)}
                    placeholder="779..."
                    className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 bg-white font-mono text-sm"
                  />
                  <button
                    type="button"
                    onClick={() => setScannerOpen(true)}
                    className="min-h-[44px] min-w-[44px] rounded-xl bg-orange-600 text-white flex items-center justify-center shrink-0"
                    title="Escanear código"
                  >
                    <ScanBarcode className="w-4 h-4" />
                  </button>
                </div>
              </div>

              <div className="sm:col-span-3">
                <div className="flex items-center justify-between gap-1 mb-1">
                  <label className="text-[11px] font-bold text-slate-600 uppercase">
                    {manualUnit === 'bultos' ? 'Bultos' : 'Unidades'}
                  </label>
                  <div className="inline-flex rounded-md bg-white p-0.5 border border-slate-200">
                    <button
                      type="button"
                      onClick={() => setManualUnit('unidades')}
                      className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold ${
                        manualUnit === 'unidades' ? 'bg-slate-900 text-white' : 'text-slate-600'
                      }`}
                    >
                      Unid.
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setManualUnit('bultos');
                        const knownUxb = getSkuUnitsPerCase(items, manualCode, articleCatalog);
                        if (knownUxb > 0) {
                          setManualUxbStr(String(knownUxb));
                          setEditingManualUxb(false);
                        }
                        setManualQty('1');
                      }}
                      className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold ${
                        manualUnit === 'bultos' ? 'bg-orange-600 text-white' : 'text-slate-600'
                      }`}
                    >
                      Bultos
                    </button>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    min={1}
                    required
                    value={manualQty}
                    onChange={(e) => setManualQty(e.target.value)}
                    className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 bg-white font-mono text-sm font-bold text-right"
                  />
                  {manualUnit === 'bultos' && (manualParsedUxb <= 0 || editingManualUxb) && (
                    <input
                      type="number"
                      min={1}
                      value={manualUxbStr}
                      onChange={(e) => setManualUxbStr(e.target.value)}
                      placeholder="x bulto"
                      title="Unidades por bulto"
                      className="w-20 min-h-[44px] px-2 rounded-xl border border-orange-300 bg-orange-50/50 font-mono text-sm font-extrabold text-center text-slate-950"
                    />
                  )}
                </div>
              </div>

              <div className="sm:col-span-2">
                <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                  Descripción (opc.)
                </label>
                <input
                  type="text"
                  value={manualDesc}
                  onChange={(e) => setManualDesc(e.target.value)}
                  placeholder="Autocompleta"
                  className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 bg-white text-sm"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                  Vencimiento (opc.)
                </label>
                <input
                  type="date"
                  value={manualExpiry}
                  onChange={(e) => setManualExpiry(e.target.value)}
                  className="w-full min-h-[44px] px-2.5 rounded-xl border border-slate-300 bg-white font-mono text-xs"
                />
              </div>

              <div className="sm:col-span-2">
                <button
                  type="submit"
                  disabled={manualUnit === 'bultos' && manualParsedUxb <= 0}
                  className="w-full min-h-[44px] rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-sm disabled:opacity-40"
                >
                  Sumar al plan
                </button>
              </div>
            </div>

            {manualUnit === 'bultos' && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-orange-900 tabular-nums">
                <span>
                  {manualParsedUxb > 0
                    ? `Cálculo automático (Artículos): ${manualRawQty} ${
                        manualRawQty === 1 ? 'bulto' : 'bultos'
                      } × ${manualParsedUxb} u. = ${manualTotalUnits.toLocaleString(
                        'es-AR'
                      )} unidades a ingresar.`
                    : 'Este código no tiene Unid./bulto en Artículos (Col. G): indicalas una vez en el recuadro naranja.'}
                </span>
                {manualParsedUxb > 0 && (
                  <button
                    type="button"
                    onClick={() => setEditingManualUxb((v) => !v)}
                    className="text-[11px] font-bold text-orange-800 underline"
                  >
                    {editingManualUxb ? 'Listo' : 'Cambiar u./bulto'}
                  </button>
                )}
              </div>
            )}
          </form>
        )}

        {/* Strategy + Preferred Location + Live Empty Slots Info */}
        <div className="pt-3 border-t border-slate-100 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold text-slate-500 uppercase tracking-wide">
              Criterio:
            </span>
            <button
              type="button"
              onClick={() => handleStrategyChange('nicho_cascada')}
              className={`min-h-[38px] px-3 rounded-lg text-xs font-bold transition-colors ${
                strategy === 'nicho_cascada'
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              Orden estricto: 1° Con el último ingreso → 2° Vacía en su zona (sin retroceder)
            </button>
            <button
              type="button"
              onClick={() => handleStrategyChange('solo_vacia')}
              className={`min-h-[38px] px-3 rounded-lg text-xs font-bold transition-colors ${
                strategy === 'solo_vacia'
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              Solo posición vacía (desde la zona del último ingreso)
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <select
              value={preferredUbicacion}
              onChange={(e) => handlePreferredUbicacionChange(e.target.value)}
              aria-label="Priorizar ubicación"
              className="min-h-[38px] px-3 rounded-lg border border-slate-300 bg-slate-50 text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-orange-500"
            >
              <option value="TODAS">Priorizar sector: Regla automática (P1–7 → P8–11 → Depósito)</option>
              {ubicaciones.map((ub) => (
                <option key={ub} value={ub}>
                  Forzar primero: {ub}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => setShowEmptyList((v) => !v)}
              className="min-h-[38px] px-3 rounded-lg bg-sky-50 border border-sky-200 text-sky-900 text-xs font-bold inline-flex items-center gap-1.5 tabular-nums"
            >
              <MapPin className="w-3.5 h-3.5 text-sky-700" />
              <span>{emptySlotsList.length} posiciones vacías</span>
              {showEmptyList ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>

        {/* Expandable list of completely empty slots currently in the warehouse */}
        {showEmptyList && (
          <div className="p-3 rounded-xl bg-sky-50/70 border border-sky-200 space-y-2">
            <p className="text-xs font-bold text-sky-950">
              Posiciones completamente vacías actuales (0 unidades totales en depósito):
            </p>
            {emptySlotsList.length === 0 ? (
              <p className="text-xs text-sky-900">
                No hay posiciones con stock 0 registradas en este momento. Podés crear posiciones nuevas o consolidar en posiciones con misma mercadería / baja ocupación.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {emptySlotsList.map((slot) => (
                  <span
                    key={`${slot.ubicacion}-${slot.posicion}`}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white border border-sky-200 text-xs font-mono font-bold text-slate-800"
                  >
                    <span>
                      {slot.ubicacion} · <span className="text-sky-800">{slot.posicion}</span>
                    </span>
                    <NivelBadge nivel={slot.nivel} posicion={slot.posicion} />
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Alerts */}
      {errorMsg && (
        <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-red-950 text-sm font-semibold flex items-start gap-2.5">
          <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {successMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-950 text-sm font-semibold flex items-start gap-2.5">
          <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Empty State before Excel upload */}
      {planRows.length === 0 ? (
        <section
          onClick={() => fileInputRef.current?.click()}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
          }}
          className="bg-white rounded-2xl border-2 border-dashed border-slate-300 hover:border-orange-500 hover:bg-orange-50/20 transition-colors p-8 sm:p-12 text-center cursor-pointer space-y-3"
        >
          <div className="w-14 h-14 rounded-2xl bg-slate-100 text-orange-600 flex items-center justify-center mx-auto">
            <FileSpreadsheet className="w-7 h-7" />
          </div>
          <div className="space-y-1 max-w-lg mx-auto">
            <h3 className="text-base sm:text-lg font-extrabold text-slate-900">
              Subí tu planilla Excel o CSV de mercadería entrante
            </h3>
            <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
              Detecta automáticamente columnas de <strong>Código</strong> y <strong>Cantidad</strong> (y opcionalmente Descripción y Vencimiento). Cruza cada código contra los{' '}
              <strong className="tabular-nums">{items.length.toLocaleString('es-AR')}</strong> registros del depósito para proponerte dónde ubicar cada producto.
            </p>
          </div>
          <div className="pt-2 flex flex-wrap items-center justify-center gap-x-5 gap-y-1.5 text-xs font-semibold text-slate-500">
            <span>· Consolida códigos repetidos</span>
            <span>· Evita choques en posiciones vacías</span>
            <span>· Permite dar de alta códigos nuevos</span>
          </div>
        </section>
      ) : (
        <>
          {/* File Metadata + Batch Summary + Filter Tabs */}
          <section className="bg-white rounded-2xl border border-slate-200 p-3.5 sm:p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="text-xs sm:text-sm text-slate-700 space-y-0.5">
                {fileSummary ? (
                  <p className="font-bold text-slate-900">
                    Archivo: <span className="font-mono text-orange-700">{fileSummary.fileName}</span>{' '}
                    <span className="text-slate-400 font-normal">
                      (Columnas: {fileSummary.codigoCol} · {fileSummary.cantidadCol}
                      {fileSummary.skippedRows > 0 ? ` · ${fileSummary.skippedRows} omitidas` : ''})
                    </span>
                  </p>
                ) : (
                  <p className="font-bold text-slate-900">Planilla de ubicación manual</p>
                )}
                <p className="text-xs text-slate-600 tabular-nums">
                  <strong className="text-slate-900">{planRows.length}</strong> códigos ·{' '}
                  {planStats.provisionalCount > 0 && (
                    <>
                      <strong className="text-violet-700">{planStats.provisionalCount}</strong> provisorias ·{' '}
                    </>
                  )}
                  <strong className="text-emerald-700">{planStats.sameCount}</strong> en misma mercadería ·{' '}
                  <strong className="text-sky-700">{planStats.emptyCount}</strong> en posición vacía ·{' '}
                  <strong className="text-amber-700">{planStats.newCount}</strong> códigos nuevos
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-2.5 min-h-[42px]">
                  <span className="text-[11px] font-bold text-slate-500 uppercase whitespace-nowrap">
                    Fecha ing.:
                  </span>
                  <input
                    type="date"
                    value={labelFechaIngreso}
                    onChange={(e) => setLabelFechaIngreso(e.target.value)}
                    aria-label="Fecha de ingreso para etiquetas y carga"
                    className="bg-transparent font-mono text-xs font-bold text-slate-900 focus:outline-none"
                  />
                </div>

                <button
                  type="button"
                  onClick={() => exportPutawayLabelsExcel(planRows, labelFechaIngreso || formatDateISO())}
                  className="min-h-[42px] px-3.5 rounded-xl bg-orange-50 hover:bg-orange-100 border border-orange-200 text-orange-900 text-xs font-extrabold inline-flex items-center gap-1.5"
                  title="Generar Excel con etiquetas de Fecha de Ingreso y Cantidades"
                >
                  <Tag className="w-4 h-4 text-orange-600" />
                  <span>Etiquetas .xlsx</span>
                </button>

                <button
                  type="button"
                  onClick={() => exportPutawayPlanExcel(planRows)}
                  className="min-h-[42px] px-3.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5"
                >
                  <Download className="w-4 h-4 text-slate-600" />
                  <span>Plan .xlsx</span>
                </button>

                <button
                  type="button"
                  disabled={isApplyingAll || planStats.pendingCount === 0}
                  onClick={handleApplyAllPending}
                  className="min-h-[42px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 active:scale-[0.98] text-white text-xs sm:text-sm font-extrabold inline-flex items-center gap-1.5 disabled:opacity-40"
                >
                  <Sparkles className="w-4 h-4 text-orange-400" />
                  <span>
                    {isApplyingAll
                      ? 'Cargando lote...'
                      : `Confirmar Todo (${planStats.pendingCount})`}
                  </span>
                </button>
              </div>
            </div>

            {/* Filter buttons */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { id: 'todos', label: `Todos (${planRows.length})` },
                    { id: 'pendientes', label: `Pendientes (${planStats.pendingCount})` },
                    { id: 'provisorias', label: `Provisorias (${planStats.provisionalCount})` },
                    { id: 'misma', label: `Misma mercadería (${planStats.sameCount})` },
                    { id: 'vacia', label: `Posición vacía (${planStats.emptyCount})` },
                    { id: 'nuevos', label: `Códigos nuevos (${planStats.newCount})` },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setPlanFilter(tab.id)}
                    className={`min-h-[36px] px-3 rounded-lg text-xs font-bold transition-colors tabular-nums ${
                      planFilter === tab.id
                        ? tab.id === 'provisorias'
                          ? 'bg-violet-700 text-white'
                          : 'bg-slate-900 text-white'
                        : tab.id === 'provisorias' && planStats.provisionalCount > 0
                        ? 'bg-violet-50 text-violet-900 hover:bg-violet-100 border border-violet-200'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => {
                  setIncomingRows([]);
                  setPlanRows([]);
                  setFileSummary(null);
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
                className="text-xs font-bold text-slate-500 hover:text-red-700"
              >
                Limpiar planilla
              </button>
            </div>
          </section>

          {/* Plan Rows List */}
          <section className="space-y-3">
            {filteredPlanRows.length === 0 ? (
              <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-sm text-slate-500">
                No hay ítems en este filtro.
              </div>
            ) : (
              filteredPlanRows.map((row) => {
                const selectedCand = row.candidates.find((c) => c.key === row.selectedCandidateKey);
                const isCustom = row.selectedCandidateKey === 'CUSTOM' || !selectedCand;
                const expiryMismatch =
                  Boolean(selectedCand?.existingExpiry) &&
                  Boolean(row.fechaVencimiento) &&
                  selectedCand?.existingExpiry !== row.fechaVencimiento;

                return (
                  <div
                    key={row.rowId}
                    className={`bg-white rounded-2xl border p-4 transition-colors ${
                      row.applied
                        ? 'border-emerald-200 bg-emerald-50/20'
                        : selectedCand?.isProvisional
                        ? 'border-violet-300 bg-violet-50/15'
                        : !row.isKnownInDb
                        ? 'border-amber-300'
                        : 'border-slate-200'
                    }`}
                  >
                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
                      {/* Column 1: Product Identity & Status */}
                      <div className="lg:col-span-5 space-y-2 min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-sm font-extrabold text-slate-950 tabular-nums">
                            {row.codigo}
                          </span>
                          {renderBadge(row)}
                          {!row.isKnownInDb && !row.applied && (
                            <span className="inline-block px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[11px] font-bold uppercase tracking-tight">
                              Código nuevo
                            </span>
                          )}
                          {row.mergedCount > 1 && (
                            <span className="text-[11px] font-semibold text-slate-500">
                              · Sumó {row.mergedCount} filas del Excel
                            </span>
                          )}
                        </div>

                        {row.isKnownInDb ? (
                          <div>
                            <p className="text-sm font-bold text-slate-900 leading-snug">
                              {row.descripcion}
                            </p>
                            <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                              Stock actual en todo el depósito:{' '}
                              <strong className="font-mono text-slate-800">
                                {row.totalWarehouseStock.toLocaleString('es-AR')} u.
                              </strong>
                            </p>
                          </div>
                        ) : (
                          <div>
                            <label className="block text-[11px] font-bold text-amber-800 uppercase mb-1">
                              Descripción (código no registrado en base)
                            </label>
                            <input
                              type="text"
                              disabled={row.applied}
                              value={row.descripcion}
                              onChange={(e) => updatePlanRow(row.rowId, { descripcion: e.target.value })}
                              placeholder="Escribí el nombre del producto nuevo..."
                              className="w-full min-h-[40px] px-3 rounded-lg border border-amber-300 bg-amber-50/40 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-60"
                            />
                          </div>
                        )}

                        {(() => {
                          const rowDraft = rowBultoMode[row.rowId];
                          const isRowBultos = rowDraft?.unit === 'bultos';
                          const rowUxb = rowDraft
                            ? Math.max(0, Number.parseInt(rowDraft.uxbStr || '0', 10) || 0)
                            : getSkuUnitsPerCase(items, row.codigo, articleCatalog);
                          const rowBultosNum = rowDraft
                            ? Math.max(1, Number.parseInt(rowDraft.bultosStr || '1', 10) || 1)
                            : 1;
                          const isEditingRowUxb = Boolean(rowDraft?.editingUxb);

                          return (
                            <div className="space-y-1.5 pt-1">
                              <div className="flex flex-wrap items-center gap-2">
                                {!row.applied && (
                                  <div className="inline-flex rounded-lg bg-slate-100 p-0.5 border border-slate-200">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setRowBultoMode((prev) => ({
                                          ...prev,
                                          [row.rowId]: {
                                            unit: 'unidades',
                                            bultosStr: prev[row.rowId]?.bultosStr ?? '1',
                                            uxbStr:
                                              prev[row.rowId]?.uxbStr ??
                                              (rowUxb > 0 ? String(rowUxb) : ''),
                                            editingUxb: false,
                                          },
                                        }))
                                      }
                                      className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold ${
                                        !isRowBultos
                                          ? 'bg-slate-900 text-white'
                                          : 'text-slate-600 hover:text-slate-900'
                                      }`}
                                    >
                                      Unid.
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const knownUxb = getSkuUnitsPerCase(
                                          items,
                                          row.codigo,
                                          articleCatalog
                                        );
                                        const initUxb =
                                          rowDraft?.uxbStr && Number(rowDraft.uxbStr) > 0
                                            ? Number(rowDraft.uxbStr)
                                            : knownUxb;
                                        const initBultos =
                                          initUxb > 0 && row.cantidad >= initUxb
                                            ? Math.max(1, Math.round(row.cantidad / initUxb))
                                            : 1;
                                        setRowBultoMode((prev) => ({
                                          ...prev,
                                          [row.rowId]: {
                                            unit: 'bultos',
                                            bultosStr: String(initBultos),
                                            uxbStr: initUxb > 0 ? String(initUxb) : '',
                                            editingUxb: false,
                                          },
                                        }));
                                        if (initUxb > 0) {
                                          updatePlanRow(row.rowId, {
                                            cantidad: initBultos * initUxb,
                                          });
                                        }
                                      }}
                                      className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold ${
                                        isRowBultos
                                          ? 'bg-orange-600 text-white'
                                          : 'text-slate-600 hover:text-slate-900'
                                      }`}
                                    >
                                      Bultos
                                    </button>
                                  </div>
                                )}

                                {isRowBultos && !row.applied ? (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <input
                                      type="number"
                                      min={1}
                                      value={rowDraft?.bultosStr ?? '1'}
                                      onChange={(e) => {
                                        const bVal = e.target.value;
                                        const bNum = Math.max(
                                          1,
                                          Number.parseInt(bVal || '1', 10) || 1
                                        );
                                        setRowBultoMode((prev) => ({
                                          ...prev,
                                          [row.rowId]: {
                                            unit: 'bultos',
                                            bultosStr: bVal,
                                            uxbStr: prev[row.rowId]?.uxbStr ?? '',
                                            editingUxb: prev[row.rowId]?.editingUxb,
                                          },
                                        }));
                                        if (rowUxb > 0) {
                                          updatePlanRow(row.rowId, { cantidad: bNum * rowUxb });
                                        }
                                      }}
                                      aria-label="Cantidad de bultos"
                                      className="w-16 min-h-[36px] px-2 rounded-lg border border-orange-300 bg-orange-50/40 font-mono text-sm font-extrabold text-center tabular-nums"
                                    />
                                    {rowUxb > 0 && !isEditingRowUxb ? (
                                      <>
                                        <span className="text-xs font-extrabold text-orange-950 font-mono tabular-nums">
                                          × {rowUxb} u. = {row.cantidad.toLocaleString('es-AR')} u.
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setRowBultoMode((prev) => ({
                                              ...prev,
                                              [row.rowId]: {
                                                unit: 'bultos',
                                                bultosStr: prev[row.rowId]?.bultosStr ?? '1',
                                                uxbStr: prev[row.rowId]?.uxbStr ?? String(rowUxb),
                                                editingUxb: true,
                                              },
                                            }))
                                          }
                                          className="text-[11px] font-bold text-orange-800 underline"
                                        >
                                          Cambiar
                                        </button>
                                      </>
                                    ) : (
                                      <>
                                        <span className="text-xs font-bold text-slate-500">×</span>
                                        <input
                                          type="number"
                                          min={1}
                                          value={rowDraft?.uxbStr ?? ''}
                                          placeholder="u/b"
                                          onChange={(e) => {
                                            const uVal = e.target.value;
                                            const uNum = Math.max(
                                              0,
                                              Number.parseInt(uVal || '0', 10) || 0
                                            );
                                            setRowBultoMode((prev) => ({
                                              ...prev,
                                              [row.rowId]: {
                                                unit: 'bultos',
                                                bultosStr: prev[row.rowId]?.bultosStr ?? '1',
                                                uxbStr: uVal,
                                                editingUxb: true,
                                              },
                                            }));
                                            if (uNum > 0) {
                                              updatePlanRow(row.rowId, {
                                                cantidad: rowBultosNum * uNum,
                                              });
                                            }
                                          }}
                                          aria-label="Unidades por bulto"
                                          className="w-16 min-h-[36px] px-2 rounded-lg border border-orange-300 bg-white font-mono text-sm font-extrabold text-center tabular-nums"
                                        />
                                        <span className="text-xs font-extrabold text-orange-900 font-mono tabular-nums">
                                          = {row.cantidad.toLocaleString('es-AR')} u.
                                        </span>
                                        {rowUxb > 0 && (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setRowBultoMode((prev) => ({
                                                ...prev,
                                                [row.rowId]: {
                                                  ...prev[row.rowId],
                                                  editingUxb: false,
                                                },
                                              }))
                                            }
                                            className="text-[11px] font-bold text-slate-600"
                                          >
                                            OK
                                          </button>
                                        )}
                                      </>
                                    )}
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-1.5">
                                    <span className="text-xs font-semibold text-slate-500">
                                      Cant (u.):
                                    </span>
                                    <input
                                      type="number"
                                      min={1}
                                      disabled={row.applied}
                                      value={row.cantidad}
                                      onChange={(e) =>
                                        updatePlanRow(row.rowId, {
                                          cantidad: Math.max(
                                            1,
                                            Number.parseInt(e.target.value || '1', 10) || 1
                                          ),
                                        })
                                      }
                                      className="w-20 min-h-[36px] px-2 rounded-lg border border-slate-300 bg-slate-50 font-mono text-sm font-extrabold text-right tabular-nums disabled:opacity-60"
                                    />
                                  </div>
                                )}

                                <div className="flex items-center gap-1.5">
                                  <span className="text-xs font-semibold text-slate-500">Vto:</span>
                                  <input
                                    type="date"
                                    disabled={row.applied}
                                    value={row.fechaVencimiento}
                                    onChange={(e) =>
                                      updatePlanRow(row.rowId, { fechaVencimiento: e.target.value })
                                    }
                                    className="min-h-[36px] px-2 rounded-lg border border-slate-300 bg-white font-mono text-xs disabled:opacity-60"
                                  />
                                </div>
                              </div>
                            </div>
                          );
                        })()}
                      </div>

                      {/* Column 2: Suggested Position Selector */}
                      <div className="lg:col-span-5 space-y-2">
                        <label className="flex items-center gap-1.5 text-[11px] font-bold text-slate-600 uppercase tracking-wide">
                          <Layers className="w-3.5 h-3.5 text-orange-600" />
                          Posición sugerida para ubicar
                        </label>

                        <select
                          disabled={row.applied}
                          value={isCustom ? 'CUSTOM' : row.selectedCandidateKey}
                          onChange={(e) =>
                            updatePlanRow(row.rowId, { selectedCandidateKey: e.target.value })
                          }
                          className="w-full min-h-[44px] px-3 rounded-xl border border-slate-300 bg-slate-50 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:opacity-60"
                        >
                          {row.candidates.map((cand, idx) => {
                            const nivInfo = getNivelDisplayInfo(cand.nivel, cand.posicion);
                            const nivTxt = cand.isProvisional
                              ? ' [PROVISORIA · Pendiente subir]'
                              : nivInfo.nivel !== null
                              ? ` [${nivInfo.shortLabel}]`
                              : '';
                            return (
                              <option key={cand.key} value={cand.key}>
                                {idx === 0 ? '★ ' : ''}
                                {cand.ubicacion} · {cand.posicion}
                                {nivTxt} — {cand.reasonLabel}
                                {cand.currentStockInSlot > 0 ? ` (${cand.currentStockInSlot} u.)` : ''}
                              </option>
                            );
                          })}
                          <option value="CUSTOM">+ Definir nueva posición manual...</option>
                        </select>

                        {row.newestActiveSummary && !row.applied && (
                          <p className="text-[11px] font-bold text-slate-700 font-mono tabular-nums bg-slate-100 rounded-lg px-2.5 py-1">
                            {row.newestActiveSummary}
                          </p>
                        )}

                        {!isCustom && selectedCand && (
                          <p className="text-xs text-slate-600 flex items-start gap-1.5 leading-snug">
                            <Info className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                            <span>{selectedCand.detailText}</span>
                          </p>
                        )}

                        {!isCustom && selectedCand?.isProvisional && !row.applied && (
                          <p className="text-xs font-semibold text-violet-950 bg-violet-50 border border-violet-200 rounded-lg px-2.5 py-1.5">
                            Se creará una posición <strong>PROVISORIA</strong> en{' '}
                            <strong>{selectedCand.ubicacion}</strong> sin ocupar racks vacíos: figurará en{' '}
                            <strong>Reposición</strong> y en <strong>Control → Provisorias</strong> para subirla y asignarle ubicación definitiva luego.
                          </p>
                        )}

                        {!isCustom &&
                          selectedCand &&
                          selectedCand.reason === 'MISMO_PRODUCTO_ACTIVO' &&
                          !row.applied && (
                            <p className="text-xs font-semibold text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                              Se cargará como lote separado con Fecha de Ingreso{' '}
                              <span className="font-mono">{labelFechaIngreso || formatDateISO()}</span>{' '}
                              (sin consolidar con las {selectedCand.currentStockInSlot.toLocaleString('es-AR')} u. actuales).
                            </p>
                          )}

                        {expiryMismatch && !row.applied && (
                          <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                            Vencimiento distinto al lote actual ({selectedCand?.existingExpiry}): quedará diferenciado para respetar FEFO.
                          </p>
                        )}

                        {isCustom && !row.applied && (
                          <div className="grid grid-cols-2 gap-2 pt-1">
                            <input
                              type="text"
                              list="putaway-ubicaciones-list"
                              value={row.customUbicacion}
                              onChange={(e) =>
                                updatePlanRow(row.rowId, { customUbicacion: e.target.value })
                              }
                              placeholder="Ubicación (ej: PASILLO 1)"
                              className="min-h-[40px] px-2.5 rounded-lg border border-slate-300 text-xs font-bold uppercase"
                            />
                            <input
                              type="text"
                              value={row.customPosicion}
                              onChange={(e) =>
                                updatePlanRow(row.rowId, { customPosicion: e.target.value })
                              }
                              placeholder="Posición (ej: A99)"
                              className="min-h-[40px] px-2.5 rounded-lg border border-slate-300 font-mono text-xs font-bold uppercase"
                            />
                          </div>
                        )}

                        {row.applied && row.appliedSummary && (
                          <p className="text-xs font-bold text-emerald-800 font-mono tabular-nums">
                            {row.appliedSummary} · {row.appliedTimestamp}
                          </p>
                        )}
                      </div>

                      {/* Column 3: Row Action */}
                      <div className="lg:col-span-2 flex flex-wrap lg:flex-col items-center lg:items-stretch justify-end gap-2">
                        {!row.applied ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void applySingleRow(row)}
                              className="flex-1 lg:flex-none min-h-[44px] px-4 rounded-xl bg-slate-900 hover:bg-slate-800 active:scale-[0.98] text-white text-xs font-extrabold inline-flex items-center justify-center gap-1.5"
                            >
                              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                              <span>Confirmar</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                exportPutawayLabelsExcel([row], labelFechaIngreso || formatDateISO())
                              }
                              className="min-h-[44px] lg:min-h-[36px] px-3 rounded-xl bg-orange-50 hover:bg-orange-100 border border-orange-200 text-orange-900 text-xs font-bold inline-flex items-center justify-center gap-1"
                              title="Descargar etiqueta en Excel con fecha de ingreso y cantidad"
                            >
                              <Tag className="w-3.5 h-3.5 text-orange-600" />
                              <span>Etiqueta</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveRow(row.rowId)}
                              className="min-h-[44px] min-w-[44px] lg:min-h-[34px] px-2.5 rounded-xl bg-slate-100 hover:bg-red-50 hover:text-red-700 text-slate-500 text-xs font-semibold inline-flex items-center justify-center gap-1"
                              title="Quitar línea"
                            >
                              <Trash2 className="w-4 h-4" />
                              <span className="hidden lg:inline">Quitar</span>
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                exportPutawayLabelsExcel([row], labelFechaIngreso || formatDateISO())
                              }
                              className="flex-1 lg:flex-none min-h-[40px] px-3 rounded-xl bg-orange-50 hover:bg-orange-100 border border-orange-200 text-orange-900 text-xs font-bold inline-flex items-center justify-center gap-1"
                              title="Descargar etiqueta en Excel"
                            >
                              <Tag className="w-3.5 h-3.5 text-orange-600" />
                              <span>Etiqueta .xlsx</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const ub = selectedCand
                                  ? selectedCand.ubicacion
                                  : row.customUbicacion.trim().toUpperCase();
                                const pos = selectedCand
                                  ? selectedCand.posicion
                                  : row.customPosicion.trim().toUpperCase();
                                const rec = items.find(
                                  (i) =>
                                    i.Ubicación.toUpperCase() === ub &&
                                    i.Posicion.toUpperCase() === pos &&
                                    i.Código.trim() === row.codigo
                                );
                                onJumpToPosition({
                                  ubicacion: ub,
                                  posicion: pos,
                                  codigo: row.codigo,
                                  recordId: rec?.id ?? '',
                                });
                              }}
                              className="flex-1 lg:flex-none min-h-[40px] px-3 rounded-xl bg-emerald-100 hover:bg-emerald-200 text-emerald-950 text-xs font-extrabold"
                            >
                              Ver posición
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </section>
        </>
      )}

      <datalist id="putaway-ubicaciones-list">
        {ubicaciones.map((ub) => (
          <option key={ub} value={ub} />
        ))}
      </datalist>

      <BarcodeScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onDetected={(code) => {
          handleManualCodeChange(code);
        }}
        title="Escanear código para agregar al plan"
      />
    </div>
  );
};
