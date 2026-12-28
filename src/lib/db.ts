import type { InventoryItem } from '../types';
import { mergePreservedAlertsAndExpiries, parseInventoryCsv } from './csv';

const DB_NAME = 'picking_de_altura_db';
const DB_VERSION = 1;
const STORE_NAME = 'inventory';
const INITIAL_CSV_URL = '/assets/aistudio/Picking_Altura_2_90c19120.7';
const SEED_VERSION_KEY = 'picking_de_altura_seed_version';
const CURRENT_SEED_VERSION = 'v3_picking_2_7_90c19120';

function getStoredSeedVersion(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(SEED_VERSION_KEY) : null;
  } catch {
    return null;
  }
}

export function markSeedVersionCurrent(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SEED_VERSION_KEY, CURRENT_SEED_VERSION);
    }
  } catch {
    // Ignore storage quota / private mode errors
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        store.createIndex('by_codigo', 'Código', { unique: false });
        store.createIndex('by_ubicacion', 'Ubicación', { unique: false });
        store.createIndex('by_posicion', 'Posicion', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('No se pudo abrir IndexedDB'));
  });

  return dbPromise;
}

export class SheetWriteCancelledError extends Error {
  readonly isCancelled = true;
  constructor(message = 'Operación cancelada por el usuario.') {
    super(message);
    this.name = 'SheetWriteCancelledError';
  }
}

export function isSheetWriteCancelled(err: unknown): boolean {
  return (
    err instanceof SheetWriteCancelledError ||
    Boolean((err as { isCancelled?: boolean } | null)?.isCancelled)
  );
}

export interface SheetPersistenceAdapter {
  putItem: (item: InventoryItem) => Promise<InventoryItem>;
  appendItemsBatch: (items: InventoryItem[]) => Promise<InventoryItem[]>;
  putItemsBatch: (items: InventoryItem[]) => Promise<void>;
  replaceAll: (items: InventoryItem[]) => Promise<InventoryItem[]>;
}

let activeSheetAdapter: SheetPersistenceAdapter | null = null;

export function registerSheetPersistenceAdapter(adapter: SheetPersistenceAdapter | null): void {
  activeSheetAdapter = adapter;
}

function normalizeStoredItem(item: Partial<InventoryItem>): InventoryItem {
  const rawUxb = Number(item.unidadesPorBulto);
  const unidadesPorBulto =
    Number.isFinite(rawUxb) && rawUxb > 0 ? Math.trunc(rawUxb) : 0;
  const rawSheetRow = Number(item.sheetRowNumber);
  const sheetRowNumber =
    Number.isFinite(rawSheetRow) && rawSheetRow >= 2 ? Math.trunc(rawSheetRow) : undefined;
  const hasNivel = item.nivel !== null && item.nivel !== undefined && Number.isFinite(Number(item.nivel)) && Number(item.nivel) >= 0;
  const nivel = hasNivel ? Math.trunc(Number(item.nivel)) : undefined;
  return {
    id: String(item.id ?? ''),
    Ubicación: String(item.Ubicación ?? ''),
    Posicion: String(item.Posicion ?? ''),
    Código: String(item.Código ?? ''),
    Descripción: String(item.Descripción ?? ''),
    'Fecha de Ingreso': String(item['Fecha de Ingreso'] ?? ''),
    'Fecha de Vencimiento': String(item['Fecha de Vencimiento'] ?? ''),
    'Última Actualizacion': String(item['Última Actualizacion'] ?? ''),
    'Stock Actual': Math.max(0, Math.trunc(Number(item['Stock Actual']) || 0)),
    RUBRO: String(item.RUBRO ?? ''),
    'SUB RUBRO': String(item['SUB RUBRO'] ?? ''),
    MARCA: String(item.MARCA ?? ''),
    SUBMARCA: String(item.SUBMARCA ?? ''),
    alertaActiva: Boolean(item.alertaActiva),
    alertaMotivo: String(item.alertaMotivo ?? ''),
    alertaFecha: String(item.alertaFecha ?? ''),
    unidadesPorBulto,
    ...(nivel !== undefined ? { nivel } : {}),
    ...(sheetRowNumber !== undefined ? { sheetRowNumber } : {}),
  };
}

export async function getAllInventory(): Promise<InventoryItem[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () =>
      resolve((req.result as Partial<InventoryItem>[]).map(normalizeStoredItem));
    req.onerror = () => reject(req.error);
  });
}

export async function getInventoryCount(): Promise<number> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function putInventoryItem(item: InventoryItem): Promise<InventoryItem> {
  const sanitized = normalizeStoredItem(item);
  if (activeSheetAdapter) {
    const saved = await activeSheetAdapter.putItem(sanitized);
    if (saved.sheetRowNumber !== undefined) {
      item.sheetRowNumber = saved.sheetRowNumber;
    }
    return saved;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(sanitized);
    tx.oncomplete = () => resolve(sanitized);
    tx.onerror = () => reject(tx.error);
  });
}

export async function appendInventoryItemsBatch(items: InventoryItem[]): Promise<InventoryItem[]> {
  if (items.length === 0) return [];
  const sanitized = items.map(normalizeStoredItem);
  if (activeSheetAdapter) {
    const saved = await activeSheetAdapter.appendItemsBatch(sanitized);
    for (let i = 0; i < items.length; i++) {
      if (saved[i]?.sheetRowNumber !== undefined) {
        items[i].sheetRowNumber = saved[i].sheetRowNumber;
      }
    }
    return saved;
  }
  await putInventoryItemsBatch(sanitized);
  return sanitized;
}

export async function putInventoryItemsBatch(items: InventoryItem[]): Promise<void> {
  if (items.length === 0) return;
  const sanitized = items.map(normalizeStoredItem);
  if (activeSheetAdapter) {
    await activeSheetAdapter.putItemsBatch(sanitized);
    return;
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const item of sanitized) {
      store.put(item);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteInventoryItem(id: string): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function replaceAllInventory(items: InventoryItem[]): Promise<InventoryItem[]> {
  const sanitized = items.map(normalizeStoredItem);
  if (activeSheetAdapter) {
    return activeSheetAdapter.replaceAll(sanitized);
  }
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.clear();
    for (const item of sanitized) {
      store.put(item);
    }
    tx.oncomplete = () => resolve(sanitized);
    tx.onerror = () => reject(tx.error);
  });
}

export async function initializeDatabase(): Promise<{ items: InventoryItem[]; seededFromCsv: boolean }> {
  const existingCount = await getInventoryCount();
  const storedVersion = getStoredSeedVersion();

  if (existingCount > 0 && storedVersion === CURRENT_SEED_VERSION) {
    const items = await getAllInventory();
    return { items, seededFromCsv: false };
  }

  const existingItems = existingCount > 0 ? await getAllInventory() : [];

  const res = await fetch(INITIAL_CSV_URL);
  if (!res.ok) {
    throw new Error(`No se pudo cargar la base inicial (${res.status}).`);
  }
  const csvText = await res.text();
  const parsed = parseInventoryCsv(csvText);
  const finalItems =
    existingItems.length > 0
      ? mergePreservedAlertsAndExpiries(parsed, existingItems).items
      : parsed;
  await replaceAllInventory(finalItems);
  markSeedVersionCurrent();
  return { items: finalItems, seededFromCsv: true };
}

export async function resetToInitialCsv(): Promise<InventoryItem[]> {
  const res = await fetch(INITIAL_CSV_URL);
  if (!res.ok) {
    throw new Error(`No se pudo recargar el CSV base (${res.status}).`);
  }
  const csvText = await res.text();
  const parsed = parseInventoryCsv(csvText);
  await replaceAllInventory(parsed);
  markSeedVersionCurrent();
  return parsed;
}

export function generateRecordId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().slice(0, 12);
  }
  return `rec-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
