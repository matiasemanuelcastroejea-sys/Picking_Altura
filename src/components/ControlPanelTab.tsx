import React, { useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import {
  Activity,
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpRight,
  Calendar,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Columns3,
  FileSpreadsheet,
  LayoutDashboard,
  MapPin,
  Search,
  X,
} from 'lucide-react';
import type {
  ExternalReplenisherRule,
  InventoryItem,
  LoweringLogEntry,
  PositionCatalogSlot,
  ScheduledReplenishment,
} from '../types';
import {
  compareFefoFifo,
  formatDateISO,
  getDaysUntilExpiry,
  parseISODateToEpoch,
} from '../lib/fifo';
import { isSheetWriteCancelled, putInventoryItem } from '../lib/db';
import { logUserActivity } from '../lib/activityLog';
import {
  getEffectiveNivel,
  isDepositoWithdrawalAlert,
  isProvisionalPosition,
} from '../lib/warehouseRules';
import { buildAisleAuditReport, exportAisleAuditExcel } from '../lib/aisleAudit';
import {
  buildLevel2MuleroAlerts,
  exportMuleroLevel2Excel,
  groupLevel2AlertsByPosition,
} from '../lib/replenishmentSchedule';
import { AlertFlagModal } from './AlertFlagModal';
import { AisleAuditTab } from './AisleAuditTab';
import { MuleroLevel2Panel } from './MuleroLevel2Panel';
import { NivelBadge } from './NivelBadge';

interface ControlPanelTabProps {
  items: InventoryItem[];
  positionCatalog: PositionCatalogSlot[];
  scheduledReplenishments: ScheduledReplenishment[];
  externalReplenisherRules: ExternalReplenisherRule[];
  onSaveSchedule: (
    nextPlans: ScheduledReplenishment[],
    nextExternalRules: ExternalReplenisherRule[]
  ) => Promise<void>;
  onLogLoweringAction?: (
    entry: Omit<LoweringLogEntry, 'fecha' | 'hora' | 'usuario' | 'cuentaGoogle'>
  ) => Promise<void>;
  currentUser?: { name: string; email: string } | null;
  onUpsertItem: (item: InventoryItem) => void;
  onJumpToPosition: (target: { ubicacion: string; posicion: string; codigo: string; recordId: string }) => void;
}

const SHOW_CONTROL_KPIS = false;

type PanelSection =
  | 'alertas'
  | 'nivel2'
  | 'provisorias'
  | 'rotacion'
  | 'vencimientos'
  | 'pasillos';
type AlertFilter = 'todas' | 'deposito' | 'inconsistencias';
type RotationStatus = 'rotando' | 'sin_rotacion' | 'reciente';
type RotationFilter = 'todos' | RotationStatus;
type ExpiryFilter = 'todos' | 'vencidos' | '30d' | '60d' | '90d';

interface RotationRecord {
  item: InventoryItem;
  status: RotationStatus;
  ingDate: string;
  actDate: string;
  daysSinceLastActivity: number | null;
  daysInWarehouse: number | null;
  diagnosis: string;
}

const PAGE_SIZE = 40;

function extractDateOnly(ts: string): string {
  const m = String(ts ?? '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

function epochToISODate(epoch: number): string {
  const d = new Date(epoch);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export const ControlPanelTab: React.FC<ControlPanelTabProps> = ({
  items,
  positionCatalog,
  scheduledReplenishments,
  externalReplenisherRules,
  onSaveSchedule,
  onLogLoweringAction,
  currentUser,
  onUpsertItem,
  onJumpToPosition,
}) => {
  // Determine latest operational reference date present in the warehouse DB
  const referenceEpoch = useMemo(() => {
    const now = new Date();
    const todayEpoch = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    let maxEpoch = 0;
    for (const item of items) {
      const eIng = parseISODateToEpoch(item['Fecha de Ingreso']);
      const eAct = parseISODateToEpoch(extractDateOnly(item['Última Actualizacion']));
      if (eIng !== null && eIng > maxEpoch) maxEpoch = eIng;
      if (eAct !== null && eAct > maxEpoch) maxEpoch = eAct;
    }
    return maxEpoch > 0 ? maxEpoch : todayEpoch;
  }, [items]);

  const referenceDateISO = useMemo(() => epochToISODate(referenceEpoch), [referenceEpoch]);

  // Default cutoff date: 15 days prior to the latest operational date in the DB
  const [cutoffDate, setCutoffDate] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() - 15);
    return formatDateISO(d);
  });
  const [cutoffInitialized, setCutoffInitialized] = useState(false);

  // Sync initial cutoffDate once real DB referenceEpoch loads
  React.useEffect(() => {
    if (!cutoffInitialized && items.length > 0) {
      setCutoffDate(epochToISODate(referenceEpoch - 15 * 86_400_000));
      setCutoffInitialized(true);
    }
  }, [cutoffInitialized, items.length, referenceEpoch]);

  const [section, setSection] = useState<PanelSection>('alertas');
  const [alertFilter, setAlertFilter] = useState<AlertFilter>('todas');
  const [ubicacionFilter, setUbicacionFilter] = useState<string>('TODAS');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [rotationFilter, setRotationFilter] = useState<RotationFilter>('sin_rotacion');
  const [expiryFilter, setExpiryFilter] = useState<ExpiryFilter>('todos');
  const [page, setPage] = useState<number>(1);
  const [alertModalItem, setAlertModalItem] = useState<InventoryItem | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 4000);
  };

  const ubicaciones = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.Ubicación) set.add(item.Ubicación);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [items]);

  // 1. Active inconsistency & Depósito withdrawal alerts
  const activeAlerts = useMemo(() => {
    return items
      .filter((i) => i.alertaActiva)
      .sort((a, b) => (b.alertaFecha || '').localeCompare(a.alertaFecha || ''));
  }, [items]);

  const depositoAlertsCount = useMemo(
    () => activeAlerts.filter((i) => isDepositoWithdrawalAlert(i)).length,
    [activeAlerts]
  );

  const inconsistencyAlertsCount = activeAlerts.length - depositoAlertsCount;

  const totalAlertUnits = useMemo(
    () => activeAlerts.reduce((sum, i) => sum + i['Stock Actual'], 0),
    [activeAlerts]
  );

  // 1b. Active PROVISORIA positions (new products pending lift to definitive height position)
  const provisionalItems = useMemo(() => {
    return items
      .filter((i) => i['Stock Actual'] > 0 && isProvisionalPosition(i.Posicion))
      .sort((a, b) => {
        const ingCmp = (b['Fecha de Ingreso'] || '').localeCompare(a['Fecha de Ingreso'] || '');
        if (ingCmp !== 0) return ingCmp;
        return (b['Última Actualizacion'] || '').localeCompare(a['Última Actualizacion'] || '');
      });
  }, [items]);

  const totalProvisionalUnits = useMemo(
    () => provisionalItems.reduce((sum, i) => sum + i['Stock Actual'], 0),
    [provisionalItems]
  );

  // 2. Rotation analysis based on selected cutoffDate, comparing Fecha de Ingreso & Última Actualizacion
  const rotationAnalysis = useMemo(() => {
    const cutoffEpoch = parseISODateToEpoch(cutoffDate) ?? referenceEpoch - 15 * 86_400_000;
    const records: RotationRecord[] = [];
    let rotatingCount = 0;
    let rotatingUnits = 0;
    let stagnantCount = 0;
    let stagnantUnits = 0;
    let recentCount = 0;
    let recentUnits = 0;

    for (const item of items) {
      if (item['Stock Actual'] <= 0) continue;

      const ingDate = item['Fecha de Ingreso'] || '';
      const actDate = extractDateOnly(item['Última Actualizacion']);
      const ingEpoch = parseISODateToEpoch(ingDate);
      const actEpoch = parseISODateToEpoch(actDate);

      const daysInWarehouse =
        ingEpoch !== null ? Math.max(0, Math.round((referenceEpoch - ingEpoch) / 86_400_000)) : null;

      // Effective last activity epoch (if actDate exists, use it; otherwise fall back to ingDate)
      const effectiveActEpoch = actEpoch ?? ingEpoch;
      const daysSinceLastActivity =
        effectiveActEpoch !== null
          ? Math.max(0, Math.round((referenceEpoch - effectiveActEpoch) / 86_400_000))
          : null;

      // Did the item actually move AFTER its entry date?
      const movedAfterEntry =
        ingEpoch !== null && actEpoch !== null ? actEpoch > ingEpoch : false;

      let status: RotationStatus;
      let diagnosis: string;

      if (movedAfterEntry && actEpoch !== null && actEpoch >= cutoffEpoch) {
        status = 'rotando';
        diagnosis = `Movimiento registrado el ${actDate} (ingresó ${ingDate})`;
        rotatingCount++;
        rotatingUnits += item['Stock Actual'];
      } else if (ingEpoch !== null && ingEpoch > cutoffEpoch) {
        status = 'reciente';
        diagnosis = `Ingresó el ${ingDate} (posterior a la fecha seleccionada)`;
        recentCount++;
        recentUnits += item['Stock Actual'];
      } else {
        status = 'sin_rotacion';
        if (!movedAfterEntry) {
          diagnosis =
            daysInWarehouse !== null
              ? `Sin movimientos desde su ingreso (${daysInWarehouse}d en posición)`
              : 'Sin movimientos desde su ingreso';
        } else {
          diagnosis =
            daysSinceLastActivity !== null
              ? `Último movimiento el ${actDate} (hace ${daysSinceLastActivity}d)`
              : `Último movimiento el ${actDate}`;
        }
        stagnantCount++;
        stagnantUnits += item['Stock Actual'];
      }

      records.push({
        item,
        status,
        ingDate,
        actDate,
        daysSinceLastActivity,
        daysInWarehouse,
        diagnosis,
      });
    }

    // Sort: stagnant oldest first, rotating most recent first, recent newest first
    records.sort((a, b) => {
      if (a.status === 'sin_rotacion' && b.status === 'sin_rotacion') {
        const da = a.daysSinceLastActivity ?? 0;
        const db = b.daysSinceLastActivity ?? 0;
        if (da !== db) return db - da;
      }
      if (a.status === 'rotando' && b.status === 'rotando') {
        return (b.item['Última Actualizacion'] || '').localeCompare(
          a.item['Última Actualizacion'] || ''
        );
      }
      return compareFefoFifo(a.item, b.item);
    });

    const evaluableCount = rotatingCount + stagnantCount;
    const rotationPct =
      evaluableCount > 0 ? Math.round((rotatingCount / evaluableCount) * 100) : 0;

    return {
      records,
      totalActive: records.length,
      rotatingCount,
      rotatingUnits,
      stagnantCount,
      stagnantUnits,
      recentCount,
      recentUnits,
      rotationPct,
    };
  }, [items, cutoffDate, referenceEpoch]);

  // 3. Expiration tracking (FEFO)
  const expiryAnalysis = useMemo(() => {
    const refDate = new Date(referenceEpoch);
    const withExpiry: Array<{ item: InventoryItem; days: number }> = [];
    let expiredCount = 0;
    let within30Count = 0;
    let within60Count = 0;
    let within90Count = 0;
    let safeCount = 0;
    let withoutExpiryCount = 0;

    for (const item of items) {
      if (item['Stock Actual'] <= 0) continue;
      const days = getDaysUntilExpiry(item['Fecha de Vencimiento'], refDate);
      if (days === null) {
        withoutExpiryCount++;
        continue;
      }
      withExpiry.push({ item, days });
      if (days < 0) expiredCount++;
      else if (days <= 30) within30Count++;
      else if (days <= 60) within60Count++;
      else if (days <= 90) within90Count++;
      else safeCount++;
    }

    withExpiry.sort((a, b) => a.days - b.days || compareFefoFifo(a.item, b.item));

    return {
      withExpiry,
      expiredCount,
      within30Count,
      within60Count,
      within90Count,
      safeCount,
      withoutExpiryCount,
      urgentCount: expiredCount + within30Count,
    };
  }, [items, referenceEpoch]);

  // Shared filter helper (search + ubicacion)
  const matchesSharedFilters = (item: InventoryItem, extraText = ''): boolean => {
    if (ubicacionFilter !== 'TODAS' && item.Ubicación !== ubicacionFilter) return false;
    const tokens = normalizeText(searchQuery).trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    const hay = normalizeText(
      `${item.Código} ${item.Descripción} ${item.Ubicación} ${item.Posicion} ${item.MARCA} ${item.RUBRO} ${extraText}`
    );
    return tokens.every((t) => hay.includes(t));
  };

  const filteredAlerts = useMemo(
    () =>
      activeAlerts.filter((item) => {
        if (alertFilter === 'deposito' && !isDepositoWithdrawalAlert(item)) return false;
        if (alertFilter === 'inconsistencias' && isDepositoWithdrawalAlert(item)) return false;
        return matchesSharedFilters(item, item.alertaMotivo || '');
      }),
    [activeAlerts, alertFilter, ubicacionFilter, searchQuery]
  );

  const filteredRotation = useMemo(
    () =>
      rotationAnalysis.records.filter((r) => {
        if (rotationFilter !== 'todos' && r.status !== rotationFilter) return false;
        return matchesSharedFilters(r.item, r.diagnosis);
      }),
    [rotationAnalysis.records, rotationFilter, ubicacionFilter, searchQuery]
  );

  const filteredExpiry = useMemo(
    () =>
      expiryAnalysis.withExpiry.filter(({ item, days }) => {
        if (expiryFilter === 'vencidos' && days >= 0) return false;
        if (expiryFilter === '30d' && (days < 0 || days > 30)) return false;
        if (expiryFilter === '60d' && (days < 0 || days > 60)) return false;
        if (expiryFilter === '90d' && (days < 0 || days > 90)) return false;
        return matchesSharedFilters(item);
      }),
    [expiryAnalysis.withExpiry, expiryFilter, ubicacionFilter, searchQuery]
  );

  const filteredProvisional = useMemo(
    () => provisionalItems.filter((item) => matchesSharedFilters(item)),
    [provisionalItems, ubicacionFilter, searchQuery]
  );

  // 4. Control por pasillos (Nichos + Orden FIFO por zona y nivel)
  const aisleAuditReport = useMemo(
    () => buildAisleAuditReport(items, positionCatalog),
    [items, positionCatalog]
  );

  // 5. Alertas de bajada Nivel 2 (Reposiciones programadas + externos previstos)
  const level2MuleroAlerts = useMemo(
    () =>
      buildLevel2MuleroAlerts(
        items,
        scheduledReplenishments,
        externalReplenisherRules
      ),
    [items, scheduledReplenishments, externalReplenisherRules]
  );

  const pendingLevel2Count = useMemo(
    () =>
      groupLevel2AlertsByPosition(level2MuleroAlerts).filter(
        (g) => !g.confirmada && !g.cancelada
      ).length,
    [level2MuleroAlerts]
  );

  const currentListLength =
    section === 'alertas'
      ? filteredAlerts.length
      : section === 'nivel2'
      ? pendingLevel2Count
      : section === 'provisorias'
      ? filteredProvisional.length
      : section === 'rotacion'
      ? filteredRotation.length
      : section === 'vencimientos'
      ? filteredExpiry.length
      : aisleAuditReport.stats.totalActionableIssues;

  const totalPages =
    section === 'pasillos' || section === 'nivel2'
      ? 1
      : Math.max(1, Math.ceil(currentListLength / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * PAGE_SIZE;

  const pageAlerts = filteredAlerts.slice(startIdx, startIdx + PAGE_SIZE);
  const pageProvisional = filteredProvisional.slice(startIdx, startIdx + PAGE_SIZE);
  const pageRotation = filteredRotation.slice(startIdx, startIdx + PAGE_SIZE);
  const pageExpiry = filteredExpiry.slice(startIdx, startIdx + PAGE_SIZE);

  const handleQuickResolveAlert = async (item: InventoryItem) => {
    setResolvingId(item.id);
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
        detalle: item.alertaMotivo || 'Resuelta desde panel Control',
      });
      onUpsertItem(saved);
      showToast(`Alerta resuelta en ${item.Ubicación} · ${item.Posicion}.`);
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      showToast(err instanceof Error ? err.message : 'No se pudo resolver la alerta.');
    } finally {
      setResolvingId(null);
    }
  };

  const applyPresetDays = (daysAgo: number) => {
    setCutoffDate(epochToISODate(referenceEpoch - daysAgo * 86_400_000));
    setPage(1);
  };

  const handleExportExcel = () => {
    if (section === 'pasillos') {
      exportAisleAuditExcel(aisleAuditReport);
      showToast(
        `Auditoría de pasillos exportada (${aisleAuditReport.aisleSummaries.length} ubicaciones, ${aisleAuditReport.fifoViolations.length} desvíos FIFO).`
      );
      return;
    }
    if (section === 'nivel2') {
      if (level2MuleroAlerts.length === 0) return;
      exportMuleroLevel2Excel(level2MuleroAlerts);
      showToast(
        `Hoja de bajadas en altura exportada (${level2MuleroAlerts.length.toLocaleString('es-AR')} posiciones para mulero).`
      );
      return;
    }
    if (currentListLength === 0) return;

    const todayStamp = formatDateISO();
    let rows: Array<Record<string, string | number>> = [];
    let sheetName = 'Control';
    let fileName = `control_${todayStamp}.xlsx`;

    if (section === 'alertas') {
      sheetName = alertFilter === 'deposito' ? 'Retiros Deposito' : 'Alertas Activas';
      fileName =
        alertFilter === 'deposito'
          ? `control_retiros_deposito_${todayStamp}.xlsx`
          : `control_alertas_activas_${todayStamp}.xlsx`;
      rows = filteredAlerts.map((item) => {
        const effNivel = getEffectiveNivel(item.nivel, item.Posicion);
        return {
          'Tipo Alerta': isDepositoWithdrawalAlert(item)
            ? 'Retiro de Depósito'
            : 'Inconsistencia',
          Ubicación: item.Ubicación,
          Posición: item.Posicion,
          Nivel: effNivel !== null ? effNivel : '',
          Código: String(item.Código ?? ''),
          Descripción: item.Descripción,
          Marca: item.MARCA || '',
          Submarca: item.SUBMARCA || '',
          Rubro: item.RUBRO || '',
          'Sub Rubro': item['SUB RUBRO'] || '',
          'Stock Actual': item['Stock Actual'],
          'Motivo Alerta': item.alertaMotivo || 'Inconsistencia detectada',
          'Fecha Alerta': item.alertaFecha || '',
          'Fecha de Ingreso': item['Fecha de Ingreso'] || '',
          'Fecha de Vencimiento': item['Fecha de Vencimiento'] || '',
          'Última Actualización': item['Última Actualizacion'] || '',
        };
      });
    } else if (section === 'provisorias') {
      sheetName = 'Posiciones Provisorias';
      fileName = `control_posiciones_provisorias_${todayStamp}.xlsx`;
      rows = filteredProvisional.map((item) => ({
        Ubicación: item.Ubicación,
        Posición: item.Posicion,
        Estado: 'Pendiente subir y asignar altura',
        Código: String(item.Código ?? ''),
        Descripción: item.Descripción,
        Rubro: item.RUBRO || '',
        'Sub Rubro': item['SUB RUBRO'] || '',
        Marca: item.MARCA || '',
        Submarca: item.SUBMARCA || '',
        'Stock Actual': item['Stock Actual'],
        'Fecha de Ingreso': item['Fecha de Ingreso'] || '',
        'Fecha de Vencimiento': item['Fecha de Vencimiento'] || '',
        'Última Actualización': item['Última Actualizacion'] || '',
      }));
    } else if (section === 'rotacion') {
      sheetName = 'Rotacion por Fecha';
      fileName = `control_rotacion_${rotationFilter}_desde_${cutoffDate}.xlsx`;
      rows = filteredRotation.map((row) => {
        const effNivel = getEffectiveNivel(row.item.nivel, row.item.Posicion);
        return {
          Ubicación: row.item.Ubicación,
          Posición: row.item.Posicion,
          Nivel: effNivel !== null ? effNivel : '',
          Código: String(row.item.Código ?? ''),
          Descripción: row.item.Descripción,
          Marca: row.item.MARCA || '',
          Submarca: row.item.SUBMARCA || '',
          Rubro: row.item.RUBRO || '',
          'Sub Rubro': row.item['SUB RUBRO'] || '',
          'Stock Actual': row.item['Stock Actual'],
          'Estado Rotación':
            row.status === 'rotando'
              ? 'Rotando'
              : row.status === 'sin_rotacion'
              ? 'Sin rotación'
              : 'Ingreso posterior',
          Diagnóstico: row.diagnosis,
          'Fecha Corte': cutoffDate,
          'Fecha de Ingreso': row.ingDate || '',
          'Última Actualización': row.item['Última Actualizacion'] || '',
          'Días desde últ. mov.': row.daysSinceLastActivity ?? '',
          'Días en depósito': row.daysInWarehouse ?? '',
          'Fecha de Vencimiento': row.item['Fecha de Vencimiento'] || '',
          'Alerta Activa': row.item.alertaActiva ? 'SI' : '',
          'Motivo Alerta': row.item.alertaMotivo || '',
        };
      });
    } else {
      sheetName = 'Vencimientos';
      fileName = `control_vencimientos_${expiryFilter}_${todayStamp}.xlsx`;
      rows = filteredExpiry.map(({ item, days }) => {
        const effNivel = getEffectiveNivel(item.nivel, item.Posicion);
        return {
          Ubicación: item.Ubicación,
          Posición: item.Posicion,
          Nivel: effNivel !== null ? effNivel : '',
          Código: String(item.Código ?? ''),
          Descripción: item.Descripción,
          Marca: item.MARCA || '',
          Submarca: item.SUBMARCA || '',
          Rubro: item.RUBRO || '',
          'Sub Rubro': item['SUB RUBRO'] || '',
          'Stock Actual': item['Stock Actual'],
          'Fecha de Vencimiento': item['Fecha de Vencimiento'] || '',
          'Días hasta vto.': days,
          'Estado Vencimiento':
            days < 0
              ? `Vencido hace ${Math.abs(days)}d`
              : days === 0
              ? 'Vence hoy'
              : days <= 30
              ? `Urgente (${days}d)`
              : days <= 60
              ? `Próximo 60d (${days}d)`
              : days <= 90
              ? `Próximo 90d (${days}d)`
              : `En plazo (${days}d)`,
          'Fecha de Ingreso': item['Fecha de Ingreso'] || '',
          'Última Actualización': item['Última Actualizacion'] || '',
          'Alerta Activa': item.alertaActiva ? 'SI' : '',
          'Motivo Alerta': item.alertaMotivo || '',
        };
      });
    }

    const ws = XLSX.utils.json_to_sheet(rows);
    // Ajustar anchos de columna para una lectura prolija en Excel
    const keys = Object.keys(rows[0] || {});
    ws['!cols'] = keys.map((key) => {
      const maxLen = Math.max(
        key.length,
        ...rows.slice(0, 200).map((r) => String(r[key] ?? '').length)
      );
      return { wch: Math.min(Math.max(maxLen + 2, 12), 46) };
    });

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    XLSX.writeFile(wb, fileName);

    showToast(
      `Excel exportado (${rows.length.toLocaleString('es-AR')} registros visibles en ${sheetName}).`
    );
  };

  const totalActive = Math.max(1, rotationAnalysis.totalActive);
  const rotBarPct = (rotationAnalysis.rotatingCount / totalActive) * 100;
  const stagBarPct = (rotationAnalysis.stagnantCount / totalActive) * 100;
  const recBarPct = (rotationAnalysis.recentCount / totalActive) * 100;

  return (
    <div className="max-w-7xl mx-auto w-full space-y-4 pb-6">
      {toast && (
        <div className="rounded-xl px-4 py-3 border bg-emerald-50 border-emerald-200 text-emerald-950 text-xs sm:text-sm font-semibold flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span className="break-words">{toast}</span>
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

      {/* Header (KPI strip oculto por el momento) */}
      <section className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
        <div
          className={`px-4 sm:px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
            SHOW_CONTROL_KPIS ? 'border-b border-slate-200' : ''
          }`}
        >
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-slate-900 text-orange-400 flex items-center justify-center shrink-0">
              <LayoutDashboard className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-extrabold text-slate-900 leading-tight">
                Panel de Control del Depósito
              </h2>
              <p className="text-xs text-slate-500">
                Seguimiento de alertas activas, provisorias, rotación por fecha, vencimientos FEFO y control por pasillos
              </p>
            </div>
          </div>

          <div className="text-xs text-slate-500 font-mono tabular-nums">
            Última fecha en base: <strong className="text-slate-900">{referenceDateISO}</strong>
          </div>
        </div>

        {/* 4 KPI Cells separated by crisp hairlines (ocultos por el momento) */}
        {SHOW_CONTROL_KPIS && (
        <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-slate-200">
          <button
            type="button"
            onClick={() => {
              setSection('alertas');
              setPage(1);
            }}
            className={`text-left p-4 sm:p-5 transition-colors hover:bg-slate-50 ${
              section === 'alertas' ? 'bg-red-50/40' : 'bg-white'
            }`}
          >
            <p className="text-xs font-semibold text-slate-600">Alertas activas</p>
            <p
              className={`mt-1.5 font-mono text-2xl sm:text-3xl font-extrabold tabular-nums leading-none ${
                activeAlerts.length > 0 ? 'text-red-600' : 'text-slate-900'
              }`}
            >
              {activeAlerts.length.toLocaleString('es-AR')}
            </p>
            <p className="mt-1.5 text-xs text-slate-500 tabular-nums">
              {activeAlerts.length > 0
                ? depositoAlertsCount > 0
                  ? `${depositoAlertsCount} retiros de Depósito · ${totalAlertUnits.toLocaleString('es-AR')} u.`
                  : `${totalAlertUnits.toLocaleString('es-AR')} u. involucradas`
                : 'Sin inconsistencias activas'}
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setSection('rotacion');
              setRotationFilter('rotando');
              setPage(1);
            }}
            className={`text-left p-4 sm:p-5 transition-colors hover:bg-slate-50 ${
              section === 'rotacion' && rotationFilter === 'rotando' ? 'bg-emerald-50/40' : 'bg-white'
            }`}
          >
            <p className="text-xs font-semibold text-slate-600">
              Rotando desde {cutoffDate}
            </p>
            <div className="mt-1.5 flex items-baseline gap-2">
              <span className="font-mono text-2xl sm:text-3xl font-extrabold text-emerald-700 tabular-nums leading-none">
                {rotationAnalysis.rotatingCount.toLocaleString('es-AR')}
              </span>
              <span className="font-mono text-xs font-bold text-emerald-700 tabular-nums">
                {rotationAnalysis.rotationPct}%
              </span>
            </div>
            <p className="mt-1.5 text-xs text-slate-500 tabular-nums">
              {rotationAnalysis.rotatingUnits.toLocaleString('es-AR')} u. con movimiento
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setSection('rotacion');
              setRotationFilter('sin_rotacion');
              setPage(1);
            }}
            className={`text-left p-4 sm:p-5 transition-colors hover:bg-slate-50 ${
              section === 'rotacion' && rotationFilter === 'sin_rotacion'
                ? 'bg-amber-50/40'
                : 'bg-white'
            }`}
          >
            <p className="text-xs font-semibold text-slate-600">Sin rotación</p>
            <p className="mt-1.5 font-mono text-2xl sm:text-3xl font-extrabold text-amber-700 tabular-nums leading-none">
              {rotationAnalysis.stagnantCount.toLocaleString('es-AR')}
            </p>
            <p className="mt-1.5 text-xs text-slate-500 tabular-nums">
              {rotationAnalysis.stagnantUnits.toLocaleString('es-AR')} u. sin salidas desde corte
            </p>
          </button>

          <button
            type="button"
            onClick={() => {
              setSection('vencimientos');
              setPage(1);
            }}
            className={`text-left p-4 sm:p-5 transition-colors hover:bg-slate-50 ${
              section === 'vencimientos' ? 'bg-amber-50/40' : 'bg-white'
            }`}
          >
            <p className="text-xs font-semibold text-slate-600">Vencimientos (≤30d / venc.)</p>
            <p
              className={`mt-1.5 font-mono text-2xl sm:text-3xl font-extrabold tabular-nums leading-none ${
                expiryAnalysis.expiredCount > 0
                  ? 'text-red-600'
                  : expiryAnalysis.within30Count > 0
                  ? 'text-amber-700'
                  : 'text-slate-900'
              }`}
            >
              {expiryAnalysis.urgentCount.toLocaleString('es-AR')}
            </p>
            <p className="mt-1.5 text-xs text-slate-500 tabular-nums">
              {expiryAnalysis.withExpiry.length.toLocaleString('es-AR')} lotes con vto. registrado
            </p>
          </button>
        </div>
        )}
      </section>

      {/* Main Board Canvas: Section Tabs + Context Controls + Data View */}
      <section className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
        {/* Section Switcher + Shared Search & Ubicación Filter */}
        <div className="p-4 border-b border-slate-200 space-y-3">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            {/* Segmented Board Views */}
            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-xl w-fit">
              <button
                type="button"
                onClick={() => {
                  setSection('alertas');
                  setPage(1);
                }}
                className={`min-h-[40px] px-3.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap tabular-nums ${
                  section === 'alertas'
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <AlertTriangle
                  className={`w-4 h-4 ${
                    activeAlerts.length > 0 ? 'text-red-600' : 'text-slate-400'
                  }`}
                />
                <span>Alertas activas ({activeAlerts.length})</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSection('nivel2');
                  setPage(1);
                }}
                className={`min-h-[40px] px-3.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap tabular-nums ${
                  section === 'nivel2'
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <ArrowDownToLine
                  className={`w-4 h-4 ${
                    pendingLevel2Count > 0 ? 'text-orange-600' : 'text-slate-400'
                  }`}
                />
                <span>Bajada en Altura ({pendingLevel2Count})</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSection('provisorias');
                  setPage(1);
                }}
                className={`min-h-[40px] px-3.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap tabular-nums ${
                  section === 'provisorias'
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <MapPin
                  className={`w-4 h-4 ${
                    provisionalItems.length > 0 ? 'text-violet-600' : 'text-slate-400'
                  }`}
                />
                <span>Provisorias ({provisionalItems.length})</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSection('rotacion');
                  setPage(1);
                }}
                className={`min-h-[40px] px-3.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                  section === 'rotacion'
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Activity className="w-4 h-4 text-emerald-600" />
                <span>Rotación por fecha</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSection('vencimientos');
                  setPage(1);
                }}
                className={`min-h-[40px] px-3.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap tabular-nums ${
                  section === 'vencimientos'
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Calendar className="w-4 h-4 text-amber-600" />
                <span>Vencimientos ({expiryAnalysis.withExpiry.length})</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSection('pasillos');
                  setPage(1);
                }}
                className={`min-h-[40px] px-3.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap tabular-nums ${
                  section === 'pasillos'
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Columns3
                  className={`w-4 h-4 ${
                    aisleAuditReport.stats.totalActionableIssues > 0
                      ? 'text-orange-600'
                      : 'text-slate-500'
                  }`}
                />
                <span>
                  Control Pasillos ({aisleAuditReport.stats.totalActionableIssues})
                </span>
              </button>
            </div>

            {/* Search + Ubicación + Export Filtered Excel */}
            <div className="flex flex-col sm:flex-row flex-wrap gap-2 w-full">
              <div className="relative flex-1 min-w-[220px]">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Buscar código, producto, posición..."
                  className="w-full min-h-[42px] pl-9 pr-8 rounded-xl border border-slate-300 bg-slate-50 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setPage(1);
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700"
                    aria-label="Limpiar búsqueda"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>

              <select
                value={ubicacionFilter}
                onChange={(e) => {
                  setUbicacionFilter(e.target.value);
                  setPage(1);
                }}
                aria-label="Filtrar por ubicación"
                className="min-h-[42px] px-3 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-orange-500"
              >
                <option value="TODAS">Todas las ubicaciones</option>
                {ubicaciones.map((ub) => (
                  <option key={ub} value={ub}>
                    {ub}
                  </option>
                ))}
              </select>

              <button
                type="button"
                disabled={
                  section === 'nivel2'
                    ? level2MuleroAlerts.length === 0
                    : section !== 'pasillos' && currentListLength === 0
                }
                onClick={handleExportExcel}
                className="min-h-[42px] px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-40 disabled:cursor-not-allowed transition-colors tabular-nums"
                title="Exportar a Excel (.xlsx) los registros visibles con los filtros actuales"
              >
                <FileSpreadsheet className="w-4 h-4 shrink-0" />
                <span>
                  {section === 'pasillos'
                    ? 'Exportar Auditoría .xlsx'
                    : section === 'nivel2'
                    ? `Exportar Bajadas (${level2MuleroAlerts.length})`
                    : `Exportar Excel (${currentListLength.toLocaleString('es-AR')})`}
                </span>
              </button>
            </div>
          </div>

          {/* ALERTAS CONTROLS: All vs Retiros de Depósito vs Inconsistencias */}
          {section === 'alertas' && (
            <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { id: 'todas', label: `Todas (${activeAlerts.length})` },
                    { id: 'deposito', label: `Retiros de Depósito (${depositoAlertsCount})` },
                    {
                      id: 'inconsistencias',
                      label: `Inconsistencias (${inconsistencyAlertsCount})`,
                    },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setAlertFilter(opt.id);
                      setPage(1);
                    }}
                    className={`min-h-[38px] px-3 rounded-lg text-xs font-bold transition-colors tabular-nums ${
                      alertFilter === opt.id
                        ? opt.id === 'deposito'
                          ? 'bg-red-600 text-white'
                          : 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <span className="text-xs text-slate-500">
                Todo retiro desde <strong className="text-slate-800">DEPÓSITO</strong> genera una alerta automática auditable.
              </span>
            </div>
          )}

          {/* PROVISORIAS CONTROLS */}
          {section === 'provisorias' && (
            <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-violet-950">
                Mercadería ingresada sin posición previa en altura: pendiente subir y asignar ubicación definitiva.
              </span>
              <span className="text-slate-600 tabular-nums">
                <strong className="font-mono text-slate-950">
                  {provisionalItems.length.toLocaleString('es-AR')}
                </strong>{' '}
                lotes provisorios ·{' '}
                <strong className="font-mono text-slate-950">
                  {totalProvisionalUnits.toLocaleString('es-AR')}
                </strong>{' '}
                unidades
              </span>
            </div>
          )}

          {/* ROTACIÓN CONTROLS: Date Picker + Quick Presets + Breakdown Bar */}
          {section === 'rotacion' && (
            <div className="pt-3 border-t border-slate-100 space-y-3">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <label
                    htmlFor="control-cutoff-date"
                    className="text-xs font-bold text-slate-700 whitespace-nowrap"
                  >
                    Analizar movimiento desde:
                  </label>
                  <input
                    id="control-cutoff-date"
                    type="date"
                    value={cutoffDate}
                    onChange={(e) => {
                      setCutoffDate(e.target.value);
                      setPage(1);
                    }}
                    className="min-h-[40px] px-3 rounded-xl border border-slate-300 bg-white font-mono text-xs sm:text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500"
                  />
                  <div className="flex flex-wrap gap-1">
                    {[
                      { label: '7d', days: 7 },
                      { label: '15d', days: 15 },
                      { label: '30d', days: 30 },
                      { label: '60d', days: 60 },
                      { label: '90d', days: 90 },
                    ].map((preset) => (
                      <button
                        key={preset.days}
                        type="button"
                        onClick={() => applyPresetDays(preset.days)}
                        className="min-h-[36px] px-2.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-mono font-bold text-slate-700"
                      >
                        -{preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Rotation status segmented filter */}
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      {
                        id: 'sin_rotacion',
                        label: `Sin rotación (${rotationAnalysis.stagnantCount})`,
                      },
                      {
                        id: 'rotando',
                        label: `Rotando (${rotationAnalysis.rotatingCount})`,
                      },
                      {
                        id: 'reciente',
                        label: `Ingreso posterior (${rotationAnalysis.recentCount})`,
                      },
                      {
                        id: 'todos',
                        label: `Todos (${rotationAnalysis.totalActive})`,
                      },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setRotationFilter(opt.id);
                        setPage(1);
                      }}
                      className={`min-h-[38px] px-3 rounded-lg text-xs font-bold transition-colors tabular-nums ${
                        rotationFilter === opt.id
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Clean Proportion Bar (Rotando vs Sin rotación vs Ingreso posterior) */}
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 tabular-nums">
                  <span>
                    <strong className="text-emerald-700">
                      Rotando: {rotationAnalysis.rotatingCount.toLocaleString('es-AR')}
                    </strong>{' '}
                    ·{' '}
                    <strong className="text-amber-700">
                      Sin rotación: {rotationAnalysis.stagnantCount.toLocaleString('es-AR')}
                    </strong>{' '}
                    ·{' '}
                    <strong className="text-slate-700">
                      Ingreso posterior: {rotationAnalysis.recentCount.toLocaleString('es-AR')}
                    </strong>
                  </span>
                  <span className="text-[11px] text-slate-500">
                    Criterio: compara Fecha de Ingreso vs Última Actualización desde {cutoffDate}
                  </span>
                </div>
                <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden flex">
                  <div
                    style={{ width: `${rotBarPct}%` }}
                    className="bg-emerald-600 h-full"
                    title={`Rotando: ${rotationAnalysis.rotatingCount}`}
                  />
                  <div
                    style={{ width: `${stagBarPct}%` }}
                    className="bg-amber-500 h-full"
                    title={`Sin rotación: ${rotationAnalysis.stagnantCount}`}
                  />
                  <div
                    style={{ width: `${recBarPct}%` }}
                    className="bg-slate-300 h-full"
                    title={`Ingreso posterior: ${rotationAnalysis.recentCount}`}
                  />
                </div>
              </div>
            </div>
          )}

          {/* VENCIMIENTOS CONTROLS */}
          {section === 'vencimientos' && (
            <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { id: 'todos', label: `Todos (${expiryAnalysis.withExpiry.length})` },
                    { id: 'vencidos', label: `Vencidos (${expiryAnalysis.expiredCount})` },
                    { id: '30d', label: `Próx. 30d (${expiryAnalysis.within30Count})` },
                    {
                      id: '60d',
                      label: `Próx. 60d (${expiryAnalysis.within30Count + expiryAnalysis.within60Count})`,
                    },
                    {
                      id: '90d',
                      label: `Próx. 90d (${
                        expiryAnalysis.within30Count +
                        expiryAnalysis.within60Count +
                        expiryAnalysis.within90Count
                      })`,
                    },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setExpiryFilter(opt.id);
                      setPage(1);
                    }}
                    className={`min-h-[38px] px-3 rounded-lg text-xs font-bold transition-colors tabular-nums ${
                      expiryFilter === opt.id
                        ? opt.id === 'vencidos'
                          ? 'bg-red-600 text-white'
                          : 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <span className="text-xs text-slate-500 tabular-nums">
                Lotes activos sin vencimiento asignado:{' '}
                <strong className="font-mono text-slate-800">
                  {expiryAnalysis.withoutExpiryCount.toLocaleString('es-AR')}
                </strong>
              </span>
            </div>
          )}
        </div>

        {/* ===================== PANEL 1: ALERTAS ACTIVAS ===================== */}
        {section === 'alertas' && (
          <div>
            {pageAlerts.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto" />
                <p className="text-sm font-bold text-slate-800">
                  {activeAlerts.length === 0
                    ? 'No hay posiciones con alerta activa en este momento'
                    : 'No hay alertas que coincidan con el filtro actual'}
                </p>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Cuando detectes una diferencia de stock, faltante o producto mal ubicado, tocá el botón{' '}
                  <strong>Alerta</strong> desde <strong>Reposición</strong> o <strong>Stock</strong> para que aparezca aquí.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {pageAlerts.map((item) => {
                  const isDepositoAlert = isDepositoWithdrawalAlert(item);
                  return (
                  <div
                    key={item.id}
                    className={`p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 transition-colors ${
                      isDepositoAlert
                        ? 'bg-amber-50/25 hover:bg-amber-50/50'
                        : 'hover:bg-red-50/20'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        {isDepositoAlert && (
                          <span className="px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-extrabold uppercase tracking-tight">
                            Retiro de Depósito
                          </span>
                        )}
                        <span className="text-xs font-extrabold text-slate-900">
                          {item.Ubicación}
                        </span>
                        <span className="font-mono text-sm font-extrabold text-orange-700">
                          {item.Posicion}
                        </span>
                        <NivelBadge nivel={item.nivel} posicion={item.Posicion} compact />
                        <span className="text-slate-300">·</span>
                        <span className="font-mono text-xs font-semibold text-slate-600 tabular-nums">
                          {item.Código}
                        </span>
                      </div>

                      <p className="text-sm font-bold text-slate-950 leading-snug break-words">
                        {item.Descripción || 'Sin descripción'}
                      </p>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-bold text-red-700">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>{item.alertaMotivo || 'Inconsistencia detectada'}</span>
                        {item.alertaFecha && (
                          <span className="font-mono font-normal text-slate-500 tabular-nums">
                            · {item.alertaFecha}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs font-mono text-slate-500 tabular-nums">
                        <span>Ing. {item['Fecha de Ingreso']}</span>
                        <span>·</span>
                        <span>Act. {item['Última Actualizacion']}</span>
                        {item['Fecha de Vencimiento'] && (
                          <>
                            <span>·</span>
                            <span className="text-amber-800 font-semibold">
                              Vto {item['Fecha de Vencimiento']}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between lg:justify-end gap-3 shrink-0">
                      <div className="text-left lg:text-right">
                        <div className="font-mono text-lg font-extrabold text-slate-950 tabular-nums leading-none">
                          {item['Stock Actual'].toLocaleString('es-AR')} u.
                        </div>
                        <span className="text-[11px] text-slate-500">en sistema</span>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={resolvingId === item.id}
                          onClick={() => void handleQuickResolveAlert(item)}
                          className="min-h-[42px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-40"
                        >
                          <CheckCircle2 className="w-4 h-4" />
                          <span>{resolvingId === item.id ? 'Quitando...' : 'Resolver'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => setAlertModalItem(item)}
                          className="min-h-[42px] px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold whitespace-nowrap"
                        >
                          Editar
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
                          className="min-h-[42px] px-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1 whitespace-nowrap"
                        >
                          <span>Posición</span>
                          <ArrowUpRight className="w-3.5 h-3.5 text-orange-400" />
                        </button>
                      </div>
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ===================== PANEL 1b: POSICIONES PROVISORIAS ===================== */}
        {section === 'provisorias' && (
          <div>
            {pageProvisional.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto" />
                <p className="text-sm font-bold text-slate-800">
                  {provisionalItems.length === 0
                    ? 'No hay posiciones provisorias pendientes de subir'
                    : 'No hay posiciones provisorias para el filtro actual'}
                </p>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Cuando ingreses un producto que todavía no tiene posición asignada en altura, el plan de <strong>Ingresos</strong> le creará una posición <strong>PROVISORIA</strong> en su pasillo nicho y aparecerá aquí hasta que le asignes su lugar definitivo.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {pageProvisional.map((item) => (
                  <div
                    key={item.id}
                    className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-violet-50/20 hover:bg-violet-50/45 transition-colors"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="px-1.5 py-0.5 rounded bg-violet-600 text-white text-[10px] font-extrabold uppercase tracking-tight">
                          Provisoria · Pendiente subir
                        </span>
                        <span className="text-xs font-extrabold text-slate-900">
                          {item.Ubicación}
                        </span>
                        <span className="font-mono text-sm font-extrabold text-violet-800">
                          {item.Posicion}
                        </span>
                        <span className="text-slate-300">·</span>
                        <span className="font-mono text-xs font-semibold text-slate-600 tabular-nums">
                          {item.Código}
                        </span>
                      </div>

                      <p className="text-sm font-bold text-slate-950 leading-snug break-words">
                        {item.Descripción || 'Sin descripción'}
                      </p>

                      {(item.RUBRO || item.MARCA) && (
                        <div className="text-xs font-semibold text-slate-600">
                          Nicho:{' '}
                          {[item.RUBRO, item['SUB RUBRO'], item.MARCA, item.SUBMARCA]
                            .filter(Boolean)
                            .join(' / ')}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs font-mono text-slate-500 tabular-nums">
                        <span>Ing. {item['Fecha de Ingreso']}</span>
                        <span>·</span>
                        <span>Act. {item['Última Actualizacion']}</span>
                        {item['Fecha de Vencimiento'] && (
                          <>
                            <span>·</span>
                            <span className="text-amber-800 font-semibold">
                              Vto {item['Fecha de Vencimiento']}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between lg:justify-end gap-3 shrink-0">
                      <div className="text-left lg:text-right">
                        <div className="font-mono text-lg font-extrabold text-slate-950 tabular-nums leading-none">
                          {item['Stock Actual'].toLocaleString('es-AR')} u.
                        </div>
                        <span className="text-[11px] text-slate-500">en provisoria</span>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setAlertModalItem(item)}
                          className={`min-h-[42px] px-3 rounded-xl text-xs font-bold inline-flex items-center gap-1 ${
                            item.alertaActiva
                              ? 'bg-red-600 text-white'
                              : 'bg-slate-100 hover:bg-red-50 text-slate-700 hover:text-red-700'
                          }`}
                        >
                          <AlertTriangle className="w-3.5 h-3.5" />
                          <span>{item.alertaActiva ? 'Con alerta' : 'Alerta'}</span>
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
                          className="min-h-[42px] px-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1 whitespace-nowrap"
                        >
                          <span>Ir a Posición</span>
                          <ArrowUpRight className="w-3.5 h-3.5 text-orange-400" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ===================== PANEL 2: ROTACIÓN POR FECHA ===================== */}
        {section === 'rotacion' && (
          <div>
            {pageRotation.length === 0 ? (
              <div className="p-10 text-center space-y-1.5">
                <Activity className="w-9 h-9 text-slate-300 mx-auto" />
                <p className="text-sm font-bold text-slate-700">
                  No hay registros para este filtro de rotación y fecha.
                </p>
              </div>
            ) : (
              <>
                {/* Desktop Table */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                        <th className="py-3 px-4">Ubicación / Posición</th>
                        <th className="py-3 px-4">Producto / Código</th>
                        <th className="py-3 px-4">Fecha Ingreso</th>
                        <th className="py-3 px-4">Última Act.</th>
                        <th className="py-3 px-4">Estado de rotación</th>
                        <th className="py-3 px-4 text-right">Stock</th>
                        <th className="py-3 px-4 text-right">Acciones</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-sm">
                      {pageRotation.map((row) => (
                        <tr
                          key={row.item.id}
                          className={`hover:bg-slate-50 transition-colors ${
                            row.item.alertaActiva ? 'bg-red-50/40' : ''
                          }`}
                        >
                          <td className="py-3 px-4 whitespace-nowrap">
                            <div className="text-xs font-bold text-slate-900">
                              {row.item.Ubicación}
                            </div>
                            <div className="flex items-center gap-1.5 mt-0.5">
                              <span className="font-mono text-sm font-extrabold text-orange-700">
                                {row.item.Posicion}
                              </span>
                              <NivelBadge
                                nivel={row.item.nivel}
                                posicion={row.item.Posicion}
                                compact
                              />
                            </div>
                          </td>
                          <td className="py-3 px-4 max-w-sm">
                            <div className="font-semibold text-slate-900 leading-snug">
                              {row.item.Descripción || 'Sin descripción'}
                            </div>
                            <div className="font-mono text-xs text-slate-500 tabular-nums">
                              {row.item.Código}
                            </div>
                            {row.item.alertaActiva && (
                              <div className="text-xs font-bold text-red-700 mt-0.5">
                                Alerta: {row.item.alertaMotivo || 'Inconsistencia'}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap font-mono text-xs text-slate-700 tabular-nums">
                            {row.ingDate || '—'}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap font-mono text-xs text-slate-600 tabular-nums">
                            {row.item['Última Actualizacion'] || '—'}
                          </td>
                          <td className="py-3 px-4">
                            <div
                              className={`text-xs font-extrabold ${
                                row.status === 'rotando'
                                  ? 'text-emerald-700'
                                  : row.status === 'sin_rotacion'
                                  ? 'text-amber-800'
                                  : 'text-slate-600'
                              }`}
                            >
                              {row.status === 'rotando'
                                ? 'Rotando'
                                : row.status === 'sin_rotacion'
                                ? 'Sin rotación'
                                : 'Ingreso posterior'}
                            </div>
                            <div className="text-xs text-slate-500 tabular-nums">
                              {row.diagnosis}
                            </div>
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap font-mono text-base font-extrabold text-slate-950 tabular-nums">
                            {row.item['Stock Actual'].toLocaleString('es-AR')}
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setAlertModalItem(row.item)}
                                className={`min-h-[36px] px-2.5 rounded-lg text-xs font-bold inline-flex items-center gap-1 ${
                                  row.item.alertaActiva
                                    ? 'bg-red-600 text-white'
                                    : 'bg-slate-100 hover:bg-red-50 text-slate-700 hover:text-red-700'
                                }`}
                                title="Marcar o editar alerta"
                              >
                                <AlertTriangle className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  onJumpToPosition({
                                    ubicacion: row.item.Ubicación,
                                    posicion: row.item.Posicion,
                                    codigo: row.item.Código,
                                    recordId: row.item.id,
                                  })
                                }
                                className="min-h-[36px] px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1"
                              >
                                <span>Ir</span>
                                <ArrowUpRight className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Mobile List */}
                <div className="md:hidden divide-y divide-slate-100">
                  {pageRotation.map((row) => (
                    <div
                      key={row.item.id}
                      className={`p-3.5 space-y-2 ${row.item.alertaActiva ? 'bg-red-50/35' : ''}`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 text-xs">
                            <span className="font-bold text-slate-900">{row.item.Ubicación}</span>
                            <span className="text-slate-300">·</span>
                            <span className="font-mono font-extrabold text-orange-700">
                              {row.item.Posicion}
                            </span>
                            <span className="text-slate-300">·</span>
                            <span
                              className={`font-extrabold ${
                                row.status === 'rotando'
                                  ? 'text-emerald-700'
                                  : row.status === 'sin_rotacion'
                                  ? 'text-amber-800'
                                  : 'text-slate-600'
                              }`}
                            >
                              {row.status === 'rotando'
                                ? 'Rotando'
                                : row.status === 'sin_rotacion'
                                ? 'Sin rotación'
                                : 'Ingreso posterior'}
                            </span>
                          </div>
                          <p className="text-sm font-bold text-slate-950 mt-0.5 leading-snug">
                            {row.item.Descripción || 'Sin descripción'}
                          </p>
                        </div>
                        <div className="font-mono text-lg font-extrabold text-slate-950 tabular-nums shrink-0">
                          {row.item['Stock Actual'].toLocaleString('es-AR')} u.
                        </div>
                      </div>

                      <p className="text-xs text-slate-600">{row.diagnosis}</p>

                      <div className="flex flex-wrap items-center gap-x-2 text-[11px] font-mono text-slate-500 tabular-nums">
                        <span>Ing. {row.ingDate}</span>
                        <span>·</span>
                        <span>Act. {row.item['Última Actualizacion']}</span>
                      </div>

                      <div className="flex items-center justify-end gap-1.5 pt-1">
                        <button
                          type="button"
                          onClick={() => setAlertModalItem(row.item)}
                          className={`min-h-[38px] px-3 rounded-lg text-xs font-bold inline-flex items-center gap-1 ${
                            row.item.alertaActiva
                              ? 'bg-red-600 text-white'
                              : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          <AlertTriangle className="w-3.5 h-3.5" />
                          <span>{row.item.alertaActiva ? 'Con alerta' : 'Alerta'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onJumpToPosition({
                              ubicacion: row.item.Ubicación,
                              posicion: row.item.Posicion,
                              codigo: row.item.Código,
                              recordId: row.item.id,
                            })
                          }
                          className="min-h-[38px] px-3 rounded-lg bg-slate-900 text-white text-xs font-bold inline-flex items-center gap-1"
                        >
                          <span>Posición</span>
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {/* ===================== PANEL 3: VENCIMIENTOS (FEFO) ===================== */}
        {section === 'vencimientos' && (
          <div>
            {pageExpiry.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <Calendar className="w-10 h-10 text-slate-300 mx-auto" />
                <p className="text-sm font-bold text-slate-800">
                  {expiryAnalysis.withExpiry.length === 0
                    ? 'No hay lotes con fecha de vencimiento cargada todavía'
                    : 'No hay vencimientos en el rango seleccionado'}
                </p>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Podés asignar fechas de vencimiento al ingresar mercadería o editando cualquier fila desde <strong>Stock</strong> o <strong>Posición</strong> para que se monitoreen automáticamente aquí por prioridad FEFO.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {pageExpiry.map(({ item, days }) => {
                  const isExpired = days < 0;
                  const isSoon = days >= 0 && days <= 30;
                  return (
                    <div
                      key={item.id}
                      className={`p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                        isExpired
                          ? 'bg-red-50/40'
                          : isSoon
                          ? 'bg-amber-50/40'
                          : 'bg-white'
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span
                            className={`text-xs font-extrabold tabular-nums ${
                              isExpired
                                ? 'text-red-700'
                                : isSoon
                                ? 'text-amber-800'
                                : 'text-emerald-700'
                            }`}
                          >
                            {isExpired
                              ? `Vencido hace ${Math.abs(days)}d`
                              : days === 0
                              ? 'Vence hoy'
                              : `Vence en ${days}d`}
                          </span>
                          <span className="text-slate-300">·</span>
                          <span className="font-mono text-xs font-bold text-slate-900">
                            Vto {item['Fecha de Vencimiento']}
                          </span>
                          <span className="text-slate-300">·</span>
                          <span className="text-xs font-bold text-slate-800">
                            {item.Ubicación}{' '}
                            <span className="font-mono text-orange-700">{item.Posicion}</span>
                          </span>
                        </div>

                        <p className="text-sm font-bold text-slate-950 leading-snug break-words">
                          {item.Descripción || 'Sin descripción'}
                        </p>

                        <div className="flex flex-wrap items-center gap-x-2.5 text-xs font-mono text-slate-500 tabular-nums">
                          <span>{item.Código}</span>
                          <span>·</span>
                          <span>Ing. {item['Fecha de Ingreso']}</span>
                          <span>·</span>
                          <span className="inline-flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            Act. {item['Última Actualizacion']}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                        <div className="text-left sm:text-right">
                          <div className="font-mono text-lg font-extrabold text-slate-950 tabular-nums leading-none">
                            {item['Stock Actual'].toLocaleString('es-AR')} u.
                          </div>
                          <span className="text-[11px] text-slate-500">en lote</span>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setAlertModalItem(item)}
                            className={`min-h-[40px] px-3 rounded-xl text-xs font-bold inline-flex items-center gap-1 ${
                              item.alertaActiva
                                ? 'bg-red-600 text-white'
                                : 'bg-slate-100 hover:bg-red-50 text-slate-700 hover:text-red-700'
                            }`}
                          >
                            <AlertTriangle className="w-3.5 h-3.5" />
                            <span>{item.alertaActiva ? 'Con alerta' : 'Alerta'}</span>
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
                            className="min-h-[40px] px-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1"
                          >
                            <span>Posición</span>
                            <ArrowUpRight className="w-3.5 h-3.5 text-orange-400" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {/* ===================== PANEL 5: CONTROL POR PASILLOS ===================== */}
        {section === 'pasillos' && (
          <AisleAuditTab
            items={items}
            positionCatalog={positionCatalog}
            onJumpToPosition={onJumpToPosition}
            embedded
            externalSearchQuery={searchQuery}
            externalUbicacionFilter={ubicacionFilter}
            precomputedReport={aisleAuditReport}
          />
        )}

        {/* ===================== PANEL 6: BAJADA NIVEL 2 (MULERO / REPOSICIÓN) ===================== */}
        {section === 'nivel2' && (
          <MuleroLevel2Panel
            alerts={level2MuleroAlerts}
            scheduledReplenishments={scheduledReplenishments}
            externalReplenisherRules={externalReplenisherRules}
            onSaveSchedule={onSaveSchedule}
            onLogLoweringAction={onLogLoweringAction}
            currentUser={currentUser}
            onJumpToPosition={onJumpToPosition}
            searchQuery={searchQuery}
            ubicacionFilter={ubicacionFilter}
            onNotify={showToast}
          />
        )}
      </section>

      {/* Pagination */}
      {section !== 'pasillos' && section !== 'nivel2' && totalPages > 1 && (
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

      <AlertFlagModal
        item={alertModalItem}
        onClose={() => setAlertModalItem(null)}
        onSaved={(updated, action) => {
          onUpsertItem(updated);
          showToast(
            action === 'activated'
              ? `Alerta activada en ${updated.Ubicación} · ${updated.Posicion}: ${updated.alertaMotivo}`
              : `Alerta resuelta en ${updated.Ubicación} · ${updated.Posicion}.`
          );
        }}
      />
    </div>
  );
};
