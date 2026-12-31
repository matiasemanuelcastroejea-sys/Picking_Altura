import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  Upload,
  Search,
  ScanBarcode,
  CheckCircle2,
  AlertTriangle,
  X,
  FileSpreadsheet,
  PackageCheck,
  LayoutDashboard,
  RefreshCw,
  LogOut,
  Moon,
  Sun,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import type {
  ActiveTab,
  DailyCloseEntry,
  ExternalReplenisherRule,
  InventoryItem,
  LoweringLogEntry,
  MatIaUserProfile,
  PositionCatalogSlot,
  ScheduledReplenishment,
} from './types';
import {
  isSheetWriteCancelled,
  putInventoryItemsBatch,
  registerSheetPersistenceAdapter,
  replaceAllInventory,
  SheetWriteCancelledError,
} from './lib/db';
import {
  applyArticleCatalogToInventory,
  downloadCsvFile,
  mergePreservedAlertsAndExpiries,
  parseImportFile,
  type ArticleCatalogEntry,
} from './lib/csv';
import { formatDateISO } from './lib/fifo';
import {
  getAccessToken,
  googleSignIn,
  initAuth,
  invalidateAccessToken,
  logout,
} from './lib/googleAuth';
import {
  appendActivityLogToGoogleSheet,
  appendDailyCloseToGoogleSheet,
  appendItemsBatchToGoogleSheet,
  appendLoweringLogToGoogleSheet,
  fetchUserDailyActivityFromGoogleSheet,
  isGoogleAuthExpiredError,
  loadSpreadsheetData,
  PROJECT_SPREADSHEET_ID,
  replaceAllInventoryInGoogleSheet,
  syncItemsBatchToGoogleSheet,
  syncItemToGoogleSheet,
  syncReplenishmentScheduleToGoogleSheet,
  syncSkuUxbToGoogleSheet,
  type SheetConnectionMeta,
} from './lib/googleSheets';
import { logUserActivity, registerActivityLogSink } from './lib/activityLog';
import {
  findMatIaUserProfile,
  formatSummaryCompactText,
  getRoleDisplayLabel,
  hasLocalDailyCloseDone,
  isAfterCloseTime,
  markLocalDailyCloseDone,
} from './lib/matIaProfiles';
import {
  buildLevel2MuleroAlerts,
  groupLevel2AlertsByPosition,
  loadLocalSchedule,
  saveLocalSchedule,
} from './lib/replenishmentSchedule';
import { GoogleConnectScreen } from './components/GoogleConnectScreen';
import {
  SheetWriteConfirmModal,
  type SheetWriteConfirmPayload,
} from './components/SheetWriteConfirmModal';
import { AgentChatTab } from './components/AgentChatTab';
import { PositionControlTab } from './components/PositionControlTab';
import { PutawayExcelTab } from './components/PutawayExcelTab';
import { ReplenishmentTab } from './components/ReplenishmentTab';
import { StockSearchTab } from './components/StockSearchTab';
import { ControlPanelTab } from './components/ControlPanelTab';

interface ImportNotice {
  type: 'success' | 'error';
  text: string;
}

interface PendingConfirmJob {
  payload: SheetWriteConfirmPayload;
  execute: () => Promise<void>;
  cancel: () => void;
}

function buildSingleItemConfirmPayload(
  meta: SheetConnectionMeta,
  nextItem: InventoryItem,
  prevItem?: InventoryItem
): SheetWriteConfirmPayload {
  const posLabel = `${nextItem.Ubicación} · ${nextItem.Posicion}`;
  const skuLabel = `${nextItem.Código}${nextItem.Descripción ? ` — ${nextItem.Descripción}` : ''}`;

  // Nuevo lote / fila nueva
  if (!nextItem.sheetRowNumber) {
    const lines = [
      `Acción: Agregar nueva fila al final de "${meta.mainSheetTitle}"`,
      `Posición: ${posLabel}`,
      `Artículo: ${skuLabel}`,
      `Stock inicial: +${nextItem['Stock Actual'].toLocaleString('es-AR')} u. (Ingreso: ${nextItem['Fecha de Ingreso']})`,
    ];
    if (nextItem['Fecha de Vencimiento']) {
      lines.push(`Vencimiento: ${nextItem['Fecha de Vencimiento']}`);
    }
    return {
      title: 'Agregar nuevo lote en Google Sheets',
      spreadsheetTitle: meta.spreadsheetTitle,
      sheetTabTitle: meta.mainSheetTitle,
      summaryLines: lines,
    };
  }

  // Cambio de alerta únicamente
  const alertOnly =
    prevItem &&
    prevItem['Stock Actual'] === nextItem['Stock Actual'] &&
    prevItem['Fecha de Vencimiento'] === nextItem['Fecha de Vencimiento'] &&
    prevItem.Ubicación === nextItem.Ubicación &&
    prevItem.Posicion === nextItem.Posicion &&
    prevItem.Código === nextItem.Código &&
    (Boolean(prevItem.alertaActiva) !== Boolean(nextItem.alertaActiva) ||
      (prevItem.alertaMotivo ?? '') !== (nextItem.alertaMotivo ?? ''));

  if (alertOnly) {
    const activating = Boolean(nextItem.alertaActiva);
    const lines = [
      `Fila #${nextItem.sheetRowNumber} · Posición: ${posLabel}`,
      `Artículo: ${skuLabel}`,
      activating
        ? `Alerta activa: ${nextItem.alertaMotivo || 'Inconsistencia reportada'}`
        : 'Estado: Alerta marcada como resuelta (se limpia la alerta)',
    ];
    return {
      title: activating ? 'Guardar alerta en Google Sheets' : 'Resolver alerta en Google Sheets',
      spreadsheetTitle: meta.spreadsheetTitle,
      sheetTabTitle: meta.mainSheetTitle,
      summaryLines: lines,
    };
  }

  // Cambio de stock / edición de fila existente
  const lines = [
    `Fila #${nextItem.sheetRowNumber} · Posición: ${posLabel}`,
    `Artículo: ${skuLabel}`,
  ];
  if (prevItem && prevItem['Stock Actual'] !== nextItem['Stock Actual']) {
    const diff = nextItem['Stock Actual'] - prevItem['Stock Actual'];
    const diffStr = diff > 0 ? `+${diff.toLocaleString('es-AR')}` : diff.toLocaleString('es-AR');
    lines.push(
      `Stock Actual: ${prevItem['Stock Actual'].toLocaleString('es-AR')} u. → ${nextItem['Stock Actual'].toLocaleString('es-AR')} u. (${diffStr} u.)`
    );
  } else {
    lines.push(`Stock Actual: ${nextItem['Stock Actual'].toLocaleString('es-AR')} u.`);
  }
  if (prevItem && prevItem['Fecha de Vencimiento'] !== nextItem['Fecha de Vencimiento']) {
    lines.push(
      `Vencimiento: ${prevItem['Fecha de Vencimiento'] || 'Sin fecha'} → ${nextItem['Fecha de Vencimiento'] || 'Sin fecha'}`
    );
  }
  const alertActivatedWithStock =
    nextItem.alertaActiva &&
    (!prevItem?.alertaActiva || (prevItem.alertaMotivo ?? '') !== (nextItem.alertaMotivo ?? ''));
  if (alertActivatedWithStock) {
    lines.push(`Alerta automática registrada: ${nextItem.alertaMotivo || 'Retiro de Depósito'}`);
  }
  if (nextItem['Última Actualizacion']) {
    lines.push(`Última Actualización: ${nextItem['Última Actualizacion']}`);
  }

  return {
    title: alertActivatedWithStock
      ? 'Actualizar stock y registrar alerta de Depósito'
      : 'Actualizar stock en Google Sheets',
    spreadsheetTitle: meta.spreadsheetTitle,
    sheetTabTitle: meta.mainSheetTitle,
    summaryLines: lines,
    ...(alertActivatedWithStock
      ? {
          warningNote:
            'Esta posición pertenece a DEPÓSITO: el retiro quedará visible automáticamente en la pestaña Control (Alertas Activas).',
        }
      : {}),
  };
}

const ACTIVE_TAB_STORAGE_KEY = 'picking_de_altura_active_tab';
const THEME_STORAGE_KEY = 'sga_theme_mode_v1';

function loadSavedDarkMode(): boolean {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(THEME_STORAGE_KEY) === 'dark';
    }
  } catch {
    // Ignore storage errors
  }
  return false;
}

function loadSavedActiveTab(): ActiveTab {
  try {
    const saved =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(ACTIVE_TAB_STORAGE_KEY)
        : null;
    if (
      saved === 'buscador' ||
      saved === 'reposicion' ||
      saved === 'posicion' ||
      saved === 'ubicar' ||
      saved === 'control'
    ) {
      return saved;
    }
  } catch {
    // Ignore storage errors
  }
  return 'buscador';
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>(loadSavedActiveTab);
  const [isDarkMode, setIsDarkMode] = useState<boolean>(loadSavedDarkMode);
  const [isAgentOpen, setIsAgentOpen] = useState(false);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDarkMode);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', isDarkMode ? '#0B0B0D' : '#F5F5F7');
    }
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, isDarkMode ? 'dark' : 'light');
    } catch {
      // Ignore storage errors
    }
  }, [isDarkMode]);

  const toggleDarkMode = useCallback(() => {
    setIsDarkMode((prev) => !prev);
  }, []);

  // Auth & Google Workspace connection state
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [needsAuth, setNeedsAuth] = useState(true);
  const [needsTokenRenewal, setNeedsTokenRenewal] = useState(false);
  const [isLocalPreview, setIsLocalPreview] = useState(false);
  const [isLoadingDemo, setIsLoadingDemo] = useState(false);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);

  // Google Sheets live data state
  const [items, setItems] = useState<InventoryItem[]>([]);
  const itemsRef = useRef<InventoryItem[]>([]);
  const [positionCatalog, setPositionCatalog] = useState<PositionCatalogSlot[]>([]);
  const positionCatalogRef = useRef<PositionCatalogSlot[]>([]);
  const [articleCatalog, setArticleCatalog] = useState<Map<string, ArticleCatalogEntry>>(
    () => new Map()
  );
  const articleCatalogRef = useRef<Map<string, ArticleCatalogEntry>>(new Map());
  const [scheduledReplenishments, setScheduledReplenishments] = useState<
    ScheduledReplenishment[]
  >([]);
  const scheduledReplenishmentsRef = useRef<ScheduledReplenishment[]>([]);
  const [externalReplenisherRules, setExternalReplenisherRules] = useState<
    ExternalReplenisherRule[]
  >([]);
  const externalReplenisherRulesRef = useRef<ExternalReplenisherRule[]>([]);
  const [matIaUsers, setMatIaUsers] = useState<MatIaUserProfile[]>([]);
  const [dailyCloseDoneToday, setDailyCloseDoneToday] = useState(false);
  const [clockTick, setClockTick] = useState(() => Date.now());
  const [sheetMeta, setSheetMeta] = useState<SheetConnectionMeta | null>(null);
  const sheetMetaRef = useRef<SheetConnectionMeta | null>(null);

  const [isLoadingSheet, setIsLoadingSheet] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [notice, setNotice] = useState<ImportNotice | null>(null);
  const [isImporting, setIsImporting] = useState(false);

  // Explicit confirmation modal state before every Google Sheets write
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmJob | null>(null);
  const [isExecutingWrite, setIsExecutingWrite] = useState(false);

  const [jumpTarget, setJumpTarget] = useState<{
    ubicacion: string;
    posicion: string;
    codigo?: string;
    recordId?: string;
  } | null>(null);

  const importFileRef = useRef<HTMLInputElement>(null);

  const setItemsSynced = useCallback((next: InventoryItem[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const setSheetMetaSynced = useCallback((next: SheetConnectionMeta | null) => {
    sheetMetaRef.current = next;
    setSheetMeta(next);
  }, []);

  useEffect(() => {
    positionCatalogRef.current = positionCatalog;
  }, [positionCatalog]);

  useEffect(() => {
    articleCatalogRef.current = articleCatalog;
  }, [articleCatalog]);

  useEffect(() => {
    scheduledReplenishmentsRef.current = scheduledReplenishments;
  }, [scheduledReplenishments]);

  useEffect(() => {
    externalReplenisherRulesRef.current = externalReplenisherRules;
  }, [externalReplenisherRules]);

  const showNotice = useCallback((type: 'success' | 'error', text: string) => {
    setNotice({ type, text });
    window.setTimeout(() => {
      setNotice((current) => (current?.text === text ? null : current));
    }, 5500);
  }, []);

  // Persistir pestaña activa para volver al mismo lugar si el celular recarga la app
  useEffect(() => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, activeTab);
      }
    } catch {
      // Ignore storage errors
    }
  }, [activeTab]);

  const handleAuthExpired = useCallback(
    (message?: string) => {
      invalidateAccessToken();
      setPendingConfirm(null);
      // Si ya tenemos la planilla cargada en pantalla, no expulsamos al usuario:
      // mostramos el banner de renovación en 1 clic para que no pierda su pantalla.
      if (sheetMetaRef.current && itemsRef.current.length > 0) {
        setNeedsTokenRenewal(true);
        setAuthNotice(
          message ||
            'Pasó 1 hora y venció el permiso temporal de Google Sheets. Tocá "Renovar acceso" para seguir sin perder tu trabajo.'
        );
        return;
      }
      setNeedsAuth(true);
      setAuthNotice(
        message || 'Tu sesión de Google expiró. Volvé a iniciar sesión para continuar.'
      );
    },
    []
  );

  const loadSelectedSpreadsheet = useCallback(
    async (spreadsheetId: string, tokenOverride?: string, silentBanner = false) => {
      const token = tokenOverride ?? getAccessToken();
      if (!token) {
        handleAuthExpired();
        return;
      }

      setSheetError(null);
      setNeedsTokenRenewal(false);
      if (sheetMetaRef.current) {
        setIsSyncing(true);
      } else {
        setIsLoadingSheet(true);
      }

      try {
        const loaded = await loadSpreadsheetData(token, spreadsheetId);
        setSheetMetaSynced(loaded.meta);
        setItemsSynced(loaded.items);
        setPositionCatalog(loaded.positionCatalog);
        setArticleCatalog(loaded.articleCatalog);
        setMatIaUsers(loaded.matIaUsers);
        if (loaded.meta.scheduleSheetTitle) {
          setScheduledReplenishments(loaded.scheduledReplenishments);
          setExternalReplenisherRules(loaded.externalReplenisherRules);
          saveLocalSchedule(
            spreadsheetId,
            loaded.scheduledReplenishments,
            loaded.externalReplenisherRules
          );
        } else {
          const cached = loadLocalSchedule(spreadsheetId);
          setScheduledReplenishments(cached.plans);
          setExternalReplenisherRules(cached.externalRules);
        }

        if (!silentBanner) {
          const withUxb = loaded.items.filter((r) => (r.unidadesPorBulto ?? 0) > 0).length;
          const withNivel = loaded.items.filter(
            (r) => r.nivel !== null && r.nivel !== undefined
          ).length;
          const parts: string[] = [
            `${loaded.items.length.toLocaleString('es-AR')} registros en "${loaded.meta.mainSheetTitle}"`,
          ];
          if (loaded.meta.articlesSheetTitle) {
            parts.push(
              `hoja "${loaded.meta.articlesSheetTitle}" vinculada${
                loaded.catalogMatchedCodes > 0
                  ? ` (${loaded.catalogMatchedCodes.toLocaleString('es-AR')} códigos)`
                  : ''
              }`
            );
          }
          if (loaded.meta.positionsSheetTitle) {
            parts.push(`hoja "${loaded.meta.positionsSheetTitle}" con niveles`);
          } else if (withNivel > 0) {
            parts.push(`${withNivel.toLocaleString('es-AR')} con Nivel`);
          }
          if (withUxb > 0) {
            parts.push(`${withUxb.toLocaleString('es-AR')} con Unid./Bulto`);
          }
          showNotice('success', `Conectado a ${loaded.meta.spreadsheetTitle}: ${parts.join(' · ')}.`);
        }
      } catch (err: unknown) {
        if (isGoogleAuthExpiredError(err)) {
          handleAuthExpired(err instanceof Error ? err.message : undefined);
          return;
        }
        const msg =
          err instanceof Error ? err.message : 'No se pudo leer la planilla de Google Sheets.';
        setSheetError(msg);
        showNotice('error', msg);
      } finally {
        setIsLoadingSheet(false);
        setIsSyncing(false);
      }
    },
    [handleAuthExpired, setItemsSynced, setSheetMetaSynced, showNotice]
  );

  // Firebase Auth listener con restauración automática del token persistido al volver de segundo plano
  useEffect(() => {
    const unsub = initAuth((user) => {
      setAuthUser(user);
      setIsCheckingAuth(false);

      if (user) {
        const persistedToken = getAccessToken(user.email);
        if (persistedToken) {
          setNeedsAuth(false);
          setNeedsTokenRenewal(false);
          if (!sheetMetaRef.current) {
            void loadSelectedSpreadsheet(PROJECT_SPREADSHEET_ID, persistedToken, true);
          }
          return;
        }
        // Usuario autenticado en Firebase pero token OAuth vencido (> 1 hora)
        if (sheetMetaRef.current && itemsRef.current.length > 0) {
          setNeedsTokenRenewal(true);
          return;
        }
      }

      setIsLocalPreview((localActive) => {
        if (!localActive) {
          setNeedsAuth(true);
          setItemsSynced([]);
          setSheetMetaSynced(null);
        }
        return localActive;
      });
    });
    return unsub;
  }, [loadSelectedSpreadsheet, setItemsSynced, setSheetMetaSynced]);

  // Al volver a abrir la app desde segundo plano, verificamos si el token sigue vigente sin cerrar la pantalla
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (isLocalPreview || needsAuth) return;
      const validToken = getAccessToken(authUser?.email);
      if (!validToken && sheetMetaRef.current) {
        setNeedsTokenRenewal(true);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [authUser?.email, isLocalPreview, needsAuth]);

  const handleEnterLocalPreview = async () => {
    setIsLoadingDemo(true);
    setAuthNotice(null);
    try {
      const seedModule = await import('./data/picking-seed.json');
      const seed = seedModule.default as unknown as {
        spreadsheetId?: string;
        spreadsheetName?: string;
        items: InventoryItem[];
        positions: PositionCatalogSlot[];
        articles: Array<[string, string, string, string, string, string, number | null]>;
        scheduledReplenishments: ScheduledReplenishment[];
        externalReplenisherRules: ExternalReplenisherRule[];
      };

      const artMap = new Map<string, ArticleCatalogEntry>();
      for (const row of seed.articles || []) {
        const [codigo, descripcion, rubro, subRubro, marca, subMarca, unidadesPorBulto] = row;
        if (!codigo) continue;
        artMap.set(codigo.trim(), {
          codigo: codigo.trim(),
          descripcion: descripcion || '',
          RUBRO: rubro || '',
          'SUB RUBRO': subRubro || '',
          MARCA: marca || '',
          SUBMARCA: subMarca || '',
          unidadesPorBulto: unidadesPorBulto && unidadesPorBulto > 0 ? unidadesPorBulto : 0,
        });
      }

      const spreadsheetId = seed.spreadsheetId || PROJECT_SPREADSHEET_ID;
      const meta: SheetConnectionMeta = {
        spreadsheetId,
        spreadsheetTitle: `${seed.spreadsheetName || 'Picking_Altura_2.7'} (Local)`,
        spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
        mainSheetTitle: 'Base de Datos',
        mainHeaders: [
          'ID',
          'Ubicación',
          'Posicion',
          'Código',
          'Descripción',
          'Fecha de Ingreso',
          'Última Actualizacion',
          'Stock Actual',
          'Alerta',
          'Motivo Alerta',
          'Fecha Alerta',
        ],
        mainColMap: {
          id: 0,
          ubicacion: 1,
          posicion: 2,
          codigo: 3,
          descripcion: 4,
          fechaIngreso: 5,
          ultimaActualizacion: 6,
          stockActual: 7,
          fechaVencimiento: -1,
          rubro: -1,
          subRubro: -1,
          marca: -1,
          subMarca: -1,
          alerta: 8,
          alertaMotivo: 9,
          alertaFecha: 10,
          uxb: -1,
          nivel: -1,
        },
        usesSlashDates: false,
        nextMainRowNumber: (seed.items?.length ?? 0) + 2,
        articlesSheetTitle: 'Articulos',
        articlesRowByCode: new Map(),
        nextArticlesRowNumber: (seed.articles?.length ?? 0) + 2,
        positionsSheetTitle: 'Posiciones',
        scheduleSheetTitle: 'Reposicion_Programada',
        loweringLogSheetTitle: 'Registro_Bajadas',
        allSheetTitles: [
          'Base de Datos',
          'Articulos',
          'Posiciones',
          'Reposicion_Programada',
          'Registro_Bajadas',
        ],
      };

      const sanitizedItems: InventoryItem[] = (seed.items || []).map((item) => ({
        ...item,
        'Stock Actual': Math.max(0, Math.trunc(Number(item['Stock Actual']) || 0)),
        unidadesPorBulto:
          item.unidadesPorBulto && Number(item.unidadesPorBulto) > 0
            ? Math.trunc(Number(item.unidadesPorBulto))
            : 0,
      }));

      setIsLocalPreview(true);
      setNeedsAuth(false);
      setSheetMetaSynced(meta);
      setItemsSynced(sanitizedItems);
      setPositionCatalog(seed.positions || []);
      setArticleCatalog(artMap);
      const cachedSched = loadLocalSchedule(spreadsheetId);
      setScheduledReplenishments(
        cachedSched.plans.length > 0 ? cachedSched.plans : seed.scheduledReplenishments || []
      );
      setExternalReplenisherRules(
        cachedSched.externalRules.length > 0
          ? cachedSched.externalRules
          : seed.externalReplenisherRules || []
      );
      showNotice(
        'success',
        `Base integrada Picking_Altura_2.7 cargada (${sanitizedItems.length.toLocaleString('es-AR')} líneas · ${artMap.size.toLocaleString('es-AR')} artículos · ${(seed.positions || []).length} posiciones).`
      );
    } catch (err: unknown) {
      setAuthNotice(
        err instanceof Error ? err.message : 'No se pudo cargar la base integrada.'
      );
    } finally {
      setIsLoadingDemo(false);
    }
  };

  const handleGoogleSignIn = async (loginHint?: string) => {
    setIsSigningIn(true);
    setAuthNotice(null);
    try {
      const { user, accessToken } = await googleSignIn(loginHint);
      setIsLocalPreview(false);
      setAuthUser(user);
      setNeedsAuth(false);
      setNeedsTokenRenewal(false);
      const isRenewal = Boolean(sheetMetaRef.current);
      await loadSelectedSpreadsheet(PROJECT_SPREADSHEET_ID, accessToken, isRenewal);
      if (isRenewal) {
        showNotice('success', 'Acceso a Google Sheets renovado correctamente.');
      }
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'No se pudo iniciar sesión con Google.';
      setAuthNotice(msg);
      if (sheetMetaRef.current) {
        showNotice('error', msg);
      }
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleLogout = async () => {
    if (!isLocalPreview) {
      await logout();
    }
    setIsLocalPreview(false);
    setNeedsAuth(true);
    setNeedsTokenRenewal(false);
    setItemsSynced([]);
    setSheetMetaSynced(null);
    setPendingConfirm(null);
    setAuthNotice(null);
  };

  const requestConfirmedSheetWrite = useCallback(
    <T,>(
      payload: SheetWriteConfirmPayload,
      executor: (token: string, meta: SheetConnectionMeta) => Promise<T>
    ): Promise<T> => {
      return new Promise<T>((resolve, reject) => {
        setPendingConfirm({
          payload,
          cancel: () => {
            setPendingConfirm(null);
            reject(new SheetWriteCancelledError());
          },
          execute: async () => {
            const token = getAccessToken();
            const meta = sheetMetaRef.current;
            if (!token || !meta) {
              setPendingConfirm(null);
              handleAuthExpired();
              reject(new Error('No hay una planilla de Google Sheets conectada.'));
              return;
            }
            setIsExecutingWrite(true);
            try {
              const result = await executor(token, meta);
              setPendingConfirm(null);
              resolve(result);
            } catch (err: unknown) {
              setPendingConfirm(null);
              if (isGoogleAuthExpiredError(err)) {
                handleAuthExpired(err instanceof Error ? err.message : undefined);
              }
              reject(err);
            } finally {
              setIsExecutingWrite(false);
            }
          },
        });
      });
    },
    [handleAuthExpired]
  );

  // Register live Google Sheets persistence adapter whenever connected
  useEffect(() => {
    if (needsAuth || !sheetMeta || isLocalPreview) {
      registerSheetPersistenceAdapter(null);
      return;
    }

    registerSheetPersistenceAdapter({
      putItem: async (nextItem: InventoryItem) => {
        const meta = sheetMetaRef.current;
        if (!meta) throw new Error('Planilla de Google Sheets no conectada.');
        const prevItem = itemsRef.current.find((i) => i.id === nextItem.id);
        const itemToWrite: InventoryItem =
          nextItem.sheetRowNumber === undefined && prevItem?.sheetRowNumber !== undefined
            ? { ...nextItem, sheetRowNumber: prevItem.sheetRowNumber }
            : nextItem;

        const payload = buildSingleItemConfirmPayload(meta, itemToWrite, prevItem);
        return requestConfirmedSheetWrite(payload, (token, liveMeta) =>
          syncItemToGoogleSheet(token, liveMeta, itemToWrite, prevItem)
        );
      },

      appendItemsBatch: async (newItems: InventoryItem[]) => {
        const meta = sheetMetaRef.current;
        if (!meta) throw new Error('Planilla de Google Sheets no conectada.');
        const totalUnits = newItems.reduce((sum, i) => sum + i['Stock Actual'], 0);
        const preview = newItems.slice(0, 4).map(
          (i) =>
            `${i.Ubicación} · ${i.Posicion} — ${i.Código} (+${i['Stock Actual'].toLocaleString('es-AR')} u.)`
        );
        if (newItems.length > 4) {
          preview.push(`...y ${(newItems.length - 4).toLocaleString('es-AR')} lotes más`);
        }

        const payload: SheetWriteConfirmPayload = {
          title: `Agregar ${newItems.length.toLocaleString('es-AR')} lotes en Google Sheets`,
          spreadsheetTitle: meta.spreadsheetTitle,
          sheetTabTitle: meta.mainSheetTitle,
          summaryLines: [
            `Se insertarán ${newItems.length.toLocaleString('es-AR')} filas nuevas por un total de ${totalUnits.toLocaleString('es-AR')} unidades.`,
            ...preview,
          ],
        };

        return requestConfirmedSheetWrite(payload, (token, liveMeta) =>
          appendItemsBatchToGoogleSheet(token, liveMeta, newItems)
        );
      },

      putItemsBatch: async (changedItems: InventoryItem[]) => {
        const meta = sheetMetaRef.current;
        if (!meta) throw new Error('Planilla de Google Sheets no conectada.');

        const prevById = new Map<string, InventoryItem>(
          itemsRef.current.map((item) => [item.id, item])
        );
        const normalizedItems = changedItems.map((item) => {
          const prev = prevById.get(item.id);
          return item.sheetRowNumber === undefined && prev?.sheetRowNumber !== undefined
            ? { ...item, sheetRowNumber: prev.sheetRowNumber }
            : item;
        });

        const destinationKeys = new Set(
          normalizedItems.map((i) => `${i.Ubicación.trim().toUpperCase()} · ${i.Posicion.trim().toUpperCase()}`)
        );
        const movedOrigins = new Set<string>();
        let allMovedPosition = normalizedItems.length > 0;
        for (const item of normalizedItems) {
          const prev = prevById.get(item.id);
          if (
            !prev ||
            (prev.Ubicación.trim().toUpperCase() === item.Ubicación.trim().toUpperCase() &&
              prev.Posicion.trim().toUpperCase() === item.Posicion.trim().toUpperCase())
          ) {
            allMovedPosition = false;
          } else {
            movedOrigins.add(`${prev.Ubicación.trim().toUpperCase()} · ${prev.Posicion.trim().toUpperCase()}`);
          }
        }

        const totalUnits = normalizedItems.reduce((sum, i) => sum + i['Stock Actual'], 0);
        const previewLines = normalizedItems.slice(0, 4).map(
          (i) =>
            `${i.Código}${i.Descripción ? ` — ${i.Descripción.slice(0, 42)}` : ''} (${i['Stock Actual'].toLocaleString('es-AR')} u.)`
        );
        if (normalizedItems.length > 4) {
          previewLines.push(`...y ${(normalizedItems.length - 4).toLocaleString('es-AR')} líneas más`);
        }

        const payload: SheetWriteConfirmPayload =
          allMovedPosition && destinationKeys.size === 1
            ? {
                title: `Trasladar ${normalizedItems.length.toLocaleString('es-AR')} líneas en Google Sheets`,
                spreadsheetTitle: meta.spreadsheetTitle,
                sheetTabTitle: meta.mainSheetTitle,
                summaryLines: [
                  `Origen: ${Array.from(movedOrigins).join(', ')} → Destino: ${Array.from(destinationKeys)[0]}`,
                  `Total a mover: ${normalizedItems.length.toLocaleString('es-AR')} líneas · ${totalUnits.toLocaleString('es-AR')} unidades (se conservan fechas de ingreso y vencimiento).`,
                  ...previewLines,
                ],
              }
            : {
                title: `Actualizar ${normalizedItems.length.toLocaleString('es-AR')} filas en Google Sheets`,
                spreadsheetTitle: meta.spreadsheetTitle,
                sheetTabTitle: meta.mainSheetTitle,
                summaryLines: [
                  `Se actualizarán ${normalizedItems.length.toLocaleString('es-AR')} registros existentes en la hoja "${meta.mainSheetTitle}" en una sola operación.`,
                  ...previewLines,
                ],
              };

        await requestConfirmedSheetWrite(payload, async (token, liveMeta) => {
          await syncItemsBatchToGoogleSheet(token, liveMeta, normalizedItems, prevById);
        });
      },

      replaceAll: async (newItems: InventoryItem[]) => {
        const meta = sheetMetaRef.current;
        if (!meta) throw new Error('Planilla de Google Sheets no conectada.');
        const payload: SheetWriteConfirmPayload = {
          title: 'Reemplazar datos en Google Sheets',
          spreadsheetTitle: meta.spreadsheetTitle,
          sheetTabTitle: meta.mainSheetTitle,
          summaryLines: [
            `Se escribirán ${newItems.length.toLocaleString('es-AR')} registros desde la fila 2 en "${meta.mainSheetTitle}".`,
            'Los encabezados de la fila 1 se mantienen y se agregan columnas opcionales solo si faltan.',
          ],
          warningNote:
            'Esta operación limpia las filas actuales de la hoja principal y carga la nueva base importada.',
        };

        return requestConfirmedSheetWrite(payload, (token, liveMeta) =>
          replaceAllInventoryInGoogleSheet(token, liveMeta, newItems)
        );
      },
    });

    return () => {
      registerSheetPersistenceAdapter(null);
    };
  }, [needsAuth, sheetMeta, isLocalPreview, requestConfirmedSheetWrite]);

  const getItems = useCallback(() => itemsRef.current, []);
  const getPositionCatalog = useCallback(() => positionCatalogRef.current, []);
  const getArticleCatalog = useCallback(() => articleCatalogRef.current, []);
  const getScheduledReplenishments = useCallback(() => scheduledReplenishmentsRef.current, []);
  const getExternalReplenisherRules = useCallback(() => externalReplenisherRulesRef.current, []);

  const handleUpsertItem = useCallback((updatedItem: InventoryItem) => {
    const current = itemsRef.current;
    const idx = current.findIndex((i) => i.id === updatedItem.id);
    let next: InventoryItem[];
    if (idx === -1) {
      next = [updatedItem, ...current];
    } else {
      next = [...current];
      next[idx] = updatedItem;
    }
    itemsRef.current = next;
    setItems(next);
  }, []);

  const handleUpsertItemsBatch = useCallback((updatedItems: InventoryItem[]) => {
    if (updatedItems.length === 0) return;
    const byId = new Map(updatedItems.map((u) => [u.id, u]));
    const current = itemsRef.current;
    const seen = new Set<string>();
    const next = current.map((item) => {
      const replacement = byId.get(item.id);
      if (replacement) {
        seen.add(item.id);
        return replacement;
      }
      return item;
    });
    for (const u of updatedItems) {
      if (!seen.has(u.id)) {
        next.unshift(u);
      }
    }
    itemsRef.current = next;
    setItems(next);
  }, []);

  const handleUpdateUnitsPerCase = useCallback(
    async (codigo: string, uxb: number) => {
      const cleanCode = codigo.trim();
      const cleanUxb = Number.isFinite(uxb) && uxb > 0 ? Math.trunc(uxb) : 0;
      if (!cleanCode) return;

      const current = itemsRef.current;
      const matching = current.filter((item) => item.Código.trim() === cleanCode);
      const changed = matching.filter((item) => (item.unidadesPorBulto ?? 0) !== cleanUxb);
      if (changed.length === 0) return;

      const meta = sheetMetaRef.current;
      if (!meta) return;

      const sampleDesc = matching[0]?.Descripción ?? '';
      const targetTab = meta.articlesSheetTitle || meta.mainSheetTitle;

      try {
        await requestConfirmedSheetWrite(
          {
            title: 'Guardar Unidades por Bulto en Google Sheets',
            spreadsheetTitle: meta.spreadsheetTitle,
            sheetTabTitle: targetTab,
            summaryLines: [
              `Artículo: ${cleanCode}${sampleDesc ? ` — ${sampleDesc}` : ''}`,
              `Unidades por Bulto: ${cleanUxb > 0 ? `${cleanUxb.toLocaleString('es-AR')} u./bulto` : 'Sin configurar'}`,
              meta.articlesSheetTitle
                ? `Se actualizará directamente la pestaña "${meta.articlesSheetTitle}".`
                : `Se actualizarán ${changed.length} fila(s) en "${meta.mainSheetTitle}".`,
            ],
          },
          (token, liveMeta) =>
            syncSkuUxbToGoogleSheet(token, liveMeta, cleanCode, cleanUxb, sampleDesc, matching)
        );

        const next = current.map((item) =>
          item.Código.trim() === cleanCode ? { ...item, unidadesPorBulto: cleanUxb } : item
        );
        itemsRef.current = next;
        setItems(next);
        showNotice(
          'success',
          `Unidades por Bulto (${cleanUxb} u./bulto) guardadas en "${targetTab}" para el código ${cleanCode}.`
        );
      } catch (err: unknown) {
        if (isSheetWriteCancelled(err)) return;
        showNotice(
          'error',
          err instanceof Error
            ? err.message
            : 'No se pudo guardar Unidades por Bulto en Google Sheets.'
        );
      }
    },
    [requestConfirmedSheetWrite, showNotice]
  );

  const handleExportCsv = () => {
    if (itemsRef.current.length === 0) {
      showNotice('error', 'No hay registros para exportar.');
      return;
    }
    downloadCsvFile(itemsRef.current);
    showNotice(
      'success',
      `CSV de respaldo exportado con ${itemsRef.current.length.toLocaleString('es-AR')} registros.`
    );
  };

  const handleImportCsvSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setIsImporting(true);
    try {
      const result = await parseImportFile(file);

      if (result.mode === 'catalog') {
        if (result.catalog.size === 0) {
          showNotice(
            'error',
            'No se encontraron códigos con Unidades por Bulto o clasificación en el archivo.'
          );
          return;
        }
        const applied = applyArticleCatalogToInventory(itemsRef.current, result.catalog);
        if (applied.changedItems.length === 0) {
          showNotice(
            'success',
            `Catálogo leído (${result.catalog.size.toLocaleString('es-AR')} artículos), sin cambios pendientes.`
          );
          return;
        }
        await putInventoryItemsBatch(applied.changedItems);
        setItemsSynced(applied.items);
        showNotice(
          'success',
          `Hoja Artículos aplicada en Google Sheets: ${applied.matchedCodes.toLocaleString('es-AR')} códigos actualizados.`
        );
        return;
      }

      const parsed = result.items;
      if (parsed.length === 0) {
        showNotice('error', 'El archivo no contiene registros válidos.');
        return;
      }
      const { items: merged, preservedAlerts, preservedExpiries, preservedUxb } =
        mergePreservedAlertsAndExpiries(parsed, itemsRef.current);
      const saved = await replaceAllInventory(merged);
      setItemsSynced(saved);

      const preservedParts: string[] = [];
      if (preservedAlerts > 0) preservedParts.push(`${preservedAlerts} alertas`);
      if (preservedExpiries > 0) preservedParts.push(`${preservedExpiries} vencimientos`);
      if (preservedUxb > 0) preservedParts.push(`${preservedUxb} códigos con Unid./Bulto`);

      showNotice(
        'success',
        `Planilla actualizada: ${saved.length.toLocaleString('es-AR')} registros guardados en Google Sheets${
          preservedParts.length > 0 ? ` · Conservados: ${preservedParts.join(', ')}` : ''
        }.`
      );
    } catch (err: unknown) {
      if (isSheetWriteCancelled(err)) return;
      showNotice(
        'error',
        err instanceof Error ? err.message : 'No se pudo importar el archivo en Google Sheets.'
      );
    } finally {
      setIsImporting(false);
    }
  };

  const handleJumpToPosition = useCallback(
    (target: { ubicacion: string; posicion: string; codigo: string; recordId: string }) => {
      setJumpTarget(target);
      setActiveTab('posicion');
    },
    []
  );

  const handleSaveSchedule = useCallback(
    async (
      nextPlans: ScheduledReplenishment[],
      nextExternalRules: ExternalReplenisherRule[]
    ) => {
      setScheduledReplenishments(nextPlans);
      setExternalReplenisherRules(nextExternalRules);

      const meta = sheetMetaRef.current;
      if (meta) {
        saveLocalSchedule(meta.spreadsheetId, nextPlans, nextExternalRules);
        const token = getAccessToken();
        if (token) {
          try {
            await syncReplenishmentScheduleToGoogleSheet(
              token,
              meta,
              nextPlans,
              nextExternalRules
            );
          } catch (err: unknown) {
            if (isGoogleAuthExpiredError(err)) {
              handleAuthExpired(err instanceof Error ? err.message : undefined);
              return;
            }
            showNotice(
              'error',
              err instanceof Error
                ? `Guardado localmente, pero no se pudo sincronizar la hoja Reposicion_Programada: ${err.message}`
                : 'No se pudo sincronizar la agenda en Google Sheets.'
            );
          }
        }
      }
    },
    [handleAuthExpired, showNotice]
  );

  const handleLogLoweringAction = useCallback(
    async (
      entry: Omit<LoweringLogEntry, 'fecha' | 'hora' | 'usuario' | 'cuentaGoogle'>
    ) => {
      const meta = sheetMetaRef.current;
      const token = getAccessToken();
      if (!meta || !token) return;

      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const fecha = formatDateISO(now);
      const hora = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
      const usuario =
        authUser?.displayName?.trim() ||
        authUser?.email?.split('@')[0] ||
        'Operador';
      const cuentaGoogle = authUser?.email?.trim() || '';

      try {
        await appendLoweringLogToGoogleSheet(token, meta, {
          ...entry,
          fecha,
          hora,
          usuario,
          cuentaGoogle,
        });
        logUserActivity({
          modulo: 'Bajada en Altura',
          accion: entry.accion,
          ubicacion: entry.ubicacion,
          posicion: entry.posicion,
          codigo: entry.codigo,
          descripcion: entry.descripcion,
          cantidad: entry.cantidad,
          detalle: `${entry.turno} · ${entry.responsable} · ${entry.motivo}`,
        });
      } catch (err: unknown) {
        if (isGoogleAuthExpiredError(err)) {
          handleAuthExpired(err instanceof Error ? err.message : undefined);
          return;
        }
        throw err;
      }
    },
    [authUser, handleAuthExpired]
  );

  useEffect(() => {
    registerActivityLogSink(async (input) => {
      const meta = sheetMetaRef.current;
      const token = getAccessToken();
      if (!meta || !token) return;

      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const fecha = formatDateISO(now);
      const hora = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
      const usuario =
        authUser?.displayName?.trim() ||
        authUser?.email?.split('@')[0] ||
        'Operador';
      const cuentaGoogle = authUser?.email?.trim() || '';

      await appendActivityLogToGoogleSheet(token, meta, {
        fecha,
        hora,
        usuario,
        cuentaGoogle,
        modulo: input.modulo,
        accion: input.accion,
        ubicacion: input.ubicacion ?? '',
        posicion: input.posicion ?? '',
        codigo: input.codigo ?? '',
        descripcion: input.descripcion ?? '',
        cantidad: input.cantidad ?? '',
        detalle: input.detalle ?? '',
      });
    });

    return () => {
      registerActivityLogSink(null);
    };
  }, [authUser]);

  // Reloj liviano cada 60s para evaluar la hora de cierre diario (ej. 17:00) mientras la app está abierta
  useEffect(() => {
    const id = window.setInterval(() => setClockTick(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const currentUserInfo = useMemo(
    () =>
      authUser
        ? {
            name:
              authUser.displayName?.trim() ||
              authUser.email?.split('@')[0] ||
              'Operador',
            email: authUser.email?.trim() || '',
          }
        : null,
    [authUser]
  );

  const activeUserProfile = useMemo(
    () => findMatIaUserProfile(matIaUsers, authUser?.email),
    [matIaUsers, authUser?.email]
  );

  const pendingGroupedAlerts = useMemo(
    () =>
      groupLevel2AlertsByPosition(
        buildLevel2MuleroAlerts(
          items,
          scheduledReplenishments,
          externalReplenisherRules
        )
      ).filter((g) => !g.confirmada && !g.cancelada),
    [items, scheduledReplenishments, externalReplenisherRules]
  );

  const pendingLevel2AlertsCount = pendingGroupedAlerts.length;

  // Sincronizar si el cierre de hoy ya se completó en este dispositivo
  useEffect(() => {
    const meta = sheetMeta;
    const email = authUser?.email;
    if (!meta || !email) {
      setDailyCloseDoneToday(false);
      return;
    }
    const todayISO = formatDateISO(new Date(clockTick));
    setDailyCloseDoneToday(hasLocalDailyCloseDone(meta.spreadsheetId, email, todayISO));
  }, [sheetMeta, authUser?.email, clockTick]);

  const dailyClosePromptDue = useMemo(() => {
    if (!activeUserProfile?.horaCierre || dailyCloseDoneToday || isLocalPreview || !sheetMeta) {
      return false;
    }
    return isAfterCloseTime(activeUserProfile.horaCierre, new Date(clockTick));
  }, [activeUserProfile, dailyCloseDoneToday, isLocalPreview, sheetMeta, clockTick]);

  const handleDailyCloseCompleted = useCallback(() => {
    const meta = sheetMetaRef.current;
    const email = authUser?.email;
    if (meta && email) {
      markLocalDailyCloseDone(meta.spreadsheetId, email, formatDateISO());
    }
    setDailyCloseDoneToday(true);
  }, [authUser?.email]);

  const handleFetchMyDailyActivity = useCallback(async () => {
    const meta = sheetMetaRef.current;
    const token = getAccessToken();
    const email = authUser?.email?.trim();
    if (!meta || !token || !email) return null;

    const todayISO = formatDateISO();
    try {
      const summary = await fetchUserDailyActivityFromGoogleSheet(token, meta, email, todayISO);
      if (summary.alreadyClosedToday) {
        markLocalDailyCloseDone(meta.spreadsheetId, email, todayISO);
        setDailyCloseDoneToday(true);
      }
      return summary;
    } catch (err: unknown) {
      if (isGoogleAuthExpiredError(err)) {
        handleAuthExpired(err instanceof Error ? err.message : undefined);
        return null;
      }
      throw err;
    }
  }, [authUser?.email, handleAuthExpired]);

  const handleSaveDailyClose = useCallback(
    async (payload: {
      tareasAdicionales: string;
      observaciones: string;
    }): Promise<{ ok: boolean; entry?: DailyCloseEntry; error?: string }> => {
      const meta = sheetMetaRef.current;
      const token = getAccessToken();
      const email = authUser?.email?.trim() || '';
      if (!meta || !token || !email) {
        return {
          ok: false,
          error: 'Necesitás tener sesión activa conectada a Google Sheets para guardar el cierre diario.',
        };
      }

      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const fecha = formatDateISO(now);
      const hora = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
      const usuario =
        activeUserProfile?.nombre ||
        authUser?.displayName?.trim() ||
        email.split('@')[0] ||
        'Operador';
      const rolLabel = activeUserProfile
        ? getRoleDisplayLabel(activeUserProfile.rol)
        : 'Operador';

      try {
        const summary = await fetchUserDailyActivityFromGoogleSheet(token, meta, email, fecha);
        const { resumenSistema, pasillosPosiciones } = formatSummaryCompactText(summary);

        const entry: DailyCloseEntry = {
          fecha,
          hora,
          usuario,
          cuentaGoogle: email,
          rol: rolLabel,
          resumenSistema,
          pasillosPosiciones,
          tareasAdicionales: payload.tareasAdicionales.trim() || 'Sin tareas adicionales',
          observaciones: payload.observaciones.trim(),
        };

        await appendDailyCloseToGoogleSheet(token, meta, entry);
        markLocalDailyCloseDone(meta.spreadsheetId, email, fecha);
        setDailyCloseDoneToday(true);

        logUserActivity({
          modulo: 'Cierre Diario',
          accion: 'Cierre de jornada',
          descripcion: entry.tareasAdicionales,
          cantidad: summary.totalAcciones,
          detalle: `${entry.resumenSistema}${
            entry.observaciones ? ` · Obs: ${entry.observaciones}` : ''
          }`,
        });

        return { ok: true, entry };
      } catch (err: unknown) {
        if (isGoogleAuthExpiredError(err)) {
          handleAuthExpired(err instanceof Error ? err.message : undefined);
          return { ok: false, error: 'Tu sesión de Google venció. Renová el acceso para guardar el cierre.' };
        }
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'No se pudo guardar el cierre diario en Google Sheets.',
        };
      }
    },
    [activeUserProfile, authUser, handleAuthExpired]
  );

  // 1. Auth bootstrap loading screen (never flashes fake data)
  if (isCheckingAuth) {
    return (
      <div className="min-h-dvh bg-[#F5F5F7] flex items-center justify-center p-6">
        <div className="bg-white rounded-[22px] border border-black/[0.07] px-8 py-7 text-center space-y-3 apple-card-shadow">
          <div className="w-9 h-9 border-[3px] border-[#0071E3] border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-sm font-semibold text-[#1D1D1F]">Verificando sesión de Google...</p>
        </div>
      </div>
    );
  }

  // 2. Signed-out gate -> Apple-styled Google Sign-In screen
  if (needsAuth) {
    return (
      <GoogleConnectScreen
        isSigningIn={isSigningIn}
        isLoadingDemo={isLoadingDemo}
        noticeMessage={authNotice}
        userEmail={authUser?.email}
        isDarkMode={isDarkMode}
        onToggleDarkMode={toggleDarkMode}
        onSignIn={() => void handleGoogleSignIn()}
        onEnterLocalPreview={() => void handleEnterLocalPreview()}
      />
    );
  }

  const activeAlertsCount = items.reduce((acc, i) => acc + (i.alertaActiva ? 1 : 0), 0);

  const tabs: Array<{
    id: ActiveTab;
    label: string;
    shortLabel: string;
    icon: React.ReactNode;
    alertCount?: number;
  }> = [
    {
      id: 'buscador',
      label: 'Stock',
      shortLabel: 'Stock',
      icon: <Search className="w-4 h-4 sm:w-[18px] sm:h-[18px]" />,
    },
    {
      id: 'reposicion',
      label: 'Reposición',
      shortLabel: 'Repos.',
      icon: <PackageCheck className="w-4 h-4 sm:w-[18px] sm:h-[18px]" />,
    },
    {
      id: 'posicion',
      label: 'Posición',
      shortLabel: 'Posición',
      icon: <ScanBarcode className="w-4 h-4 sm:w-[18px] sm:h-[18px]" />,
    },
    {
      id: 'ubicar',
      label: 'Ingresar Excel',
      shortLabel: 'Ingresar',
      icon: <FileSpreadsheet className="w-4 h-4 sm:w-[18px] sm:h-[18px]" />,
    },
    {
      id: 'control',
      label: 'Control',
      shortLabel: 'Control',
      icon: <LayoutDashboard className="w-4 h-4 sm:w-[18px] sm:h-[18px]" />,
      alertCount: activeAlertsCount + pendingLevel2AlertsCount,
    },
  ];

  return (
    <div className="min-h-dvh flex flex-col bg-[#F5F5F7] text-[#1D1D1F]">
      {/* Hidden CSV / Excel import input */}
      <input
        ref={importFileRef}
        type="file"
        accept=".csv,.xlsx,.xls,.7,.txt,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
        onChange={handleImportCsvSelected}
        className="hidden"
      />

      {/* Apple Frosted Top Navigation Bar */}
      <header className="sticky top-0 z-30 h-[56px] sm:h-[60px] apple-glass text-[#1D1D1F] border-b border-black/[0.08] shrink-0">
        <div className="max-w-7xl mx-auto h-full px-3 sm:px-5 flex items-center justify-between gap-2 sm:gap-3">
          {/* Left: Brand & Connected Sheet */}
          <div className="flex items-center gap-2.5 min-w-0 shrink">
            <img
              src="/logo.png"
              alt="MAT IA · SGA - Gestión de Almacén"
              className="w-9 h-9 rounded-[9px] object-contain shrink-0 shadow-xs"
            />
            <div className="min-w-0">
              <h1 className="text-sm sm:text-[15px] font-semibold tracking-[-0.02em] leading-none truncate text-[#1D1D1F]">
                SGA - Gestión de Almacén
              </h1>
              <div
                className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[#6E6E73] font-medium max-w-[165px] sm:max-w-[220px] truncate"
                title="Planilla fija conectada: Picking_Altura_2.7"
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    isLocalPreview ? 'bg-[#0071E3]' : 'bg-[#34C759]'
                  }`}
                />
                <span className="truncate">
                  {sheetMeta ? sheetMeta.spreadsheetTitle : 'Picking_Altura_2.7'}
                </span>
              </div>
            </div>
          </div>

          {/* Center: Apple Segmented Control Navigation */}
          <nav className="hidden md:flex items-center gap-0.5 bg-black/[0.05] p-1 rounded-xl border border-black/[0.05]">
            {tabs.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`min-h-[34px] px-2.5 lg:px-3 rounded-[9px] text-[12.5px] flex items-center gap-1.5 transition-all whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-white text-[#0071E3] font-semibold shadow-[0_1px_3px_rgba(0,0,0,0.1),0_1px_1px_rgba(0,0,0,0.05)]'
                      : 'text-[#6E6E73] font-medium hover:text-[#1D1D1F]'
                  }`}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.alertCount !== undefined && tab.alertCount > 0 && (
                    <span
                      className={`px-1.5 py-0.5 rounded-full font-mono text-[10.5px] font-bold leading-none tabular-nums ${
                        active
                          ? 'bg-[#FF3B30] text-white'
                          : 'bg-[#FF3B30]/12 text-[#D70015]'
                      }`}
                    >
                      {tab.alertCount}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Right: Sync / Import / Backup CSV / Logout */}
          <div className="flex items-center gap-1.5 shrink-0">
            {isLocalPreview ? (
              <button
                type="button"
                disabled={isSigningIn}
                onClick={() => void handleGoogleSignIn()}
                className="min-h-[34px] px-3 rounded-[10px] bg-[#0071E3] hover:bg-[#0077ED] text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 shadow-xs disabled:opacity-40 transition-colors"
                title="Conectar con Google Sheets en vivo"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSigningIn ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Conectar Sheets</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={isSyncing || isLoadingSheet || !sheetMeta}
                onClick={() => sheetMeta && void loadSelectedSpreadsheet(sheetMeta.spreadsheetId)}
                className="min-h-[34px] px-3 rounded-[10px] bg-[#0071E3] hover:bg-[#0077ED] text-white text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 shadow-xs disabled:opacity-40 transition-colors"
                title="Sincronizar ahora desde Google Sheets"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                <span className="hidden xl:inline">{isSyncing ? 'Sincronizando...' : 'Sincronizar'}</span>
              </button>
            )}

            <button
              type="button"
              disabled={isImporting || isLoadingSheet || !sheetMeta}
              onClick={() => importFileRef.current?.click()}
              className="hidden sm:flex min-h-[34px] px-2.5 rounded-[10px] bg-white hover:bg-[#F5F5F7] text-[#1D1D1F] border border-black/[0.1] text-xs font-medium items-center gap-1.5 whitespace-nowrap shrink-0 shadow-2xs disabled:opacity-40 transition-colors"
              title="Importar archivo Excel o CSV"
            >
              <Upload className="w-3.5 h-3.5 text-[#6E6E73]" />
              <span className="hidden lg:inline">Importar</span>
            </button>

            <button
              type="button"
              disabled={isLoadingSheet || items.length === 0}
              onClick={handleExportCsv}
              className="min-h-[34px] px-2.5 rounded-[10px] bg-white hover:bg-[#F5F5F7] text-[#1D1D1F] border border-black/[0.1] text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0 shadow-2xs disabled:opacity-40 transition-colors"
              title="Descargar copia CSV de respaldo"
            >
              <Download className="w-3.5 h-3.5 text-[#0071E3]" />
              <span className="hidden lg:inline">CSV</span>
            </button>

            <button
              type="button"
              onClick={toggleDarkMode}
              className="min-h-[34px] min-w-[34px] px-2 rounded-[10px] bg-white hover:bg-[#F5F5F7] text-[#1D1D1F] border border-black/[0.1] text-xs font-medium flex items-center justify-center whitespace-nowrap shrink-0 shadow-2xs transition-colors"
              title={isDarkMode ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
              aria-label={isDarkMode ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
            >
              {isDarkMode ? (
                <Sun className="w-3.5 h-3.5 text-[#FFD070]" />
              ) : (
                <Moon className="w-3.5 h-3.5 text-[#6E6E73]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => void handleLogout()}
              className="min-h-[34px] px-2.5 rounded-[10px] bg-black/[0.04] hover:bg-[#FF3B30]/12 hover:text-[#D70015] text-[#6E6E73] text-xs font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors"
              title={authUser?.email ? `Cerrar sesión (${authUser.email})` : 'Salir'}
              aria-label="Cerrar sesión"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* Non-destructive 1-tap token renewal banner (when 60-min OAuth token expires) */}
      {needsTokenRenewal && !isLocalPreview && (
        <div className="max-w-7xl mx-auto w-full px-3 sm:px-5 pt-3">
          <div className="px-4 py-3 rounded-2xl border border-[#FFDBA3] bg-[#FFF9EF] text-[#592D00] text-xs sm:text-sm font-medium flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 shadow-2xs">
            <div className="flex items-start sm:items-center gap-2.5 min-w-0">
              <AlertTriangle className="w-4 h-4 text-[#C96A00] shrink-0 mt-0.5 sm:mt-0" />
              <span>
                El permiso temporal de 1 hora para escribir en Google Sheets venció. Tu pantalla sigue intacta: renovalo en un toque.
              </span>
            </div>
            <button
              type="button"
              disabled={isSigningIn}
              onClick={() => void handleGoogleSignIn(authUser?.email ?? undefined)}
              className="min-h-[34px] px-3.5 rounded-xl bg-[#0071E3] hover:bg-[#0077ED] text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isSigningIn ? 'animate-spin' : ''}`} />
              <span>{isSigningIn ? 'Renovando...' : 'Renovar acceso'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Non-intrusive notification banner */}
      {notice && (
        <div className="max-w-7xl mx-auto w-full px-3 sm:px-5 pt-3">
          <div
            className={`px-3.5 py-2.5 rounded-xl border text-xs sm:text-sm font-semibold flex items-center justify-between gap-2 ${
              notice.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                : 'bg-red-50 border-red-200 text-red-950'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {notice.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              )}
              <span className="truncate">{notice.text}</span>
            </div>
            <button
              type="button"
              onClick={() => setNotice(null)}
              className="p-1 rounded hover:bg-black/5 shrink-0"
              aria-label="Cerrar aviso"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <main className="flex-1 w-full px-2.5 sm:px-5 pt-3 pb-20 md:pb-6">
        {isLoadingSheet ? (
          <div className="max-w-md mx-auto mt-16 bg-white rounded-2xl border border-slate-200 p-8 text-center space-y-3">
            <div className="w-10 h-10 border-3 border-emerald-600 border-t-transparent rounded-full animate-spin mx-auto" />
            <h2 className="text-base font-bold text-slate-900">
              Leyendo planilla desde Google Drive...
            </h2>
            <p className="text-xs text-slate-500">
              Cargando posiciones de stock y hoja Artículos con Unidades por Bulto.
            </p>
          </div>
        ) : sheetError && !sheetMeta ? (
          <div className="max-w-md mx-auto mt-16 bg-white rounded-2xl border border-red-200 p-6 text-center space-y-3">
            <AlertTriangle className="w-10 h-10 text-red-600 mx-auto" />
            <h2 className="text-base font-bold text-slate-900">
              No se pudo conectar con Picking_Altura_2.7
            </h2>
            <p className="text-sm text-slate-600">{sheetError}</p>
            <div className="flex flex-col sm:flex-row gap-2 justify-center pt-1">
              <button
                type="button"
                onClick={() => {
                  const token = getAccessToken();
                  if (token) void loadSelectedSpreadsheet(PROJECT_SPREADSHEET_ID, token);
                  else handleAuthExpired();
                }}
                className="min-h-[44px] px-5 rounded-xl bg-[#0071E3] hover:bg-[#0077ED] text-white text-sm font-semibold"
              >
                Reintentar conexión
              </button>
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="min-h-[44px] px-5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 text-sm font-semibold"
              >
                Volver al inicio
              </button>
            </div>
          </div>
        ) : !sheetMeta ? (
          <div className="max-w-md mx-auto mt-16 bg-white rounded-2xl border border-slate-200 p-7 text-center space-y-4">
            <FileSpreadsheet className="w-10 h-10 text-[#0071E3] mx-auto" />
            <div className="space-y-1">
              <h2 className="text-base font-bold text-slate-900">
                Conectando con Picking_Altura_2.7
              </h2>
              <p className="text-xs text-slate-600">
                Tocá el botón para cargar tu planilla vinculada directamente.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                const token = getAccessToken();
                if (token) void loadSelectedSpreadsheet(PROJECT_SPREADSHEET_ID, token);
                else handleAuthExpired();
              }}
              className="min-h-[44px] px-5 rounded-xl bg-[#0071E3] hover:bg-[#0077ED] text-white text-sm font-semibold"
            >
              Cargar Picking_Altura_2.7
            </button>
          </div>
        ) : (
          <>
            {activeTab === 'posicion' && (
              <PositionControlTab
                items={items}
                positionCatalog={positionCatalog}
                articleCatalog={articleCatalog}
                onUpsertItem={handleUpsertItem}
                onUpsertItemsBatch={handleUpsertItemsBatch}
                onUpdateUnitsPerCase={handleUpdateUnitsPerCase}
                initialTarget={jumpTarget}
                onClearInitialTarget={() => setJumpTarget(null)}
              />
            )}

            <div className={activeTab === 'ubicar' ? 'block' : 'hidden'}>
              <PutawayExcelTab
                items={items}
                positionCatalog={positionCatalog}
                articleCatalog={articleCatalog}
                onUpsertItem={handleUpsertItem}
                onUpdateUnitsPerCase={handleUpdateUnitsPerCase}
                onJumpToPosition={handleJumpToPosition}
              />
            </div>

            <div className={activeTab === 'reposicion' ? 'block' : 'hidden'}>
              <ReplenishmentTab
                items={items}
                articleCatalog={articleCatalog}
                scheduledReplenishments={scheduledReplenishments}
                externalReplenisherRules={externalReplenisherRules}
                onSaveSchedule={handleSaveSchedule}
                onUpsertItem={handleUpsertItem}
                onUpdateUnitsPerCase={handleUpdateUnitsPerCase}
                onJumpToPosition={handleJumpToPosition}
                onOpenControlLevel2={() => setActiveTab('control')}
                onTriggerImportBase={() => importFileRef.current?.click()}
              />
            </div>

            {activeTab === 'buscador' && (
              <StockSearchTab
                items={items}
                articleCatalog={articleCatalog}
                onUpsertItem={handleUpsertItem}
                onUpdateUnitsPerCase={handleUpdateUnitsPerCase}
                onJumpToPosition={handleJumpToPosition}
              />
            )}

            <div className={activeTab === 'control' ? 'block' : 'hidden'}>
              <ControlPanelTab
                items={items}
                positionCatalog={positionCatalog}
                scheduledReplenishments={scheduledReplenishments}
                externalReplenisherRules={externalReplenisherRules}
                onSaveSchedule={handleSaveSchedule}
                onLogLoweringAction={handleLogLoweringAction}
                currentUser={
                  authUser
                    ? {
                        name:
                          authUser.displayName?.trim() ||
                          authUser.email?.split('@')[0] ||
                          'Operador',
                        email: authUser.email?.trim() || '',
                      }
                    : null
                }
                onUpsertItem={handleUpsertItem}
                onJumpToPosition={handleJumpToPosition}
              />
            </div>
          </>
        )}
      </main>

      {/* Floating Mat IA Chat Drawer + Bubble (available over any tab) */}
      {sheetMeta && (
        <>
          <div
            className={`${
              isAgentOpen ? 'flex' : 'hidden'
            } fixed bottom-36 md:bottom-24 right-3 md:right-6 left-3 sm:left-auto sm:w-[430px] h-[68dvh] max-h-[620px] z-40 rounded-2xl shadow-2xl border border-slate-200 bg-white overflow-hidden flex-col`}
            role="dialog"
            aria-label="Chat de Mat IA"
          >
            <AgentChatTab
              getItems={getItems}
              getPositionCatalog={getPositionCatalog}
              getArticleCatalog={getArticleCatalog}
              getScheduledReplenishments={getScheduledReplenishments}
              getExternalReplenisherRules={getExternalReplenisherRules}
              currentUser={currentUserInfo}
              userProfile={activeUserProfile}
              pendingGroupedAlerts={pendingGroupedAlerts}
              fetchMyDailyActivity={handleFetchMyDailyActivity}
              onSaveDailyClose={handleSaveDailyClose}
              dailyClosePromptDue={dailyClosePromptDue}
              isDrawerOpen={isAgentOpen}
              onDailyCloseCompleted={handleDailyCloseCompleted}
              onUpsertItem={handleUpsertItem}
              onUpsertItemsBatch={handleUpsertItemsBatch}
              totalItemsCount={items.length}
              compactDrawer
              onClose={() => setIsAgentOpen(false)}
            />
          </div>

          <button
            type="button"
            onClick={() => setIsAgentOpen((prev) => !prev)}
            className={`fixed bottom-20 md:bottom-6 right-4 md:right-6 z-40 h-12 px-4 rounded-full shadow-lg border transition-all flex items-center gap-2 font-semibold text-xs sm:text-sm active:scale-[0.97] ${
              isAgentOpen
                ? 'bg-[#1D1D1F] hover:bg-[#2C2C2E] text-white border-black/15'
                : dailyClosePromptDue
                ? 'bg-[#FF9500] hover:bg-[#E68600] text-white border-white/25'
                : 'bg-[#0071E3] hover:bg-[#0077ED] text-white border-white/20'
            }`}
            title={
              isAgentOpen
                ? 'Cerrar Mat IA'
                : dailyClosePromptDue
                ? 'Abrir Mat IA para tu cierre del día'
                : 'Abrir Mat IA'
            }
            aria-label={
              isAgentOpen
                ? 'Cerrar Mat IA'
                : dailyClosePromptDue
                ? 'Abrir Mat IA para tu cierre del día'
                : 'Abrir Mat IA'
            }
          >
            {isAgentOpen ? (
              <>
                <X className="w-4.5 h-4.5 shrink-0" />
                <span>Cerrar Mat IA</span>
              </>
            ) : (
              <>
                <img
                  src="/logo.png"
                  alt="Mat IA"
                  className="w-7 h-7 rounded-[7px] object-contain shrink-0"
                />
                <span>{dailyClosePromptDue ? 'Mat IA · Cierre del día' : 'Mat IA'}</span>
                {dailyClosePromptDue && (
                  <span className="w-2 h-2 rounded-full bg-white animate-pulse shrink-0" />
                )}
              </>
            )}
          </button>
        </>
      )}

      {/* Mobile Fixed iOS Frosted Tab Bar */}
      <nav
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 apple-glass border-t border-black/[0.08] pb-safe"
        aria-label="Navegación principal"
      >
        <div className="grid grid-cols-5 h-16">
          {tabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`flex flex-col items-center justify-center gap-1 transition-colors relative ${
                  active ? 'text-[#0071E3]' : 'text-[#86868B] hover:text-[#1D1D1F]'
                }`}
              >
                <div className="relative">
                  {tab.icon}
                  {tab.alertCount !== undefined && tab.alertCount > 0 && (
                    <span className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full bg-[#FF3B30] text-white font-mono text-[10px] font-bold leading-4 text-center tabular-nums">
                      {tab.alertCount > 99 ? '99+' : tab.alertCount}
                    </span>
                  )}
                </div>
                <span className="text-[10px] font-semibold tracking-tight leading-none truncate max-w-full px-0.5">
                  {tab.shortLabel}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Explicit Confirmation Modal before EVERY Google Sheets write */}
      <SheetWriteConfirmModal
        request={pendingConfirm?.payload ?? null}
        isExecuting={isExecutingWrite}
        onCancel={() => pendingConfirm?.cancel()}
        onConfirm={() => void pendingConfirm?.execute()}
      />
    </div>
  );
}
