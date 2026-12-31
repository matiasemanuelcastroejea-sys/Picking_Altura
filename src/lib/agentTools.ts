import type {
  DailyCloseEntry,
  ExternalReplenisherRule,
  InventoryItem,
  PositionCatalogSlot,
  ScheduledReplenishment,
  StockMovementType,
  UserDailyActivitySummary,
} from '../types';
import type { ArticleCatalogEntry } from './csv';
import {
  compareFefoFifo,
  formatDateISO,
  formatTimestamp,
  getDaysUntilExpiry,
  parseISODateToEpoch,
  sortForPicking,
} from './fifo';
import {
  generateRecordId,
  isSheetWriteCancelled,
  putInventoryItem,
  putInventoryItemsBatch,
} from './db';
import { logUserActivity } from './activityLog';
import { buildAisleAuditReport, getFifoViolationLabel } from './aisleAudit';
import { generatePutawayPlan } from './putaway';
import { buildLevel2MuleroAlerts } from './replenishmentSchedule';
import {
  buildDepositoWithdrawalAlertMotivo,
  getEffectiveNivel,
  getNivelDisplayInfo,
  isDepositoLocation,
  isDepositoWithdrawalAlert,
  isProvisionalPosition,
} from './warehouseRules';

export interface InventoryRuntimeContext {
  getItems: () => InventoryItem[];
  getPositionCatalog?: () => PositionCatalogSlot[];
  getArticleCatalog?: () => Map<string, ArticleCatalogEntry>;
  getScheduledReplenishments?: () => ScheduledReplenishment[];
  getExternalReplenisherRules?: () => ExternalReplenisherRule[];
  fetchMyDailyActivity?: () => Promise<UserDailyActivitySummary | null>;
  onSaveDailyClose?: (payload: {
    tareasAdicionales: string;
    observaciones: string;
  }) => Promise<{ ok: boolean; entry?: DailyCloseEntry; error?: string }>;
  onUpsertItem: (item: InventoryItem) => void;
  onUpsertItemsBatch?: (items: InventoryItem[]) => void;
}

function normalizeStr(s: unknown): string {
  return String(s ?? '')
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function formatPlainNivel(nivel: number | null | undefined, posicion?: string): string {
  const eff = getEffectiveNivel(nivel, posicion ?? '');
  return getNivelDisplayInfo(eff, posicion ?? '').label;
}

function summarizeItem(item: InventoryItem) {
  const effNivel = getEffectiveNivel(item.nivel, item.Posicion);
  const nivelInfo = getNivelDisplayInfo(effNivel, item.Posicion);
  return {
    id: item.id,
    Ubicación: item.Ubicación,
    Posicion: item.Posicion,
    ...(effNivel !== null ? { Nivel: effNivel, NivelTexto: nivelInfo.label } : {}),
    Código: item.Código,
    Descripción: item.Descripción,
    'Fecha de Ingreso': item['Fecha de Ingreso'],
    'Fecha de Vencimiento': item['Fecha de Vencimiento'] || null,
    'Última Actualizacion': item['Última Actualizacion'],
    'Stock Actual': item['Stock Actual'],
    ...(item.unidadesPorBulto && item.unidadesPorBulto > 0
      ? { unidadesPorBulto: item.unidadesPorBulto }
      : {}),
    ...(item.MARCA ? { MARCA: item.MARCA } : {}),
    ...(item.SUBMARCA ? { SUBMARCA: item.SUBMARCA } : {}),
    ...(item.RUBRO ? { RUBRO: item.RUBRO } : {}),
    ...(item['SUB RUBRO'] ? { 'SUB RUBRO': item['SUB RUBRO'] } : {}),
    ...(item.alertaActiva
      ? { alertaActiva: true, alertaMotivo: item.alertaMotivo || 'Alerta activa' }
      : {}),
  };
}

function resolveCatalogNivel(
  ubicacion: string,
  posicion: string,
  catalog: PositionCatalogSlot[]
): number | null {
  const ubNorm = normalizeStr(ubicacion);
  const posNorm = normalizeStr(posicion);
  const match = catalog.find(
    (slot) =>
      normalizeStr(slot.ubicacion) === ubNorm && normalizeStr(slot.posicion) === posNorm
  );
  if (match && match.nivel !== null && match.nivel !== undefined) {
    return match.nivel;
  }
  return getEffectiveNivel(null, posicion);
}

function getDaysSinceActivity(item: InventoryItem, nowMs: number): number | null {
  const updDate = (item['Última Actualizacion'] || '').slice(0, 10);
  const ingDate = (item['Fecha de Ingreso'] || '').slice(0, 10);
  const updMs = parseISODateToEpoch(updDate);
  const ingMs = parseISODateToEpoch(ingDate);
  const refMs =
    updMs !== null && Number.isFinite(updMs) && updMs > 0
      ? updMs
      : ingMs !== null && Number.isFinite(ingMs) && ingMs > 0
      ? ingMs
      : null;
  if (refMs === null) return null;
  return Math.max(0, Math.floor((nowMs - refMs) / (1000 * 60 * 60 * 24)));
}

export async function executeAgentTool(
  name: string,
  args: Record<string, unknown>,
  ctx: InventoryRuntimeContext
): Promise<{ result: Record<string, unknown>; summaryLabel: string }> {
  const items = ctx.getItems();
  const positionCatalog = ctx.getPositionCatalog?.() ?? [];
  const articleCatalog = ctx.getArticleCatalog?.();
  const scheduledReplenishments = ctx.getScheduledReplenishments?.() ?? [];
  const externalReplenisherRules = ctx.getExternalReplenisherRules?.() ?? [];

  try {
    switch (name) {
      case 'buscar_producto': {
        const codigoRaw = String(args.codigo ?? '').trim();
        const descRaw = String(args.descripcion ?? '').trim();
        const soloConStock = args.solo_con_stock !== false;

        if (!codigoRaw && !descRaw) {
          return {
            summaryLabel: 'Búsqueda sin parámetros',
            result: { error: 'Indicá un código de barras o una descripción para buscar.' },
          };
        }

        const codeDigits = codigoRaw.replace(/\s+/g, '');
        const descTokens = normalizeStr(descRaw)
          .split(/\s+/)
          .filter((t) => t.length > 0);

        const matches = items.filter((item) => {
          if (codeDigits) {
            const itemCode = item.Código.trim();
            const exactOrContains =
              itemCode === codeDigits ||
              itemCode.includes(codeDigits) ||
              (codeDigits.includes(itemCode) && itemCode.length >= 6);
            if (!exactOrContains) return false;
          }
          if (descTokens.length > 0) {
            const haystack = normalizeStr(
              `${item.Descripción} ${item.Código} ${item.MARCA ?? ''} ${item.SUBMARCA ?? ''} ${item.RUBRO ?? ''}`
            );
            if (!descTokens.every((t) => haystack.includes(t))) return false;
          }
          return true;
        });

        const totalFoundAllStock = matches.length;
        const withStock = sortForPicking(matches, true);
        const withoutStock = matches
          .filter((m) => m['Stock Actual'] <= 0)
          .sort(compareFefoFifo);

        const priority = withStock[0] ?? null;
        const backups = withStock.slice(1, 15);
        const totalStockDisponible = withStock.reduce((acc, i) => acc + i['Stock Actual'], 0);

        return {
          summaryLabel: `Buscó "${codigoRaw || descRaw}" (${withStock.length} pos. con stock)`,
          result: {
            criterio: {
              codigo: codigoRaw || null,
              descripcion: descRaw || null,
              solo_con_stock: soloConStock,
            },
            total_registros_encontrados: totalFoundAllStock,
            posiciones_con_stock: withStock.length,
            stock_total_disponible: totalStockDisponible,
            regla_aplicada:
              'FEFO (Fecha de Vencimiento más próxima) -> FIFO (Fecha de Ingreso más antigua)',
            posicion_prioritaria_extraccion: priority ? summarizeItem(priority) : null,
            posiciones_secundarias_respaldo: backups.map(summarizeItem),
            posiciones_sin_stock_ejemplo: soloConStock
              ? []
              : withoutStock.slice(0, 6).map(summarizeItem),
          },
        };
      }

      case 'registrar_movimiento_stock': {
        const id = String(args.id ?? '').trim();
        const ubicacion = String(args.ubicacion ?? '').trim().toUpperCase();
        const posicion = String(args.posicion ?? '').trim().toUpperCase();
        const codigo = String(args.codigo ?? '').trim();
        const tipo = String(args.tipo ?? '') as StockMovementType;
        const cantidad = Math.trunc(Number(args.cantidad));
        const descripcionArg = String(args.descripcion ?? '').trim();
        const fechaIngresoArg = String(args.fecha_ingreso ?? '').trim();
        const fechaVencArg = String(args.fecha_vencimiento ?? '').trim();

        if (!['ingreso', 'egreso', 'fijar'].includes(tipo)) {
          return {
            summaryLabel: 'Movimiento inválido',
            result: { ok: false, error: 'El tipo debe ser "ingreso", "egreso" o "fijar".' },
          };
        }
        if (!Number.isFinite(cantidad) || cantidad < 0) {
          return {
            summaryLabel: 'Cantidad inválida',
            result: { ok: false, error: 'La cantidad debe ser un número entero mayor o igual a 0.' },
          };
        }

        let target: InventoryItem | undefined;
        if (id) {
          target = items.find((i) => i.id === id);
        }
        if (!target && ubicacion && posicion && codigo) {
          const candidates = items
            .filter(
              (i) =>
                normalizeStr(i.Ubicación) === normalizeStr(ubicacion) &&
                normalizeStr(i.Posicion) === normalizeStr(posicion) &&
                i.Código.trim() === codigo
            )
            .sort(compareFefoFifo);
          target = candidates[0];
        }
        if (!target && codigo && !ubicacion && !posicion) {
          const candidates = sortForPicking(
            items.filter((i) => i.Código.trim() === codigo),
            tipo === 'egreso'
          );
          target = candidates[0];
        }

        if (tipo === 'ingreso') {
          const finalUb = ubicacion || target?.Ubicación || '';
          const finalPos = posicion || target?.Posicion || '';
          const finalCode = codigo || target?.Código || '';

          if (!finalUb || !finalPos || !finalCode) {
            return {
              summaryLabel: 'Datos incompletos para ingreso',
              result: {
                ok: false,
                error: 'Para registrar un ingreso indicá Ubicación, Posición y Código del producto.',
              },
            };
          }
          if (cantidad <= 0) {
            return {
              summaryLabel: 'Cantidad inválida para ingreso',
              result: {
                ok: false,
                error: 'La cantidad a ingresar debe ser mayor a 0.',
              },
            };
          }

          const existingSamePos = items.filter(
            (i) =>
              normalizeStr(i.Ubicación) === normalizeStr(finalUb) &&
              normalizeStr(i.Posicion) === normalizeStr(finalPos) &&
              i.Código.trim() === finalCode &&
              i['Stock Actual'] > 0
          );
          const knownMatch = target ?? items.find((i) => i.Código.trim() === finalCode);
          const knownDesc = descripcionArg || knownMatch?.Descripción || `PRODUCTO ${finalCode}`;
          const nowTs = formatTimestamp();
          const targetFechaIng = /^\d{4}-\d{2}-\d{2}$/.test(fechaIngresoArg)
            ? fechaIngresoArg
            : formatDateISO();
          const targetNivel = resolveCatalogNivel(finalUb, finalPos, positionCatalog);

          const created: InventoryItem = {
            id: generateRecordId(),
            Ubicación: finalUb,
            Posicion: finalPos,
            nivel: targetNivel,
            Código: finalCode,
            Descripción: knownDesc,
            'Fecha de Ingreso': targetFechaIng,
            'Fecha de Vencimiento': /^\d{4}-\d{2}-\d{2}$/.test(fechaVencArg) ? fechaVencArg : '',
            'Última Actualizacion': nowTs,
            'Stock Actual': cantidad,
            unidadesPorBulto: knownMatch?.unidadesPorBulto,
            RUBRO: knownMatch?.RUBRO ?? '',
            'SUB RUBRO': knownMatch?.['SUB RUBRO'] ?? '',
            MARCA: knownMatch?.MARCA ?? '',
            SUBMARCA: knownMatch?.SUBMARCA ?? '',
          };
          await putInventoryItem(created);
          logUserActivity({
            modulo: 'Asistente IA',
            accion: 'Ingreso (IA)',
            ubicacion: created.Ubicación,
            posicion: created.Posicion,
            codigo: created.Código,
            descripcion: created.Descripción,
            cantidad,
            detalle: `Nuevo lote Ing. ${targetFechaIng}`,
          });
          ctx.onUpsertItem(created);

          return {
            summaryLabel: `Nuevo lote +${cantidad} en ${finalUb} · ${finalPos} (Ing. ${targetFechaIng})`,
            result: {
              ok: true,
              creado_lote_separado: true,
              lotes_previos_activos_en_posicion: existingSamePos.length,
              stock_lotes_previos_en_posicion: existingSamePos.reduce(
                (acc, r) => acc + r['Stock Actual'],
                0
              ),
              ultima_actualizacion: nowTs,
              registro: summarizeItem(created),
            },
          };
        }

        if (!target) {
          return {
            summaryLabel: 'Posición no encontrada',
            result: {
              ok: false,
              error:
                'No se encontró el registro especificado. Indicá el id exacto o combiná Ubicación, Posición y Código.',
            },
          };
        }

        const prevStock = target['Stock Actual'];
        let newStock = prevStock;

        if (tipo === 'fijar') {
          newStock = cantidad;
        } else if (tipo === 'egreso') {
          if (cantidad > prevStock) {
            const faltante = cantidad - prevStock;
            const nextPositions = sortForPicking(
              items.filter((i) => i.Código.trim() === target!.Código.trim() && i.id !== target!.id),
              true
            ).slice(0, 6);

            return {
              summaryLabel: `Stock insuficiente en ${target.Ubicación} · ${target.Posicion} (faltan ${faltante})`,
              result: {
                ok: false,
                motivo: 'STOCK_INSUFICIENTE_NEGATIVO_PROHIBIDO',
                mensaje: `No se permite stock negativo. En ${target.Ubicación} / ${target.Posicion} solo hay ${prevStock} unidades disponibles y se solicitaron ${cantidad}. Faltan ${faltante} unidades.`,
                posicion_actual: summarizeItem(target),
                solicitado: cantidad,
                disponible_en_posicion: prevStock,
                faltante,
                siguientes_posiciones_sugeridas_fefo_fifo: nextPositions.map(summarizeItem),
              },
            };
          }
          newStock = prevStock - cantidad;
        }

        const nowTs = formatTimestamp();
        const fromDeposito = tipo === 'egreso' && isDepositoLocation(target.Ubicación);
        const updated: InventoryItem = {
          ...target,
          'Stock Actual': Math.max(0, newStock),
          'Fecha de Vencimiento':
            fechaVencArg && /^\d{4}-\d{2}-\d{2}$/.test(fechaVencArg)
              ? fechaVencArg
              : target['Fecha de Vencimiento'],
          'Última Actualizacion': nowTs,
          ...(fromDeposito
            ? {
                alertaActiva: true,
                alertaMotivo: buildDepositoWithdrawalAlertMotivo(
                  cantidad,
                  String(args.motivo ?? ''),
                  '',
                  target.alertaMotivo
                ),
                alertaFecha: nowTs,
              }
            : {}),
        };

        await putInventoryItem(updated);
        logUserActivity({
          modulo: 'Asistente IA',
          accion: tipo === 'egreso' ? 'Egreso (IA)' : 'Fijar stock (IA)',
          ubicacion: updated.Ubicación,
          posicion: updated.Posicion,
          codigo: updated.Código,
          descripcion: updated.Descripción,
          cantidad: tipo === 'egreso' ? -cantidad : updated['Stock Actual'],
          detalle: `Stock: ${prevStock} → ${updated['Stock Actual']} u.${
            fromDeposito ? ' · Retiro Depósito' : ''
          }`,
        });
        ctx.onUpsertItem(updated);

        const actionVerb = tipo === 'egreso' ? `-${cantidad}` : `=${cantidad}`;
        return {
          summaryLabel: `Stock ${actionVerb} en ${updated.Ubicación} · ${updated.Posicion} (ahora ${updated['Stock Actual']})${
            fromDeposito ? ' · Alerta Depósito' : ''
          }`,
          result: {
            ok: true,
            stock_anterior: prevStock,
            stock_nuevo: updated['Stock Actual'],
            ultima_actualizacion: nowTs,
            alerta_deposito_generada: fromDeposito,
            registro: summarizeItem(updated),
          },
        };
      }

      case 'crear_nueva_posicion': {
        const ubicacion = String(args.ubicacion ?? '').trim().toUpperCase();
        const posicion = String(args.posicion ?? '').trim().toUpperCase();
        const codigo = String(args.codigo ?? '').trim();
        const descripcionArg = String(args.descripcion ?? '').trim();
        const stockInicial = Math.trunc(Number(args.stock_actual));
        const fechaIng = String(args.fecha_ingreso ?? '').trim();
        const fechaVenc = String(args.fecha_vencimiento ?? '').trim();

        if (!ubicacion || !posicion || !codigo) {
          return {
            summaryLabel: 'Datos incompletos para nueva posición',
            result: { ok: false, error: 'Se requieren ubicacion, posicion y codigo.' },
          };
        }
        if (!Number.isFinite(stockInicial) || stockInicial < 0) {
          return {
            summaryLabel: 'Stock inicial inválido',
            result: { ok: false, error: 'stock_actual debe ser un número entero >= 0.' },
          };
        }

        const knownMatch = items.find((i) => i.Código.trim() === codigo);
        const descripcion =
          descripcionArg || knownMatch?.Descripción || `PRODUCTO ${codigo}`;
        const targetNivel = resolveCatalogNivel(ubicacion, posicion, positionCatalog);

        const nowTs = formatTimestamp();
        const created: InventoryItem = {
          id: generateRecordId(),
          Ubicación: ubicacion,
          Posicion: posicion,
          nivel: targetNivel,
          Código: codigo,
          Descripción: descripcion,
          'Fecha de Ingreso': /^\d{4}-\d{2}-\d{2}$/.test(fechaIng) ? fechaIng : formatDateISO(),
          'Fecha de Vencimiento': /^\d{4}-\d{2}-\d{2}$/.test(fechaVenc) ? fechaVenc : '',
          'Última Actualizacion': nowTs,
          'Stock Actual': stockInicial,
          unidadesPorBulto: knownMatch?.unidadesPorBulto,
          RUBRO: knownMatch?.RUBRO ?? '',
          'SUB RUBRO': knownMatch?.['SUB RUBRO'] ?? '',
          MARCA: knownMatch?.MARCA ?? '',
          SUBMARCA: knownMatch?.SUBMARCA ?? '',
        };

        await putInventoryItem(created);
        logUserActivity({
          modulo: 'Asistente IA',
          accion: 'Crear posición (IA)',
          ubicacion: created.Ubicación,
          posicion: created.Posicion,
          codigo: created.Código,
          descripcion: created.Descripción,
          cantidad: stockInicial,
          detalle: `Nueva posición creada por IA`,
        });
        ctx.onUpsertItem(created);

        return {
          summaryLabel: `Creó posición ${ubicacion} · ${posicion} (${stockInicial} u.)`,
          result: {
            ok: true,
            ultima_actualizacion: nowTs,
            registro: summarizeItem(created),
          },
        };
      }

      case 'editar_fila': {
        const id = String(args.id ?? '').trim();
        const target = items.find((i) => i.id === id);
        if (!target) {
          return {
            summaryLabel: `Fila ${id} no encontrada`,
            result: { ok: false, error: `No existe ninguna fila con id "${id}".` },
          };
        }

        let nextStock = target['Stock Actual'];
        if (args.stock_actual !== undefined && args.stock_actual !== null) {
          const parsed = Math.trunc(Number(args.stock_actual));
          if (!Number.isFinite(parsed) || parsed < 0) {
            return {
              summaryLabel: 'Stock negativo rechazado',
              result: { ok: false, error: 'Stock Actual nunca puede ser negativo.' },
            };
          }
          nextStock = parsed;
        }

        const nextUb =
          args.ubicacion !== undefined
            ? String(args.ubicacion).trim().toUpperCase()
            : target.Ubicación;
        const nextPos =
          args.posicion !== undefined
            ? String(args.posicion).trim().toUpperCase()
            : target.Posicion;
        const positionChanged =
          normalizeStr(nextUb) !== normalizeStr(target.Ubicación) ||
          normalizeStr(nextPos) !== normalizeStr(target.Posicion);
        const nextNivel = positionChanged
          ? resolveCatalogNivel(nextUb, nextPos, positionCatalog)
          : target.nivel;

        const nowTs = formatTimestamp();
        const updated: InventoryItem = {
          ...target,
          Ubicación: nextUb,
          Posicion: nextPos,
          nivel: nextNivel,
          Código: args.codigo !== undefined ? String(args.codigo).trim() : target.Código,
          Descripción:
            args.descripcion !== undefined ? String(args.descripcion).trim() : target.Descripción,
          'Fecha de Ingreso':
            args.fecha_ingreso !== undefined &&
            /^\d{4}-\d{2}-\d{2}$/.test(String(args.fecha_ingreso).trim())
              ? String(args.fecha_ingreso).trim()
              : target['Fecha de Ingreso'],
          'Fecha de Vencimiento':
            args.fecha_vencimiento !== undefined
              ? String(args.fecha_vencimiento).trim()
              : target['Fecha de Vencimiento'],
          'Stock Actual': nextStock,
          'Última Actualizacion': nowTs,
        };

        await putInventoryItem(updated);
        logUserActivity({
          modulo: 'Asistente IA',
          accion: 'Editar fila (IA)',
          ubicacion: updated.Ubicación,
          posicion: updated.Posicion,
          codigo: updated.Código,
          descripcion: updated.Descripción,
          cantidad: updated['Stock Actual'],
          detalle: `Editado por IA`,
        });
        ctx.onUpsertItem(updated);

        return {
          summaryLabel: `Editó registro ${updated.Ubicación} · ${updated.Posicion}`,
          result: {
            ok: true,
            ultima_actualizacion: nowTs,
            registro: summarizeItem(updated),
          },
        };
      }

      case 'mover_posicion_completa': {
        const ubOrigen = String(args.ubicacion_origen ?? '').trim().toUpperCase();
        const posOrigen = String(args.posicion_origen ?? '').trim().toUpperCase();
        const ubDestino = String(args.ubicacion_destino ?? '').trim().toUpperCase();
        const posDestino = String(args.posicion_destino ?? '').trim().toUpperCase();
        const incluirStockCero = args.incluir_stock_cero === true;
        const codigosFiltradosRaw = Array.isArray(args.codigos_filtrados)
          ? (args.codigos_filtrados as unknown[])
              .map((c) => String(c ?? '').trim())
              .filter(Boolean)
          : [];
        const codigosSet =
          codigosFiltradosRaw.length > 0 ? new Set(codigosFiltradosRaw) : null;

        if (!ubOrigen || !posOrigen || !ubDestino || !posDestino) {
          return {
            summaryLabel: 'Faltan datos de origen o destino',
            result: {
              ok: false,
              error:
                'Indicá ubicacion_origen, posicion_origen, ubicacion_destino y posicion_destino.',
            },
          };
        }

        if (
          normalizeStr(ubOrigen) === normalizeStr(ubDestino) &&
          normalizeStr(posOrigen) === normalizeStr(posDestino)
        ) {
          return {
            summaryLabel: 'Origen y destino idénticos',
            result: {
              ok: false,
              error: 'La posición de destino es igual a la posición de origen.',
            },
          };
        }

        const originMatches = items.filter((item) => {
          if (
            normalizeStr(item.Ubicación) !== normalizeStr(ubOrigen) ||
            normalizeStr(item.Posicion) !== normalizeStr(posOrigen)
          ) {
            return false;
          }
          if (!incluirStockCero && item['Stock Actual'] <= 0) {
            return false;
          }
          if (codigosSet && !codigosSet.has(item.Código.trim())) {
            return false;
          }
          return true;
        });

        if (originMatches.length === 0) {
          const allInOrigin = items.filter(
            (i) =>
              normalizeStr(i.Ubicación) === normalizeStr(ubOrigen) &&
              normalizeStr(i.Posicion) === normalizeStr(posOrigen)
          );
          return {
            summaryLabel: `Sin líneas para mover en ${ubOrigen} · ${posOrigen}`,
            result: {
              ok: false,
              error:
                allInOrigin.length > 0 && !incluirStockCero
                  ? `En ${ubOrigen} · ${posOrigen} hay ${allInOrigin.length} registro(s), pero todos tienen Stock Actual 0. Si querés moverlos igual, indicá incluir_stock_cero: true.`
                  : `No se encontraron líneas con stock en ${ubOrigen} · ${posOrigen}.`,
            },
          };
        }

        const destNivel = resolveCatalogNivel(ubDestino, posDestino, positionCatalog);
        const destNivelTexto = formatPlainNivel(destNivel, posDestino);
        const existingInDestBefore = items.filter(
          (i) =>
            normalizeStr(i.Ubicación) === normalizeStr(ubDestino) &&
            normalizeStr(i.Posicion) === normalizeStr(posDestino) &&
            i['Stock Actual'] > 0
        );

        const nowTs = formatTimestamp();
        const updatedBatch: InventoryItem[] = originMatches.map((item) => ({
          ...item,
          Ubicación: ubDestino,
          Posicion: posDestino,
          nivel: destNivel,
          'Última Actualizacion': nowTs,
        }));

        await putInventoryItemsBatch(updatedBatch);
        if (ctx.onUpsertItemsBatch) {
          ctx.onUpsertItemsBatch(updatedBatch);
        } else {
          for (const updated of updatedBatch) {
            ctx.onUpsertItem(updated);
          }
        }

        const totalUnitsMoved = updatedBatch.reduce((acc, i) => acc + i['Stock Actual'], 0);
        const distinctSkus = new Set(updatedBatch.map((i) => i.Código.trim())).size;
        logUserActivity({
          modulo: 'Asistente IA',
          accion: 'Trasladar posición (IA)',
          ubicacion: ubDestino,
          posicion: posDestino,
          codigo:
            updatedBatch.length === 1
              ? updatedBatch[0].Código
              : `VARIOS (${distinctSkus} cód.)`,
          descripcion:
            updatedBatch.length === 1
              ? updatedBatch[0].Descripción
              : `Traslado IA de ${updatedBatch.length} líneas`,
          cantidad: totalUnitsMoved,
          detalle: `Origen: ${ubOrigen} · ${posOrigen} → Destino: ${ubDestino} · ${posDestino}`,
        });

        return {
          summaryLabel: `Trasladó ${updatedBatch.length} líneas de ${ubOrigen} · ${posOrigen} → ${ubDestino} · ${posDestino}`,
          result: {
            ok: true,
            origen: `${ubOrigen} · ${posOrigen}`,
            destino: `${ubDestino} · ${posDestino}`,
            nivel_destino: destNivelTexto,
            lineas_movidas: updatedBatch.length,
            skus_distintos_movidos: distinctSkus,
            unidades_totales_movidas: totalUnitsMoved,
            lineas_previas_en_destino: existingInDestBefore.length,
            fechas_conservadas: true,
            ultima_actualizacion: nowTs,
            muestra_lineas_movidas: updatedBatch.slice(0, 10).map(summarizeItem),
          },
        };
      }

      case 'analizar_deposito_completo': {
        const enfoque = String(args.enfoque ?? 'general').toLowerCase();
        const diasSinRotacion = Math.max(
          7,
          Math.min(365, Math.trunc(Number(args.dias_sin_rotacion) || 30))
        );
        const limite = Math.min(40, Math.max(5, Math.trunc(Number(args.limite) || 15)));

        const now = new Date();
        const nowMs = now.getTime();
        const activeItems = items.filter((i) => i['Stock Actual'] > 0);
        const totalUnits = activeItems.reduce((acc, i) => acc + i['Stock Actual'], 0);
        const distinctSkus = new Set(activeItems.map((i) => i.Código.trim())).size;

        // Ocupación por nivel (etiquetas limpias en español)
        const levelBuckets = new Map<
          string,
          { nivel: string; lineas: number; unidades: number; posiciones: Set<string> }
        >();
        const occupiedPosKeys = new Set<string>();

        for (const item of activeItems) {
          const posKey = `${normalizeStr(item.Ubicación)}||${normalizeStr(item.Posicion)}`;
          occupiedPosKeys.add(posKey);
          const nivelLabel = formatPlainNivel(item.nivel, item.Posicion);
          const bucket = levelBuckets.get(nivelLabel) ?? {
            nivel: nivelLabel,
            lineas: 0,
            unidades: 0,
            posiciones: new Set<string>(),
          };
          bucket.lineas += 1;
          bucket.unidades += item['Stock Actual'];
          bucket.posiciones.add(posKey);
          levelBuckets.set(nivelLabel, bucket);
        }

        const totalCatalogPositions = positionCatalog.length;
        let freeCatalogPositionsCount = 0;
        const freeByAisle = new Map<string, number>();
        for (const slot of positionCatalog) {
          const key = `${normalizeStr(slot.ubicacion)}||${normalizeStr(slot.posicion)}`;
          if (!occupiedPosKeys.has(key)) {
            freeCatalogPositionsCount += 1;
            const ub = slot.ubicacion.trim().toUpperCase();
            freeByAisle.set(ub, (freeByAisle.get(ub) ?? 0) + 1);
          }
        }

        // Auditoría completa de pasillos, FIFO y nichos
        const audit = buildAisleAuditReport(items, positionCatalog);

        // Vencimientos
        const withExpiry = activeItems
          .filter((i) => i['Fecha de Vencimiento'].trim() !== '')
          .map((item) => ({
            item,
            dias: getDaysUntilExpiry(item['Fecha de Vencimiento'], now),
          }))
          .filter((e) => e.dias !== null)
          .sort((a, b) => (a.dias ?? 99999) - (b.dias ?? 99999));

        const vencidos = withExpiry.filter((e) => (e.dias ?? 0) < 0);
        const vencen30 = withExpiry.filter((e) => (e.dias ?? 0) >= 0 && (e.dias ?? 0) <= 30);
        const vencen60 = withExpiry.filter((e) => (e.dias ?? 0) > 30 && (e.dias ?? 0) <= 60);
        const vencen90 = withExpiry.filter((e) => (e.dias ?? 0) > 60 && (e.dias ?? 0) <= 90);

        // Alertas activas
        const allAlerts = items.filter((i) => Boolean(i.alertaActiva));
        const depositoAlerts = allAlerts.filter((i) => isDepositoWithdrawalAlert(i));
        const inconsistencyAlerts = allAlerts.filter((i) => !isDepositoWithdrawalAlert(i));

        // Posiciones provisorias
        const provisionalItems = activeItems.filter((i) => isProvisionalPosition(i.Posicion));
        const provisionalByAisle = new Map<string, { lineas: number; unidades: number }>();
        for (const item of provisionalItems) {
          const ub = item.Ubicación.trim().toUpperCase();
          const cur = provisionalByAisle.get(ub) ?? { lineas: 0, unidades: 0 };
          cur.lineas += 1;
          cur.unidades += item['Stock Actual'];
          provisionalByAisle.set(ub, cur);
        }

        // Rotación / mercadería sin movimiento
        const stagnantItems = activeItems
          .map((item) => ({ item, diasSinMovimiento: getDaysSinceActivity(item, nowMs) }))
          .filter(
            (entry) =>
              entry.diasSinMovimiento !== null && entry.diasSinMovimiento >= diasSinRotacion
          )
          .sort((a, b) => (b.diasSinMovimiento ?? 0) - (a.diasSinMovimiento ?? 0));

        // Reposiciones programadas y bajadas de altura
        const loweringAlerts = buildLevel2MuleroAlerts(
          items,
          scheduledReplenishments,
          externalReplenisherRules
        );
        const pendingLowerings = loweringAlerts.filter((a) => !a.confirmada && !a.cancelada);

        // Recomendaciones prioritarias accionables basadas en datos reales
        const recomendaciones: Array<{
          prioridad: 'ALTA' | 'MEDIA' | 'MEJORA';
          categoria: string;
          detalle: string;
        }> = [];

        if (vencidos.length > 0 || vencen30.length > 0) {
          recomendaciones.push({
            prioridad: 'ALTA',
            categoria: 'Vencimientos',
            detalle: `Hay ${vencidos.length} lote(s) vencido(s) y ${vencen30.length} por vencer en <= 30 días. Priorizá retiro/revisión inmediata en FEFO.`,
          });
        }
        if (audit.stats.oldInDepositoCount > 0 || audit.stats.oldInP811Count > 0) {
          recomendaciones.push({
            prioridad: 'ALTA',
            categoria: 'Desvíos FIFO entre zonas',
            detalle: `Se detectaron ${audit.stats.oldInDepositoCount} SKU(s) con lote más viejo en Depósito y ${audit.stats.oldInP811Count} en Pasillos 8-11 mientras hay lotes más nuevos en Pasillos 1-7. Conviene bajar o reubicar lo más antiguo primero.`,
          });
        }
        if (audit.stats.invertedLevelCount > 0) {
          recomendaciones.push({
            prioridad: 'ALTA',
            categoria: 'Niveles invertidos',
            detalle: `Hay ${audit.stats.invertedLevelCount} SKU(s) con el lote más antiguo en niveles altos mientras el más nuevo está abajo. Conviene bajar los lotes viejos a Piso o Primer nivel.`,
          });
        }
        if (pendingLowerings.length > 0) {
          recomendaciones.push({
            prioridad: 'ALTA',
            categoria: 'Bajadas de altura programadas',
            detalle: `Hay ${pendingLowerings.length} posición(es) en altura pendientes de bajar para reposiciones agendadas o repositores externos.`,
          });
        }
        if (provisionalItems.length > 0) {
          recomendaciones.push({
            prioridad: 'MEDIA',
            categoria: 'Posiciones provisorias',
            detalle: `Existen ${provisionalItems.length} línea(s) (${provisionalItems
              .reduce((a, b) => a + b['Stock Actual'], 0)
              .toLocaleString('es-AR')} u.) en posiciones PROVISORIA pendientes de ubicación definitiva.`,
          });
        }
        if (audit.stats.outOfNicheP17Count > 0) {
          recomendaciones.push({
            prioridad: 'MEDIA',
            categoria: 'Mercadería fuera de nicho (Pasillos 1-7)',
            detalle: `Se encontraron ${audit.stats.outOfNicheP17Count} lote(s) en Pasillos 1-7 fuera de su pasillo hogar de Rubro + Marca${
              audit.stats.p17CohesionPct !== null
                ? ` (cohesión actual P1-7: ${audit.stats.p17CohesionPct}%)`
                : ''
            }. Podés mover posiciones completas en bloque para reagrupar nichos.`,
          });
        }
        if (audit.stats.scatteredP811Count > 0) {
          recomendaciones.push({
            prioridad: 'MEJORA',
            categoria: 'Nichos dispersos en Pasillos 8-11',
            detalle: `Hay ${audit.stats.scatteredP811Count} nicho(s) repartidos en varios pasillos del 8 al 11 que se pueden consolidar en su pasillo dominante.`,
          });
        }
        if (allAlerts.length > 0) {
          recomendaciones.push({
            prioridad: 'MEDIA',
            categoria: 'Alertas activas en Control',
            detalle: `Hay ${allAlerts.length} alerta(s) activa(s) (${depositoAlerts.length} retiros de Depósito y ${inconsistencyAlerts.length} inconsistencias).`,
          });
        }
        if (stagnantItems.length > 0) {
          recomendaciones.push({
            prioridad: 'MEJORA',
            categoria: 'Baja rotación',
            detalle: `${stagnantItems.length} lote(s) llevan ${diasSinRotacion}+ días sin actualización ni movimiento. Evaluá subir stock inmovilizado a niveles superiores para liberar Piso.`,
          });
        }

        const isGeneral = enfoque === 'general';
        const sampleLimit = isGeneral ? Math.min(8, limite) : limite;

        const payload: Record<string, unknown> = {
          enfoque,
          resumen_global: {
            total_filas_base: items.length,
            lineas_con_stock: activeItems.length,
            unidades_totales: totalUnits,
            skus_distintos_con_stock: distinctSkus,
            posiciones_ocupadas: occupiedPosKeys.size,
            posiciones_catalogo_total: totalCatalogPositions,
            posiciones_catalogo_libres: freeCatalogPositionsCount,
            cohesion_nichos_p1_7_pct: audit.stats.p17CohesionPct,
            por_nivel: Array.from(levelBuckets.values()).map((b) => ({
              nivel: b.nivel,
              lineas: b.lineas,
              unidades: b.unidades,
              posiciones_ocupadas: b.posiciones.size,
            })),
          },
          indicadores_control: {
            desvios_fifo_total: audit.fifoViolations.length,
            mas_viejo_en_deposito: audit.stats.oldInDepositoCount,
            mas_viejo_en_p8_11: audit.stats.oldInP811Count,
            niveles_invertidos: audit.stats.invertedLevelCount,
            solo_en_deposito: audit.stats.onlyInDepositoCount,
            fuera_de_nicho_p1_7: audit.stats.outOfNicheP17Count,
            nichos_dispersos_p8_11: audit.stats.scatteredP811Count,
            lotes_vencidos: vencidos.length,
            lotes_vencen_30d: vencen30.length,
            lotes_vencen_31_60d: vencen60.length,
            lotes_vencen_61_90d: vencen90.length,
            alertas_activas_total: allAlerts.length,
            alertas_retiro_deposito: depositoAlerts.length,
            alertas_inconsistencia: inconsistencyAlerts.length,
            lineas_provisorias: provisionalItems.length,
            lotes_sin_movimiento_mas_de_dias: {
              dias_umbral: diasSinRotacion,
              cantidad: stagnantItems.length,
            },
            bajadas_altura_pendientes: pendingLowerings.length,
            reposiciones_agendadas: scheduledReplenishments.length,
            reglas_repositores_externos: externalReplenisherRules.filter((r) => r.activo).length,
          },
          recomendaciones_prioritarias: recomendaciones,
        };

        if (isGeneral || enfoque === 'capacidad') {
          payload.resumen_por_pasillo = audit.aisleSummaries.map((a) => ({
            ubicacion: a.ubicacion,
            lineas_activas: a.activeLots,
            unidades: a.totalUnits,
            skus_distintos: a.distinctSkus,
            posiciones_ocupadas: a.occupiedPositions,
            posiciones_catalogo: a.totalCatalogPositions,
            posiciones_libres: a.emptyPositions,
            cohesion_pct: a.cohesionPct,
            provisorias: a.provisionalLots,
            fuera_de_nicho: a.outOfNicheLots,
            desvios_fifo: a.fifoIssuesCount,
            principales_nichos: a.topNiches.slice(0, 3).map((n) => `${n.label} (${n.lots} lotes)`),
          }));
        }

        if (isGeneral || enfoque === 'fifo') {
          payload.desvios_fifo = audit.fifoViolations.slice(0, sampleLimit).map((v) => ({
            tipo: getFifoViolationLabel(v.type),
            severidad: v.severity,
            codigo: v.codigo,
            descripcion: v.descripcion,
            nicho: v.nicheLabel,
            lote_mas_viejo: {
              ubicacion: v.oldestLot.Ubicación,
              posicion: v.oldestLot.Posicion,
              nivel: formatPlainNivel(v.oldestLot.nivel, v.oldestLot.Posicion),
              fecha_ingreso: v.oldestLot['Fecha de Ingreso'],
              stock: v.oldestLot['Stock Actual'],
            },
            lote_mas_nuevo_referencia: v.newerLot
              ? {
                  ubicacion: v.newerLot.Ubicación,
                  posicion: v.newerLot.Posicion,
                  nivel: formatPlainNivel(v.newerLot.nivel, v.newerLot.Posicion),
                  fecha_ingreso: v.newerLot['Fecha de Ingreso'],
                  stock: v.newerLot['Stock Actual'],
                }
              : null,
            diferencia_dias: v.daysDifference,
            recomendacion: v.recommendation,
          }));
        }

        if (isGeneral || enfoque === 'nichos') {
          payload.fuera_de_nicho_p1_7 = audit.outOfNicheViolations
            .slice(0, sampleLimit)
            .map((v) => ({
              codigo: v.item.Código,
              descripcion: v.item.Descripción,
              nicho: v.nicheLabel,
              ubicacion_actual: `${v.currentAisle} · ${v.item.Posicion}`,
              pasillo_hogar_esperado: v.expectedAisle,
              stock: v.item['Stock Actual'],
              recomendacion: v.recommendation,
            }));
          payload.nichos_dispersos_p8_11 = audit.scatteredP811Violations
            .slice(0, sampleLimit)
            .map((v) => ({
              nicho: v.nicheLabel,
              pasillo_dominante: v.dominantAisle,
              distribucion: v.aisles,
              recomendacion: v.recommendation,
            }));
        }

        if (isGeneral || enfoque === 'vencimientos') {
          payload.proximos_vencimientos = withExpiry.slice(0, sampleLimit).map((e) => ({
            ...summarizeItem(e.item),
            dias_para_vencer: e.dias,
          }));
        }

        if (isGeneral || enfoque === 'rotacion') {
          payload.lotes_sin_rotacion = stagnantItems.slice(0, sampleLimit).map((e) => ({
            ...summarizeItem(e.item),
            dias_sin_movimiento: e.diasSinMovimiento,
          }));
        }

        if (isGeneral || enfoque === 'alertas') {
          payload.alertas_activas_detalle = allAlerts.slice(0, sampleLimit).map((a) => ({
            ...summarizeItem(a),
            tipo_alerta: isDepositoWithdrawalAlert(a) ? 'Retiro de Depósito' : 'Inconsistencia',
            alertaFecha: a.alertaFecha || null,
          }));
        }

        if (isGeneral || enfoque === 'provisorias') {
          payload.provisorias_resumen_por_pasillo = Array.from(provisionalByAisle.entries()).map(
            ([ubicacion, data]) => ({ ubicacion, ...data })
          );
          payload.provisorias_detalle = provisionalItems.slice(0, sampleLimit).map(summarizeItem);
        }

        if (isGeneral || enfoque === 'bajadas') {
          payload.bajadas_altura_pendientes = pendingLowerings.slice(0, sampleLimit).map((b) => ({
            origen: b.source === 'EXTERNO_PREVISTO' ? 'Repositor externo' : 'Reposición programada',
            fecha: b.fechaProgramada,
            turno: b.turno,
            responsable: b.responsable,
            alcance: b.scopeLabel,
            ubicacion: b.item.Ubicación,
            posicion: b.item.Posicion,
            nivel: formatPlainNivel(b.nivel, b.item.Posicion),
            codigo: b.item.Código,
            descripcion: b.item.Descripción,
            stock: b.item['Stock Actual'],
          }));
        }

        return {
          summaryLabel: `Analizó depósito completo (enfoque: ${enfoque})`,
          result: payload,
        };
      }

      case 'consultar_filtros_avanzados': {
        const marca = normalizeStr(args.marca);
        const submarca = normalizeStr(args.submarca);
        const rubro = normalizeStr(args.rubro);
        const subrubro = normalizeStr(args.subrubro);
        const ubicacion = normalizeStr(args.ubicacion);
        const posicion = normalizeStr(args.posicion);
        const texto = normalizeStr(args.texto);
        const soloConStock = args.solo_con_stock !== false;
        const soloAlertas = args.solo_alertas === true;
        const soloProvisorias = args.solo_provisorias === true;
        const soloPosicionesLibres = args.solo_posiciones_libres === true;
        const nivelFiltro =
          args.nivel !== undefined && args.nivel !== null && String(args.nivel).trim() !== ''
            ? Math.trunc(Number(args.nivel))
            : null;
        const limite = Math.min(50, Math.max(1, Math.trunc(Number(args.limite) || 25)));

        // Caso especial: listar posiciones vacías reales del catálogo Posiciones
        if (soloPosicionesLibres) {
          const occupied = new Set<string>();
          for (const item of items) {
            if (item['Stock Actual'] > 0) {
              occupied.add(`${normalizeStr(item.Ubicación)}||${normalizeStr(item.Posicion)}`);
            }
          }

          const freeSlots = positionCatalog.filter((slot) => {
            const key = `${normalizeStr(slot.ubicacion)}||${normalizeStr(slot.posicion)}`;
            if (occupied.has(key)) return false;
            if (ubicacion && normalizeStr(slot.ubicacion) !== ubicacion) return false;
            if (posicion && !normalizeStr(slot.posicion).includes(posicion)) return false;
            if (nivelFiltro !== null && !Number.isNaN(nivelFiltro)) {
              const eff = getEffectiveNivel(slot.nivel, slot.posicion);
              if (eff !== nivelFiltro) return false;
            }
            return true;
          });

          const byAisle = new Map<string, number>();
          for (const s of freeSlots) {
            const u = s.ubicacion.trim().toUpperCase();
            byAisle.set(u, (byAisle.get(u) ?? 0) + 1);
          }

          return {
            summaryLabel: `Consultó posiciones libres (${freeSlots.length} disponibles)`,
            result: {
              total_posiciones_libres: freeSlots.length,
              total_catalogo: positionCatalog.length,
              por_ubicacion: Array.from(byAisle.entries())
                .sort((a, b) => a[0].localeCompare(b[0], 'es', { numeric: true }))
                .map(([ub, libres]) => ({ ubicacion: ub, posiciones_libres: libres })),
              posiciones_libres: freeSlots.slice(0, limite).map((s) => ({
                ubicacion: s.ubicacion,
                posicion: s.posicion,
                nivel: formatPlainNivel(s.nivel, s.posicion),
              })),
            },
          };
        }

        const tokens = texto ? texto.split(/\s+/).filter(Boolean) : [];
        const filtered = items
          .filter((item) => {
            if (soloConStock && item['Stock Actual'] <= 0) return false;
            if (soloAlertas && !item.alertaActiva) return false;
            if (soloProvisorias && !isProvisionalPosition(item.Posicion)) return false;
            if (ubicacion && normalizeStr(item.Ubicación) !== ubicacion) return false;
            if (posicion && normalizeStr(item.Posicion) !== posicion) return false;
            if (marca && !normalizeStr(item.MARCA).includes(marca)) return false;
            if (submarca && !normalizeStr(item.SUBMARCA).includes(submarca)) return false;
            if (rubro && !normalizeStr(item.RUBRO).includes(rubro)) return false;
            if (subrubro && !normalizeStr(item['SUB RUBRO']).includes(subrubro)) return false;
            if (nivelFiltro !== null && !Number.isNaN(nivelFiltro)) {
              const eff = getEffectiveNivel(item.nivel, item.Posicion);
              if (eff !== nivelFiltro) return false;
            }
            if (tokens.length > 0) {
              const hay = normalizeStr(
                `${item.Código} ${item.Descripción} ${item.MARCA ?? ''} ${item.SUBMARCA ?? ''} ${item.RUBRO ?? ''} ${item['SUB RUBRO'] ?? ''} ${item.Ubicación} ${item.Posicion}`
              );
              if (!tokens.every((t) => hay.includes(t))) return false;
            }
            return true;
          })
          .sort(compareFefoFifo);

        const totalUnits = filtered.reduce((acc, i) => acc + i['Stock Actual'], 0);
        const distinctSkus = new Set(filtered.map((i) => i.Código.trim())).size;
        const distinctPositions = new Set(
          filtered.map((i) => `${normalizeStr(i.Ubicación)}||${normalizeStr(i.Posicion)}`)
        ).size;

        const byUb = new Map<string, { lineas: number; unidades: number }>();
        const byBrand = new Map<string, { lineas: number; unidades: number }>();
        for (const item of filtered) {
          const u = item.Ubicación.trim().toUpperCase();
          const uEntry = byUb.get(u) ?? { lineas: 0, unidades: 0 };
          uEntry.lineas += 1;
          uEntry.unidades += item['Stock Actual'];
          byUb.set(u, uEntry);

          const m = (item.MARCA || 'SIN MARCA').trim().toUpperCase();
          const mEntry = byBrand.get(m) ?? { lineas: 0, unidades: 0 };
          mEntry.lineas += 1;
          mEntry.unidades += item['Stock Actual'];
          byBrand.set(m, mEntry);
        }

        return {
          summaryLabel: `Filtró inventario (${filtered.length} líneas · ${totalUnits.toLocaleString('es-AR')} u.)`,
          result: {
            lineas_encontradas: filtered.length,
            unidades_totales: totalUnits,
            skus_distintos: distinctSkus,
            posiciones_distintas: distinctPositions,
            desglose_por_ubicacion: Array.from(byUb.entries())
              .sort((a, b) => b[1].unidades - a[1].unidades)
              .slice(0, 12)
              .map(([ub, d]) => ({ ubicacion: ub, ...d })),
            desglose_por_marca: Array.from(byBrand.entries())
              .sort((a, b) => b[1].unidades - a[1].unidades)
              .slice(0, 12)
              .map(([m, d]) => ({ marca: m, ...d })),
            registros: filtered.slice(0, limite).map(summarizeItem),
          },
        };
      }

      case 'recomendar_ubicacion_ingreso': {
        const codigo = String(args.codigo ?? '').trim();
        const descripcion = String(args.descripcion ?? '').trim();
        const cantidad = Math.max(1, Math.trunc(Number(args.cantidad) || 1));
        const fechaVenc = String(args.fecha_vencimiento ?? '').trim();
        const pasilloPreferido = String(args.pasillo_preferido ?? 'TODAS').trim() || 'TODAS';

        if (!codigo) {
          return {
            summaryLabel: 'Código faltante para recomendación',
            result: {
              ok: false,
              error: 'Indicá el código del artículo para calcular la ubicación recomendada.',
            },
          };
        }

        const { plan } = generatePutawayPlan(
          [
            {
              rowId: `agent-putaway-${Date.now()}`,
              codigo,
              cantidad,
              descripcionExcel: descripcion,
              fechaVencimiento: /^\d{4}-\d{2}-\d{2}$/.test(fechaVenc) ? fechaVenc : '',
              mergedCount: 1,
            },
          ],
          items,
          'nicho_cascada',
          pasilloPreferido,
          positionCatalog,
          articleCatalog
        );

        const row = plan[0];
        if (!row) {
          return {
            summaryLabel: 'Sin recomendación disponible',
            result: { ok: false, error: 'No se pudo generar una recomendación de ubicación.' },
          };
        }

        return {
          summaryLabel: `Recomendó ingreso para ${codigo}`,
          result: {
            ok: true,
            codigo: row.codigo,
            descripcion: row.descripcion,
            cantidad_a_ingresar: row.cantidad,
            conocido_en_base: row.isKnownInDb,
            tiene_posicion_previa_en_altura: row.hasPriorHeightPosition,
            es_sugerencia_provisoria: row.isProvisionalSuggestion,
            stock_actual_en_deposito: row.totalWarehouseStock,
            nicho: row.nicheSummary || null,
            lote_mas_nuevo_actual: row.newestActiveSummary || null,
            opciones_recomendadas: row.candidates.slice(0, 6).map((c, idx) => ({
              prioridad: idx + 1,
              ubicacion: c.ubicacion,
              posicion: c.posicion,
              nivel: formatPlainNivel(c.nivel, c.posicion),
              etapa: c.stageLabel,
              motivo: c.reasonLabel,
              detalle: c.detailText,
              es_provisoria: Boolean(c.isProvisional),
              stock_actual_en_posicion: c.totalUnitsInPosition,
              skus_en_posicion: c.distinctSkusInPosition,
            })),
          },
        };
      }

      case 'consultar_inventario': {
        const tipoConsulta = String(args.tipo_consulta ?? 'resumen');
        const ubicacion = String(args.ubicacion ?? '').trim();
        const posicion = String(args.posicion ?? '').trim();
        const limite = Math.min(40, Math.max(1, Math.trunc(Number(args.limite) || 15)));

        if (tipoConsulta === 'por_posicion') {
          const filtered = items
            .filter((i) => {
              if (ubicacion && normalizeStr(i.Ubicación) !== normalizeStr(ubicacion)) return false;
              if (posicion && normalizeStr(i.Posicion) !== normalizeStr(posicion)) return false;
              return true;
            })
            .sort(compareFefoFifo);

          const withStock = filtered.filter((i) => i['Stock Actual'] > 0);
          return {
            summaryLabel: `Consultó posición ${ubicacion || 'todas'} ${
              posicion ? '· ' + posicion : ''
            }`.trim(),
            result: {
              total_encontrados: filtered.length,
              lineas_con_stock: withStock.length,
              stock_total_en_filtro: filtered.reduce((acc, i) => acc + i['Stock Actual'], 0),
              registros: filtered.slice(0, limite).map(summarizeItem),
            },
          };
        }

        if (tipoConsulta === 'proximos_vencer') {
          const now = new Date();
          const withExp = items
            .filter((i) => i['Stock Actual'] > 0 && i['Fecha de Vencimiento'].trim() !== '')
            .sort(compareFefoFifo);

          return {
            summaryLabel: `Consultó próximos a vencer (${withExp.length} lotes)`,
            result: {
              total_con_vencimiento_y_stock: withExp.length,
              lotes: withExp.slice(0, limite).map((item) => ({
                ...summarizeItem(item),
                dias_para_vencer: getDaysUntilExpiry(item['Fecha de Vencimiento'], now),
              })),
            },
          };
        }

        if (tipoConsulta === 'mas_antiguos') {
          const oldest = sortForPicking(
            items.filter(
              (i) => !ubicacion || normalizeStr(i.Ubicación) === normalizeStr(ubicacion)
            ),
            true
          );
          return {
            summaryLabel: 'Consultó lotes más antiguos (FIFO)',
            result: {
              total_con_stock: oldest.length,
              lotes: oldest.slice(0, limite).map(summarizeItem),
            },
          };
        }

        const ubicacionesCount = new Map<string, { registros: number; stock: number }>();
        let totalStock = 0;
        let conStock = 0;
        let conVencimiento = 0;

        for (const item of items) {
          totalStock += item['Stock Actual'];
          if (item['Stock Actual'] > 0) conStock++;
          if (item['Stock Actual'] > 0 && item['Fecha de Vencimiento']) conVencimiento++;
          const entry = ubicacionesCount.get(item.Ubicación) ?? { registros: 0, stock: 0 };
          entry.registros++;
          entry.stock += item['Stock Actual'];
          ubicacionesCount.set(item.Ubicación, entry);
        }

        return {
          summaryLabel: 'Consultó resumen del depósito',
          result: {
            total_registros: items.length,
            registros_con_stock: conStock,
            unidades_totales: totalStock,
            lotes_con_vencimiento_y_stock: conVencimiento,
            posiciones_en_catalogo: positionCatalog.length,
            ubicaciones: Array.from(ubicacionesCount.entries())
              .sort((a, b) => a[0].localeCompare(b[0], 'es', { numeric: true }))
              .map(([nombre, data]) => ({ ubicacion: nombre, ...data })),
          },
        };
      }

      case 'consultar_mi_actividad_hoy': {
        if (!ctx.fetchMyDailyActivity) {
          return {
            summaryLabel: 'Actividad diaria no disponible',
            result: {
              ok: false,
              error:
                'No hay conexión activa con Google Sheets para leer Registro_Bajadas y Registro_Actividad.',
            },
          };
        }
        const summary = await ctx.fetchMyDailyActivity();
        if (!summary) {
          return {
            summaryLabel: 'Sin sesión activa para actividad diaria',
            result: {
              ok: false,
              error: 'No se pudo identificar la cuenta Google activa para consultar tu actividad.',
            },
          };
        }
        return {
          summaryLabel: `Consultó actividad de hoy (${summary.totalAcciones} acciones en ${summary.pasillosVisitados.length} ubicaciones)`,
          result: {
            ok: true,
            fecha: summary.fecha,
            cuenta_google: summary.email,
            total_acciones_hoy: summary.totalAcciones,
            total_bajadas_hoy: summary.totalBajadas,
            cierre_ya_registrado_hoy: summary.alreadyClosedToday,
            resumen_por_tarea: summary.buckets.map((b) => ({
              tarea: b.accion,
              modulo: b.modulo,
              cantidad_veces: b.count,
              unidades_totales: b.totalUnits,
              por_pasillo: b.porPasillo.map((p) => ({
                ubicacion: p.ubicacion,
                posiciones: p.posiciones,
                veces: p.count,
              })),
            })),
            pasillos_y_posiciones_visitadas: summary.pasillosVisitados.map((p) => ({
              ubicacion: p.ubicacion,
              posiciones: p.posiciones,
              acciones: p.count,
            })),
            detalle_cronologico_hoy: summary.recentRows.slice(-40),
          },
        };
      }

      case 'registrar_cierre_diario': {
        if (!ctx.onSaveDailyClose) {
          return {
            summaryLabel: 'Cierre diario no disponible',
            result: {
              ok: false,
              error:
                'No hay conexión activa con Google Sheets para guardar en la hoja Cierre_Diario.',
            },
          };
        }
        const tareasAdicionales =
          String(args.tareas_adicionales ?? '').trim() || 'Sin tareas adicionales';
        const observaciones = String(args.observaciones ?? '').trim();

        const saved = await ctx.onSaveDailyClose({
          tareasAdicionales,
          observaciones,
        });

        if (!saved.ok) {
          return {
            summaryLabel: 'Error al guardar cierre diario',
            result: {
              ok: false,
              error: saved.error || 'No se pudo guardar el cierre diario en Google Sheets.',
            },
          };
        }

        return {
          summaryLabel: 'Guardó cierre diario en Cierre_Diario',
          result: {
            ok: true,
            hoja_guardada: 'Cierre_Diario',
            reflejado_en_actividad: 'Registro_Actividad',
            registro: saved.entry,
          },
        };
      }

      default:
        return {
          summaryLabel: `Herramienta desconocida: ${name}`,
          result: { error: `Herramienta "${name}" no soportada.` },
        };
    }
  } catch (err: unknown) {
    if (isSheetWriteCancelled(err)) {
      return {
        summaryLabel: 'Operación cancelada por el usuario',
        result: {
          ok: false,
          cancelado: true,
          mensaje: 'El usuario canceló la confirmación antes de escribir en Google Sheets.',
        },
      };
    }
    return {
      summaryLabel: 'Error al guardar en Google Sheets',
      result: {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : 'No se pudo completar la operación en Google Sheets.',
      },
    };
  }
}
