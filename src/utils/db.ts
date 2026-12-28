import type {
  BajadaLogEntry,
  ExternalReplenisherRule,
  InventoryItem,
  PositionCatalogSlot,
  ScheduledReplenishment,
  SheetConnectionMode,
} from '../types';
import {
  appendBajadaLogViaOAuth,
  appendBajadaLogViaVercelApi,
  DEFAULT_SPREADSHEET_ID,
  upsertItemsViaOAuth,
  upsertItemsViaVercelApi,
} from './googleSheets';

const DB_NAME = 'picking_altura_v27_db';
const DB_VERSION = 1;
const STORE_KV = 'kv_store';

export class SheetWriteCancelledError extends Error {
  readonly code = 'SHEET_WRITE_CANCELLED';
  constructor(message = 'Operación cancelada por el usuario antes de escribir en Google Sheets.') {
    super(message);
    this.name = 'SheetWriteCancelledError';
  }
}

export function isSheetWriteCancelled(err: unknown): boolean {
  if (err instanceof SheetWriteCancelledError) return true;
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return (err as { code?: unknown }).code === 'SHEET_WRITE_CANCELLED';
  }
  return false;
}

export function generateRecordId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 8);
  }
  return Math.random().toString(16).slice(2, 10);
}

interface LiveSheetWriterConfig {
  mode: SheetConnectionMode;
  spreadsheetId: string;
  accessToken: string | null;
  confirmBeforeWrite: boolean;
}

type ConfirmWriteCallback = (summary: string) => Promise<boolean>;

let writerConfig: LiveSheetWriterConfig = {
  mode: 'snapshot',
  spreadsheetId: DEFAULT_SPREADSHEET_ID,
  accessToken: null,
  confirmBeforeWrite: true,
};

let confirmWriteCallback: ConfirmWriteCallback | null = null;
let cachedItemsMap = new Map<string, InventoryItem>();

export function configureLiveSheetWriter(config: Partial<LiveSheetWriterConfig>) {
  writerConfig = { ...writerConfig, ...config };
}

export function registerSheetWriteConfirmer(cb: ConfirmWriteCallback | null) {
  confirmWriteCallback = cb;
}

export function hydrateLocalItemsCache(items: InventoryItem[]) {
  cachedItemsMap = new Map(items.map((item) => [item.id, item]));
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KV)) {
        db.createObjectStore(STORE_KV);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function kvGet<T>(key: string): Promise<T | null> {
  try {
    const db = await openDb();
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readonly');
      const req = tx.objectStore(STORE_KV).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function kvSet<T>(key: string, value: T): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, 'readwrite');
      tx.objectStore(STORE_KV).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Fallback silently if IndexedDB is blocked in private mode
  }
}

export async function saveFullStateSnapshot(state: {
  items: InventoryItem[];
  positions?: PositionCatalogSlot[];
  scheduledReplenishments?: ScheduledReplenishment[];
  externalReplenisherRules?: ExternalReplenisherRule[];
  bajadasLog?: BajadaLogEntry[];
}) {
  hydrateLocalItemsCache(state.items);
  await kvSet('items', state.items);
  if (state.positions) await kvSet('positions', state.positions);
  if (state.scheduledReplenishments) {
    await kvSet('scheduledReplenishments', state.scheduledReplenishments);
  }
  if (state.externalReplenisherRules) {
    await kvSet('externalReplenisherRules', state.externalReplenisherRules);
  }
  if (state.bajadasLog) await kvSet('bajadasLog', state.bajadasLog);
}

async function maybeConfirmSheetWrite(summary: string): Promise<void> {
  if (
    writerConfig.mode !== 'snapshot' &&
    writerConfig.confirmBeforeWrite &&
    confirmWriteCallback
  ) {
    const approved = await confirmWriteCallback(summary);
    if (!approved) {
      throw new SheetWriteCancelledError();
    }
  }
}

export async function putInventoryItem(item: InventoryItem): Promise<void> {
  await putInventoryItemsBatch([item]);
}

export async function putInventoryItemsBatch(itemsBatch: InventoryItem[]): Promise<void> {
  if (itemsBatch.length === 0) return;

  const summary =
    itemsBatch.length === 1
      ? `Guardar cambio en ${itemsBatch[0].Ubicación} · ${itemsBatch[0].Posicion} (${itemsBatch[0].Descripción.slice(
          0,
          44
        )}, stock: ${itemsBatch[0]['Stock Actual']})`
      : `Guardar lote de ${itemsBatch.length} registros en Google Sheets (Picking_Altura_2.7)`;

  await maybeConfirmSheetWrite(summary);

  if (writerConfig.mode === 'google-oauth' && writerConfig.accessToken) {
    await upsertItemsViaOAuth(
      writerConfig.spreadsheetId,
      writerConfig.accessToken,
      itemsBatch
    );
  } else if (writerConfig.mode === 'vercel-api') {
    const ok = await upsertItemsViaVercelApi(writerConfig.spreadsheetId, itemsBatch);
    if (!ok) {
      throw new Error('No se pudo sincronizar el cambio mediante /api/sheets.');
    }
  }

  for (const item of itemsBatch) {
    cachedItemsMap.set(item.id, item);
  }
  await kvSet('items', Array.from(cachedItemsMap.values()));
}

export async function recordBajadaLogEntry(entry: BajadaLogEntry): Promise<void> {
  if (writerConfig.mode === 'google-oauth' && writerConfig.accessToken) {
    await appendBajadaLogViaOAuth(
      writerConfig.spreadsheetId,
      writerConfig.accessToken,
      entry
    );
  } else if (writerConfig.mode === 'vercel-api') {
    await appendBajadaLogViaVercelApi(writerConfig.spreadsheetId, entry);
  }
}
