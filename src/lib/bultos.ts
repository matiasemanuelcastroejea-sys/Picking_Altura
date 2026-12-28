import type { InventoryItem, QuantityInputUnit } from '../types';
import {
  lookupArticleCatalogEntry,
  normalizeBarcodeLookupKey,
  type ArticleCatalogEntry,
} from './csv';

/**
 * Devuelve la cantidad de unidades por bulto configurada para un Código (0 si no tiene).
 * Prioriza la hoja Artículos (Columna G) y cae al inventario cargado con coincidencia exacta o normalizada.
 */
export function getSkuUnitsPerCase(
  items: InventoryItem[],
  codigo: string,
  articleCatalog?: Map<string, ArticleCatalogEntry>
): number {
  const clean = codigo.trim();
  if (!clean) return 0;

  // 1) Priorizar catálogo maestro (hoja Artículos, Columna G)
  const catEntry = lookupArticleCatalogEntry(articleCatalog, clean);
  if (catEntry?.unidadesPorBulto && catEntry.unidadesPorBulto > 0) {
    return Math.trunc(catEntry.unidadesPorBulto);
  }

  // 2) Coincidencia exacta en inventario
  for (const item of items) {
    if (item.Código.trim() === clean) {
      const uxb = Number(item.unidadesPorBulto ?? 0);
      if (Number.isFinite(uxb) && uxb > 0) {
        return Math.trunc(uxb);
      }
    }
  }

  // 3) Coincidencia normalizada en inventario (tolera ceros a la izquierda)
  const norm = normalizeBarcodeLookupKey(clean);
  if (norm) {
    for (const item of items) {
      if (normalizeBarcodeLookupKey(item.Código) === norm) {
        const uxb = Number(item.unidadesPorBulto ?? 0);
        if (Number.isFinite(uxb) && uxb > 0) {
          return Math.trunc(uxb);
        }
      }
    }
  }

  return 0;
}

/**
 * Convierte una cantidad ingresada en unidades o bultos a unidades totales.
 */
export function toUnitsFromInput(
  qty: number,
  unitMode: QuantityInputUnit,
  unidadesPorBulto: number
): number {
  const cleanQty = Number.isFinite(qty) && qty > 0 ? Math.trunc(qty) : 0;
  if (unitMode === 'unidades') return cleanQty;
  const cleanUxb =
    Number.isFinite(unidadesPorBulto) && unidadesPorBulto > 0 ? Math.trunc(unidadesPorBulto) : 0;
  if (cleanUxb <= 0) return 0;
  return cleanQty * cleanUxb;
}

/**
 * Formatea el equivalente en bultos de un stock en unidades (ej: "12 bultos (x12)" o "3b + 4u (x12)").
 * Devuelve null si el artículo no tiene unidades por bulto configuradas (> 1).
 */
export function formatBultosEquivalent(units: number, unidadesPorBulto?: number): string | null {
  const uxb = Number(unidadesPorBulto ?? 0);
  if (!Number.isFinite(uxb) || uxb <= 0) return null;
  const cleanUnits = Math.max(0, Math.trunc(Number(units) || 0));
  if (cleanUnits === 0) return `x${uxb}/bulto`;

  const fullCases = Math.floor(cleanUnits / uxb);
  const rem = cleanUnits % uxb;
  if (fullCases === 0) {
    return `<1 bulto (x${uxb})`;
  }
  if (rem === 0) {
    return `${fullCases.toLocaleString('es-AR')} ${fullCases === 1 ? 'bulto' : 'bultos'} (x${uxb})`;
  }
  return `${fullCases.toLocaleString('es-AR')}b + ${rem}u (x${uxb})`;
}
