import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  Boxes,
  CheckCircle2,
  ClipboardCheck,
  Compass,
  LayoutGrid,
  Menu,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
} from 'lucide-react';
import type {
  BajadaLogEntry,
  ExternalReplenisherRule,
  InventoryItem,
  PositionCatalogSlot,
  ScheduledReplenishment,
  SheetSyncState,
} from './types';
import {
  type ArticleCatalogEntry,
  type CompactArticleTuple,
  hydrateArticleCatalog,
} from './utils/csv';
import {
  configureLiveSheetWriter,
  generateRecordId,
  hydrateLocalItemsCache,
  kvGet,
  putInventoryItem,
  recordBajadaLogEntry,
  registerSheetWriteConfirmer,
  saveFullStateSnapshot,
} from './utils/db';
import {
  DEFAULT_SPREADSHEET_ID,
  DEFAULT_SPREADSHEET_NAME,
  fetchWorkbookViaOAuth,
  fetchWorkbookViaVercelApi,
} from './utils/googleSheets';
import { buildAisleAuditReport } from './utils/aisleAudit';
import {
  buildLevel2MuleroAlerts,
  type Level2MuleroAlert,
} from './utils/replenishmentSchedule';
import { executeAgentTool, type InventoryRuntimeContext } from './utils/agentTools';
import { formatDateISO, formatTimestamp } from './utils/fifo';
import { getNivelDisplayInfo } from './utils/warehouseRules';

import { OverviewView } from './components/OverviewView';
import { PickingView } from './components/PickingView';
import { PutawayView } from './components/PutawayView';
import { AuditView } from './components/AuditView';
import { ReplenishmentView } from './components/ReplenishmentView';
import { AlertsView } from './components/AlertsView';
import { AgentView } from './components/AgentView';
import {
  MovementModal,
  type MovementModalMode,
  SheetConfirmModal,
  SheetsConfigModal,
} from './components/Modals';

type NavTab =
  | 'overview'
  | 'picking'
  | 'putaway'
  | 'audit'
  | 'replenishment'
  | 'alerts'
  | 'agent';

interface SeedPayload {
  spreadsheetId: string;
  spreadsheetName: string;
  exportedAt: string;
  items: InventoryItem[];
  positions: PositionCatalogSlot[];
  articles: CompactArticleTuple[];
  scheduledReplenishments: ScheduledReplenishment[];
  externalReplenisherRules: ExternalReplenisherRule[];
  bajadasLog: BajadaLogEntry[];
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (resp: { access_token?: string; error?: string }) => void;
          }) => { requestAccessToken: () => void };
        };
      };
    };
  }
}

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('picking_altura_theme');
    return saved === 'dark' ? 'dark' : 'light';
  });

  // Core data state
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<InventoryItem[]>([]);
  const [positions, setPositions] = useState<PositionCatalogSlot[]>([]);
  const [articleCatalog, setArticleCatalog] = useState<Map<string, ArticleCatalogEntry>>(
    () => new Map()
  );
  const [scheduledReplenishments, setScheduledReplenishments] = useState<
    ScheduledReplenishment[]
  >([]);
  const [externalRules, setExternalRules] = useState<ExternalReplenisherRule[]>([]);
  const [bajadasLog, setBajadasLog] = useState<BajadaLogEntry[]>([]);

  // Navigation / search state
  const [globalSearch, setGlobalSearch] = useState('');
  const [aisleDrilldown, setAisleDrilldown] = useState('TODAS');
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Google Sheets sync state
  const [googleClientId, setGoogleClientId] = useState(
    () =>
      localStorage.getItem('picking_google_client_id') ||
      import.meta.env.VITE_GOOGLE_CLIENT_ID ||
      ''
  );
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<SheetSyncState>({
    spreadsheetId: DEFAULT_SPREADSHEET_ID,
    spreadsheetName: DEFAULT_SPREADSHEET_NAME,
    mode: 'snapshot',
    connected: true,
    syncing: false,
    lastSyncedAt: null,
    error: null,
    user: null,
    confirmBeforeSheetWrite: true,
  });

  // Modals & notifications
  const [movementModal, setMovementModal] = useState<{
    mode: MovementModalMode;
    item?: InventoryItem;
  } | null>(null);
  const [showSheetsModal, setShowSheetsModal] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<{
    summary: string;
    resolve: (approved: boolean) => void;
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
    }, 3600);
  }, []);

  // Theme effect
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('picking_altura_theme', theme);
  }, [theme]);

  // ⌘K shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Register Sheet write confirmation prompt
  useEffect(() => {
    registerSheetWriteConfirmer(
      (summary) =>
        new Promise<boolean>((resolve) => {
          setPendingConfirm({ summary, resolve });
        })
    );
    return () => registerSheetWriteConfirmer(null);
  }, []);

  // Keep db writer config synchronized
  useEffect(() => {
    configureLiveSheetWriter({
      mode: syncState.mode,
      spreadsheetId: syncState.spreadsheetId,
      accessToken,
      confirmBeforeWrite: syncState.confirmBeforeSheetWrite,
    });
  }, [syncState.mode, syncState.spreadsheetId, syncState.confirmBeforeSheetWrite, accessToken]);

  // Initial data load: 1) Try Vercel live /api/sheets, 2) IndexedDB cache, 3) Embedded Picking_Altura_2.7 snapshot
  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      try {
        // Try live Vercel API first (if configured with Service Account on Vercel)
        const liveVercel = await fetchWorkbookViaVercelApi(DEFAULT_SPREADSHEET_ID);
        if (!cancelled && liveVercel && liveVercel.items.length > 0) {
          setItems(liveVercel.items);
          setPositions(liveVercel.positions);
          setArticleCatalog(liveVercel.articleCatalog);
          setScheduledReplenishments(liveVercel.scheduledReplenishments);
          setExternalRules(liveVercel.externalReplenisherRules);
          setBajadasLog(liveVercel.bajadasLog);
          hydrateLocalItemsCache(liveVercel.items);
          setSyncState((prev) => ({
            ...prev,
            mode: 'vercel-api',
            connected: true,
            lastSyncedAt: formatTimestamp(),
          }));
          setLoading(false);
          return;
        }

        // Load Picking_Altura_2.7 seed JSON
        const res = await fetch('/data/picking-seed.json');
        const seed: SeedPayload = await res.json();
        if (cancelled) return;

        // Check if user already has persisted edits in IndexedDB
        const cachedItems = await kvGet<InventoryItem[]>('items');
        const cachedSched = await kvGet<ScheduledReplenishment[]>('scheduledReplenishments');
        const cachedLog = await kvGet<BajadaLogEntry[]>('bajadasLog');

        const activeItems = cachedItems && cachedItems.length > 0 ? cachedItems : seed.items;
        setItems(activeItems);
        setPositions(seed.positions);
        setArticleCatalog(hydrateArticleCatalog(seed.articles));
        setScheduledReplenishments(cachedSched ?? seed.scheduledReplenishments);
        setExternalRules(seed.externalReplenisherRules);
        setBajadasLog(cachedLog ?? seed.bajadasLog);
        hydrateLocalItemsCache(activeItems);

        setSyncState((prev) => ({
          ...prev,
          spreadsheetId: seed.spreadsheetId || DEFAULT_SPREADSHEET_ID,
          spreadsheetName: seed.spreadsheetName || DEFAULT_SPREADSHEET_NAME,
          lastSyncedAt: seed.exportedAt ? seed.exportedAt.slice(0, 16).replace('T', ' ') : null,
        }));
      } catch (err) {
        console.error('Error cargando datos iniciales:', err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  // Upsert helpers
  const handleUpsertItem = useCallback((updated: InventoryItem) => {
    setItems((prev) => {
      const idx = prev.findIndex((i) => i.id === updated.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = updated;
        return next;
      }
      return [updated, ...prev];
    });
  }, []);

  const handleUpsertItemsBatch = useCallback((batch: InventoryItem[]) => {
    const map = new Map(batch.map((b) => [b.id, b]));
    setItems((prev) => {
      const updated = prev.map((item) => map.get(item.id) ?? item);
      for (const b of batch) {
        if (!prev.some((p) => p.id === b.id)) {
          updated.unshift(b);
        }
      }
      return updated;
    });
  }, []);

  // Sync with Google Sheets
  const handleSyncNow = useCallback(async () => {
    setSyncState((prev) => ({ ...prev, syncing: true, error: null }));
    try {
      if (syncState.mode === 'google-oauth' && accessToken) {
        const data = await fetchWorkbookViaOAuth(syncState.spreadsheetId, accessToken);
        setItems(data.items);
        setPositions(data.positions);
        setArticleCatalog(data.articleCatalog);
        setScheduledReplenishments(data.scheduledReplenishments);
        setExternalRules(data.externalReplenisherRules);
        setBajadasLog(data.bajadasLog);
        await saveFullStateSnapshot({
          items: data.items,
          positions: data.positions,
          scheduledReplenishments: data.scheduledReplenishments,
          externalReplenisherRules: data.externalReplenisherRules,
          bajadasLog: data.bajadasLog,
        });
        setSyncState((prev) => ({ ...prev, syncing: false, lastSyncedAt: formatTimestamp() }));
        showToast('Planilla Picking_Altura_2.7 sincronizada en vivo desde Google Sheets.');
        return;
      }

      const liveVercel = await fetchWorkbookViaVercelApi(syncState.spreadsheetId);
      if (liveVercel && liveVercel.items.length > 0) {
        setItems(liveVercel.items);
        setPositions(liveVercel.positions);
        setArticleCatalog(liveVercel.articleCatalog);
        setScheduledReplenishments(liveVercel.scheduledReplenishments);
        setExternalRules(liveVercel.externalReplenisherRules);
        setBajadasLog(liveVercel.bajadasLog);
        await saveFullStateSnapshot({
          items: liveVercel.items,
          positions: liveVercel.positions,
          scheduledReplenishments: liveVercel.scheduledReplenishments,
          externalReplenisherRules: liveVercel.externalReplenisherRules,
          bajadasLog: liveVercel.bajadasLog,
        });
        setSyncState((prev) => ({
          ...prev,
          mode: 'vercel-api',
          syncing: false,
          lastSyncedAt: formatTimestamp(),
        }));
        showToast('Sincronizado con Google Sheets vía Vercel API.');
        return;
      }

      setSyncState((prev) => ({ ...prev, syncing: false }));
      showToast(
        'Usando snapshot local de Picking_Altura_2.7. Conectá Google OAuth o configurá /api/sheets en Vercel para sync en vivo.'
      );
    } catch (err) {
      setSyncState((prev) => ({
        ...prev,
        syncing: false,
        error: err instanceof Error ? err.message : 'Error al sincronizar.',
      }));
    }
  }, [syncState.mode, syncState.spreadsheetId, accessToken, showToast]);

  // Google OAuth Sign-In (GIS)
  const handleConnectOAuth = useCallback(() => {
    const cid = googleClientId.trim();
    if (!cid) return;
    localStorage.setItem('picking_google_client_id', cid);

    if (!window.google?.accounts?.oauth2) {
      setSyncState((prev) => ({
        ...prev,
        error: 'Google Identity Services aún está cargando. Intentá nuevamente en unos segundos.',
      }));
      return;
    }

    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: cid,
      scope:
        'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email',
      callback: async (resp) => {
        if (resp.error || !resp.access_token) {
          setSyncState((prev) => ({
            ...prev,
            error: `No se pudo autenticar con Google: ${resp.error || 'cancelado'}`,
          }));
          return;
        }
        const token = resp.access_token;
        setAccessToken(token);
        try {
          const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${token}` },
          });
          const profile = userRes.ok ? await userRes.json() : null;
          const data = await fetchWorkbookViaOAuth(syncState.spreadsheetId, token);
          setItems(data.items);
          setPositions(data.positions);
          setArticleCatalog(data.articleCatalog);
          setScheduledReplenishments(data.scheduledReplenishments);
          setExternalRules(data.externalReplenisherRules);
          setBajadasLog(data.bajadasLog);
          await saveFullStateSnapshot({
            items: data.items,
            positions: data.positions,
            scheduledReplenishments: data.scheduledReplenishments,
            externalReplenisherRules: data.externalReplenisherRules,
            bajadasLog: data.bajadasLog,
          });
          setSyncState((prev) => ({
            ...prev,
            mode: 'google-oauth',
            connected: true,
            error: null,
            lastSyncedAt: formatTimestamp(),
            user: profile
              ? { name: profile.name, email: profile.email, picture: profile.picture }
              : null,
          }));
          showToast('Conectado en vivo con Google Sheets (Picking_Altura_2.7).');
        } catch (err) {
          setSyncState((prev) => ({
            ...prev,
            error: err instanceof Error ? err.message : 'Error al leer la planilla.',
          }));
        }
      },
    });
    client.requestAccessToken();
  }, [googleClientId, syncState.spreadsheetId, showToast]);

  // Derived analytics (memoized for 60fps across 4,766 rows)
  const audit = useMemo(() => buildAisleAuditReport(items, positions), [items, positions]);
  const loweringAlerts = useMemo(
    () => buildLevel2MuleroAlerts(items, scheduledReplenishments, externalRules),
    [items, scheduledReplenishments, externalRules]
  );

  const pendingLoweringsCount = useMemo(
    () => loweringAlerts.filter((a) => !a.confirmada && !a.cancelada).length,
    [loweringAlerts]
  );
  const activeAlertsCount = useMemo(
    () => items.filter((i) => i.alertaActiva).length,
    [items]
  );

  // Runtime context for executeAgentTool (shared across AgentView, Modals, PutawayView)
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const runtimeContext = useMemo<InventoryRuntimeContext>(
    () => ({
      getItems: () => itemsRef.current,
      getPositionCatalog: () => positions,
      getArticleCatalog: () => articleCatalog,
      getScheduledReplenishments: () => scheduledReplenishments,
      getExternalReplenisherRules: () => externalRules,
      onUpsertItem: handleUpsertItem,
      onUpsertItemsBatch: handleUpsertItemsBatch,
    }),
    [
      positions,
      articleCatalog,
      scheduledReplenishments,
      externalRules,
      handleUpsertItem,
      handleUpsertItemsBatch,
    ]
  );

  // Handlers
  const handleNavigate = (tab: string, aisleFilter?: string) => {
    setActiveTab(tab as NavTab);
    if (aisleFilter) setAisleDrilldown(aisleFilter);
    setSidebarOpen(false);
    window.scrollTo({ top: 0, behavior: 'instant' });
  };

  const handleConfirmPutaway = async (params: {
    ubicacion: string;
    posicion: string;
    codigo: string;
    descripcion: string;
    cantidad: number;
    fechaVencimiento: string;
  }) => {
    const { summaryLabel, result } = await executeAgentTool(
      'registrar_movimiento_stock',
      {
        tipo: 'ingreso',
        ubicacion: params.ubicacion,
        posicion: params.posicion,
        codigo: params.codigo,
        descripcion: params.descripcion,
        cantidad: params.cantidad,
        fecha_vencimiento: params.fechaVencimiento,
      },
      runtimeContext
    );
    if (result.ok) {
      showToast(summaryLabel);
    } else {
      showToast(String(result.error || 'No se pudo registrar el ingreso.'));
    }
  };

  const handleResolveAlert = async (item: InventoryItem) => {
    const updated: InventoryItem = {
      ...item,
      alertaActiva: false,
      'Última Actualizacion': formatTimestamp(),
    };
    try {
      await putInventoryItem(updated);
      handleUpsertItem(updated);
      showToast(`Alerta marcada como revisada en ${item.Ubicación} · ${item.Posicion}.`);
    } catch {
      showToast('Operación cancelada.');
    }
  };

  const handleBajadaAction = async (
    alert: Level2MuleroAlert,
    action: 'BAJADO' | 'CANCELADO'
  ) => {
    const nowTs = formatTimestamp();
    const logEntry: BajadaLogEntry = {
      fecha: nowTs.slice(0, 10),
      hora: nowTs.slice(11, 19),
      accion: action,
      usuario: syncState.user?.name || 'Operador Local',
      cuentaGoogle: syncState.user?.email || 'matiasemanuelcastroejea@gmail.com',
      ubicacion: alert.item.Ubicación,
      posicion: alert.item.Posicion,
      nivel: getNivelDisplayInfo(alert.nivel, alert.item.Posicion).label,
      codigo: alert.item.Código,
      descripcion: alert.item.Descripción,
      cantidad: alert.item['Stock Actual'],
      fechaProgramada: alert.fechaProgramada,
      turno: alert.turno,
      tipoRepositor: alert.tipoRepositor,
      responsable: alert.responsable,
      motivo: alert.motivoBajada,
    };

    const nextScheduled = scheduledReplenishments.map((s) => {
      if (s.id !== alert.scheduleId) return s;
      return {
        ...s,
        bajadasConfirmadas:
          action === 'BAJADO'
            ? Array.from(new Set([...s.bajadasConfirmadas, alert.item.id]))
            : s.bajadasConfirmadas,
        bajadasCanceladas:
          action === 'CANCELADO'
            ? Array.from(new Set([...s.bajadasCanceladas, alert.item.id]))
            : s.bajadasCanceladas,
      };
    });

    const nextLog = [logEntry, ...bajadasLog];
    setScheduledReplenishments(nextScheduled);
    setBajadasLog(nextLog);
    await saveFullStateSnapshot({
      items: itemsRef.current,
      scheduledReplenishments: nextScheduled,
      bajadasLog: nextLog,
    });
    await recordBajadaLogEntry(logEntry);
    showToast(
      action === 'BAJADO'
        ? `Bajada confirmada: ${alert.item.Ubicación} · ${alert.item.Posicion}`
        : `Bajada omitida: ${alert.item.Ubicación} · ${alert.item.Posicion}`
    );
  };

  const handleCreateSchedule = (
    draft: Omit<ScheduledReplenishment, 'id' | 'creadaEn'>
  ) => {
    const created: ScheduledReplenishment = {
      ...draft,
      id: `rep-${Date.now()}-${generateRecordId().slice(0, 4)}`,
      creadaEn: formatTimestamp(),
    };
    const next = [created, ...scheduledReplenishments];
    setScheduledReplenishments(next);
    saveFullStateSnapshot({ items: itemsRef.current, scheduledReplenishments: next });
    showToast(`Reposición agendada para ${created.responsable} (${created.fechaProgramada}).`);
  };

  if (loading) {
    return (
      <div
        style={{
          height: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 14,
          background: 'var(--bg-canvas)',
        }}
      >
        <div className="brand-mark" style={{ width: 48, height: 48, borderRadius: 14 }}>
          <Boxes size={24} />
        </div>
        <div style={{ fontSize: 17, fontWeight: 600, letterSpacing: '-0.02em' }}>
          Cargando Picking Altura 2.7…
        </div>
        <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          Indexando inventario, catálogo de posiciones y artículos
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <div
        className={`sidebar-overlay ${sidebarOpen ? 'open' : ''}`}
        onClick={() => setSidebarOpen(false)}
      />

      {/* macOS Sidebar */}
      <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="sidebar-brand">
          <div className="brand-mark">
            <Boxes size={18} />
          </div>
          <div>
            <div className="brand-title">Picking Altura</div>
            <div className="brand-subtitle">v2.7 · FEFO / FIFO</div>
          </div>
        </div>

        <nav className="sidebar-nav">
          <div className="sidebar-section-label">Operación</div>
          <button
            className={`nav-item ${activeTab === 'overview' ? 'active' : ''}`}
            onClick={() => handleNavigate('overview')}
          >
            <LayoutGrid size={17} />
            <span>Resumen</span>
          </button>
          <button
            className={`nav-item ${activeTab === 'picking' ? 'active' : ''}`}
            onClick={() => handleNavigate('picking')}
          >
            <Boxes size={17} />
            <span>Picking & Stock</span>
            <span className="nav-badge">{items.filter((i) => i['Stock Actual'] > 0).length}</span>
          </button>
          <button
            className={`nav-item ${activeTab === 'putaway' ? 'active' : ''}`}
            onClick={() => handleNavigate('putaway')}
          >
            <Compass size={17} />
            <span>Ingreso Inteligente</span>
          </button>

          <div className="sidebar-section-label">Control & Agenda</div>
          <button
            className={`nav-item ${activeTab === 'audit' ? 'active' : ''}`}
            onClick={() => handleNavigate('audit')}
          >
            <ClipboardCheck size={17} />
            <span>Auditoría FIFO</span>
            {audit.fifoViolations.length > 0 && (
              <span className="nav-badge warning">{audit.fifoViolations.length}</span>
            )}
          </button>
          <button
            className={`nav-item ${activeTab === 'replenishment' ? 'active' : ''}`}
            onClick={() => handleNavigate('replenishment')}
          >
            <ArrowDownToLine size={17} />
            <span>Bajadas Altura</span>
            {pendingLoweringsCount > 0 && (
              <span className="nav-badge warning">{pendingLoweringsCount}</span>
            )}
          </button>
          <button
            className={`nav-item ${activeTab === 'alerts' ? 'active' : ''}`}
            onClick={() => handleNavigate('alerts')}
          >
            <AlertTriangle size={17} />
            <span>Alertas & Control</span>
            {activeAlertsCount > 0 && (
              <span className="nav-badge danger">{activeAlertsCount}</span>
            )}
          </button>

          <div className="sidebar-section-label">Inteligencia</div>
          <button
            className={`nav-item ${activeTab === 'agent' ? 'active' : ''}`}
            onClick={() => handleNavigate('agent')}
          >
            <Sparkles size={17} />
            <span>Asistente IA</span>
          </button>
        </nav>

        <div className="sidebar-footer">
          <button className="sync-pill-card" onClick={() => setShowSheetsModal(true)}>
            <span
              className={`status-dot ${syncState.mode === 'snapshot' ? 'blue' : 'green'}`}
            />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                style={{
                  fontSize: 12.5,
                  fontWeight: 600,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {syncState.spreadsheetName}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                {syncState.mode === 'google-oauth'
                  ? 'Google Sheets en vivo'
                  : syncState.mode === 'vercel-api'
                  ? 'Vercel API en vivo'
                  : `Base sincronizada · ${formatDateISO()}`}
              </div>
            </div>
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left" style={{ flex: 1 }}>
            <button
              className="mobile-menu-btn"
              onClick={() => setSidebarOpen(true)}
              aria-label="Abrir menú"
            >
              <Menu size={20} />
            </button>

            <div className="topbar-search">
              <Search size={15} />
              <input
                ref={searchInputRef}
                placeholder="Buscar código, producto, marca o posición en toda la base..."
                value={globalSearch}
                onChange={(e) => {
                  setGlobalSearch(e.target.value);
                  if (e.target.value.trim() && activeTab !== 'picking') {
                    setActiveTab('picking');
                  }
                }}
              />
              <span className="kbd-hint">⌘K</span>
            </div>
          </div>

          <div className="topbar-actions">
            <button
              className="btn btn-secondary btn-icon"
              onClick={handleSyncNow}
              title="Sincronizar con Google Sheets"
              disabled={syncState.syncing}
            >
              <RefreshCw size={15} />
            </button>
            <button
              className="btn btn-secondary btn-icon"
              onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
              title="Cambiar aspecto Claro / Oscuro"
            >
              {theme === 'light' ? <Moon size={15} /> : <Sun size={15} />}
            </button>
            <button
              className="btn btn-primary"
              onClick={() => setMovementModal({ mode: 'ingreso' })}
            >
              <Plus size={15} /> Movimiento
            </button>
          </div>
        </header>

        <main className="page-container">
          {activeTab === 'overview' && (
            <OverviewView
              items={items}
              positions={positions}
              audit={audit}
              loweringAlerts={loweringAlerts}
              onNavigate={handleNavigate}
            />
          )}

          {activeTab === 'picking' && (
            <PickingView
              items={items}
              initialAisleFilter={aisleDrilldown}
              globalQuery={globalSearch}
              onClearGlobalQuery={() => setGlobalSearch('')}
              onOpenMovement={(mode, item) => setMovementModal({ mode, item })}
            />
          )}

          {activeTab === 'putaway' && (
            <PutawayView
              items={items}
              positions={positions}
              articleCatalog={articleCatalog}
              onConfirmPutaway={handleConfirmPutaway}
            />
          )}

          {activeTab === 'audit' && (
            <AuditView
              items={items}
              positions={positions}
              audit={audit}
              onMoveFromAudit={(item) => setMovementModal({ mode: 'editar', item })}
            />
          )}

          {activeTab === 'replenishment' && (
            <ReplenishmentView
              alerts={loweringAlerts}
              scheduled={scheduledReplenishments}
              externalRules={externalRules}
              bajadasLog={bajadasLog}
              onConfirmBajada={(alert) => handleBajadaAction(alert, 'BAJADO')}
              onCancelBajada={(alert) => handleBajadaAction(alert, 'CANCELADO')}
              onCreateSchedule={handleCreateSchedule}
            />
          )}

          {activeTab === 'alerts' && (
            <AlertsView
              items={items}
              onResolveAlert={handleResolveAlert}
              onEditItem={(item) => setMovementModal({ mode: 'editar', item })}
            />
          )}

          {activeTab === 'agent' && <AgentView runtimeContext={runtimeContext} />}
        </main>
      </div>

      {/* Modals */}
      {movementModal && (
        <MovementModal
          mode={movementModal.mode}
          item={movementModal.item}
          runtimeContext={runtimeContext}
          onClose={() => setMovementModal(null)}
          onSuccess={(summary) => showToast(summary)}
        />
      )}

      {showSheetsModal && (
        <SheetsConfigModal
          syncState={syncState}
          googleClientId={googleClientId}
          onChangeGoogleClientId={setGoogleClientId}
          onConnectOAuth={handleConnectOAuth}
          onSyncNow={handleSyncNow}
          onToggleConfirmWrite={(val) =>
            setSyncState((prev) => ({ ...prev, confirmBeforeSheetWrite: val }))
          }
          onClose={() => setShowSheetsModal(false)}
        />
      )}

      {pendingConfirm && (
        <SheetConfirmModal
          summary={pendingConfirm.summary}
          onConfirm={() => {
            pendingConfirm.resolve(true);
            setPendingConfirm(null);
          }}
          onCancel={() => {
            pendingConfirm.resolve(false);
            setPendingConfirm(null);
          }}
        />
      )}

      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={16} style={{ color: 'var(--accent-green-dot)', flexShrink: 0 }} />
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
}

export default App;
