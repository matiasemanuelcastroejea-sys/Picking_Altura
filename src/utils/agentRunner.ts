import { executeAgentTool, type InventoryRuntimeContext } from './agentTools';
import { normalizeText } from './warehouseRules';

export interface AgentToolExecution {
  toolName: string;
  summaryLabel: string;
  result: Record<string, unknown>;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  toolExecution?: AgentToolExecution;
}

function formatNumber(n: unknown): string {
  const num = Number(n);
  return Number.isFinite(num) ? num.toLocaleString('es-AR') : String(n ?? '');
}

function summarizeToolResultAsText(
  toolName: string,
  result: Record<string, unknown>
): string {
  if (result.error) {
    return `No se pudo completar la acción: ${String(result.error)}`;
  }

  if (toolName === 'analizar_deposito_completo') {
    const res = result.resumen_global as Record<string, unknown> | undefined;
    const ind = result.indicadores_control as Record<string, unknown> | undefined;
    const recs = (result.recomendaciones_prioritarias as Array<Record<string, string>>) || [];
    const lines = [
      `**Diagnóstico integral de Picking_Altura_2.7**`,
      `• **${formatNumber(res?.lineas_con_stock)}** líneas activas · **${formatNumber(
        res?.unidades_totales
      )}** unidades · **${formatNumber(res?.skus_distintos_con_stock)}** SKUs distintos`,
      `• Posiciones ocupadas: **${formatNumber(
        res?.posiciones_ocupadas
      )}** / ${formatNumber(res?.posiciones_catalogo_total)} (**${formatNumber(
        res?.posiciones_catalogo_libres
      )}** libres)${
        res?.cohesion_nichos_p1_7_pct != null
          ? ` · Cohesión P1–7: **${res.cohesion_nichos_p1_7_pct}%**`
          : ''
      }`,
      `• Desvíos FIFO: **${formatNumber(ind?.desvios_fifo_total)}** (${formatNumber(
        ind?.mas_viejo_en_deposito
      )} en Depósito · ${formatNumber(ind?.niveles_invertidos)} niveles invertidos) · Bajadas pendientes: **${formatNumber(
        ind?.bajadas_altura_pendientes
      )}** · Alertas activas: **${formatNumber(ind?.alertas_activas_total)}**`,
    ];
    if (recs.length > 0) {
      lines.push('\n**Prioridades sugeridas:**');
      for (const rec of recs.slice(0, 4)) {
        lines.push(`• [${rec.prioridad}] **${rec.categoria}**: ${rec.detalle}`);
      }
    }
    return lines.join('\n');
  }

  if (toolName === 'buscar_producto') {
    const prio = result.posicion_prioritaria_extraccion as Record<string, unknown> | null;
    const backups = (result.posiciones_secundarias_respaldo as Array<Record<string, unknown>>) || [];
    if (!prio) {
      return `No se encontraron posiciones con stock disponible para el criterio buscado (${formatNumber(
        result.total_registros_encontrados
      )} registros totales en base).`;
    }
    const lines = [
      `**Posición prioritaria FEFO → FIFO:**`,
      `• **${prio.Ubicación} · ${prio.Posicion}**${
        prio.NivelTexto ? ` (${prio.NivelTexto})` : ''
      } — **${formatNumber(prio['Stock Actual'])} u.**`,
      `• ${prio.Descripción} (\`${prio.Código}\`) · Ingreso: ${prio['Fecha de Ingreso']}`,
      `• Stock total disponible: **${formatNumber(
        result.stock_total_disponible
      )} u.** en **${formatNumber(result.posiciones_con_stock)}** posición(es).`,
    ];
    if (backups.length > 0) {
      lines.push(
        `\nRespaldos inmediatos: ${backups
          .slice(0, 3)
          .map((b) => `${b.Ubicación} · ${b.Posicion} (${formatNumber(b['Stock Actual'])} u.)`)
          .join(' · ')}`
      );
    }
    return lines.join('\n');
  }

  if (toolName === 'consultar_filtros_avanzados') {
    if (result.total_posiciones_libres !== undefined) {
      const byUb = (result.por_ubicacion as Array<{ ubicacion: string; posiciones_libres: number }>) || [];
      return [
        `Hay **${formatNumber(result.total_posiciones_libres)}** posiciones libres sobre un catálogo de ${formatNumber(
          result.total_catalogo
        )}.`,
        byUb
          .slice(0, 8)
          .map((u) => `• **${u.ubicacion}**: ${u.posiciones_libres} libres`)
          .join('\n'),
      ].join('\n');
    }
    return `Se encontraron **${formatNumber(
      result.lineas_encontradas
    )}** líneas (**${formatNumber(result.unidades_totales)} u.**) en **${formatNumber(
      result.posiciones_distintas
    )}** posiciones distintas (**${formatNumber(result.skus_distintos)}** SKUs).`;
  }

  if (toolName === 'recomendar_ubicacion_ingreso') {
    const opts = (result.opciones_recomendadas as Array<Record<string, unknown>>) || [];
    const top = opts[0];
    if (!top) return 'No se encontraron candidatos de ubicación.';
    return [
      `**Mejor ubicación sugerida para ${result.descripcion} (\`${result.codigo}\`):**`,
      `• **${top.ubicacion} · ${top.posicion}** (${top.nivel}) — ${top.etapa}`,
      `• Motivo: ${top.reasonLabel || top.motivo}. ${top.detalle}`,
      result.nicho ? `• Nicho detectado: **${result.nicho}**` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  if (toolName === 'consultar_inventario') {
    if (result.total_registros !== undefined) {
      return `Base cargada con **${formatNumber(
        result.total_registros
      )}** registros (**${formatNumber(
        result.registros_con_stock
      )}** con stock · **${formatNumber(result.unidades_totales)} u.** totales · **${formatNumber(
        result.posiciones_en_catalogo
      )}** posiciones en catálogo).`;
    }
    return `Consulta completada con **${formatNumber(
      result.total_encontrados ?? result.total_con_stock ?? result.total_con_vencimiento_y_stock
    )}** resultados.`;
  }

  if (toolName === 'mover_posicion_completa') {
    return `Traslado confirmado: **${result.lineas_movidas}** línea(s) (**${formatNumber(
      result.unidades_totales_movidas
    )} u.**) movidas de **${result.origen}** → **${result.destino}** (${result.nivel_destino}), conservando fechas de ingreso/vencimiento.`;
  }

  if (toolName === 'registrar_movimiento_stock') {
    if (result.ok === false) {
      return String(result.mensaje || result.error || 'No se pudo registrar el movimiento.');
    }
    return `Movimiento registrado correctamente. Stock actualizado: **${formatNumber(
      result.stock_nuevo ?? (result.registro as Record<string, unknown>)?.['Stock Actual']
    )} u.**${result.alerta_deposito_generada ? ' (se generó alerta de retiro de Depósito)' : ''}.`;
  }

  return 'Operación completada.';
}

function inferLocalToolCall(prompt: string): { name: string; args: Record<string, unknown> } {
  const norm = normalizeText(prompt);

  // 1. Putaway recommendation: "recomendar ingreso 779..."
  const codeMatch = prompt.match(/\b(\d{6,14})\b/);
  if (
    codeMatch &&
    (norm.includes('RECOMEND') || norm.includes('DONDE INGRES') || norm.includes('UBICAR'))
  ) {
    const qtyMatch = prompt.match(/\b(?:x|cant(?:idad)?|unidades?)\s*(\d+)\b/i);
    return {
      name: 'recomendar_ubicacion_ingreso',
      args: {
        codigo: codeMatch[1],
        cantidad: qtyMatch ? Number(qtyMatch[1]) : 12,
      },
    };
  }

  // 2. Move complete position: "mover PASILLO 2 A1 a PASILLO 4 B3"
  const moveMatch = norm.match(
    /MOVER\s+(PASILLO\s*\d+|DEPOSITO)\s+([A-Z0-9-]+)\s+(?:A|HACIA|->)\s+(PASILLO\s*\d+|DEPOSITO)\s+([A-Z0-9-]+)/
  );
  if (moveMatch) {
    return {
      name: 'mover_posicion_completa',
      args: {
        ubicacion_origen: moveMatch[1],
        posicion_origen: moveMatch[2],
        ubicacion_destino: moveMatch[3],
        posicion_destino: moveMatch[4],
      },
    };
  }

  // 3. Free positions query
  if (norm.includes('LIBRE') || norm.includes('VACIA') || norm.includes('DISPONIBLE')) {
    const aisleMatch = norm.match(/(PASILLO\s*\d+|DEPOSITO)/);
    const nivelMatch = norm.match(/NIVEL\s*(\d)/);
    return {
      name: 'consultar_filtros_avanzados',
      args: {
        solo_posiciones_libres: true,
        ...(aisleMatch ? { ubicacion: aisleMatch[1] } : {}),
        ...(nivelMatch ? { nivel: Number(nivelMatch[1]) } : {}),
        limite: 25,
      },
    };
  }

  // 4. Full warehouse audit focuses
  if (norm.includes('FIFO') || norm.includes('DESVIO') || norm.includes('INVERTID')) {
    return { name: 'analizar_deposito_completo', args: { enfoque: 'fifo', limite: 15 } };
  }
  if (norm.includes('NICHO') || norm.includes('COHESION') || norm.includes('DISPERS')) {
    return { name: 'analizar_deposito_completo', args: { enfoque: 'nichos', limite: 15 } };
  }
  if (norm.includes('BAJADA') || norm.includes('MULERO') || norm.includes('REPOSICION')) {
    return { name: 'analizar_deposito_completo', args: { enfoque: 'bajadas', limite: 15 } };
  }
  if (norm.includes('ALERTA')) {
    return { name: 'analizar_deposito_completo', args: { enfoque: 'alertas', limite: 15 } };
  }
  if (norm.includes('VENC') || norm.includes('FEFO')) {
    return { name: 'analizar_deposito_completo', args: { enfoque: 'vencimientos', limite: 15 } };
  }
  if (norm.includes('ROTACION') || norm.includes('INMOVIL') || norm.includes('SIN MOVIMIENTO')) {
    return { name: 'analizar_deposito_completo', args: { enfoque: 'rotacion', limite: 15 } };
  }
  if (norm.includes('CAPACIDAD') || norm.includes('OCUPACION') || norm.includes('PASILLOS')) {
    return { name: 'analizar_deposito_completo', args: { enfoque: 'capacidad', limite: 20 } };
  }
  if (norm.includes('ANALIZ') || norm.includes('DIAGNOST') || norm.includes('AUDITOR') || norm.includes('ESTADO')) {
    return { name: 'analizar_deposito_completo', args: { enfoque: 'general', limite: 12 } };
  }

  // 5. Query by position
  const posMatch = norm.match(/(PASILLO\s*\d+|DEPOSITO)\s+([A-Z]{1,3}\d{1,3}|TECHO)/);
  if (posMatch) {
    return {
      name: 'consultar_inventario',
      args: {
        tipo_consulta: 'por_posicion',
        ubicacion: posMatch[1],
        posicion: posMatch[2],
      },
    };
  }

  // 6. Barcode search
  if (codeMatch) {
    return {
      name: 'buscar_producto',
      args: { codigo: codeMatch[1] },
    };
  }

  // 7. Summary
  if (norm.includes('RESUMEN') || norm.includes('TOTAL')) {
    return { name: 'consultar_inventario', args: { tipo_consulta: 'resumen' } };
  }

  // 8. Default: product search by cleaned text
  const cleanedQuery = prompt
    .replace(/^(buscar|busca|donde esta|dónde está|stock de|cuanto hay de|hay)\s+/i, '')
    .trim();
  return {
    name: 'buscar_producto',
    args: { descripcion: cleanedQuery || prompt },
  };
}

export async function runAgentPrompt(
  prompt: string,
  ctx: InventoryRuntimeContext
): Promise<{
  reply: string;
  toolExecution?: AgentToolExecution;
}> {
  // Try Vercel serverless Gemini agent endpoint first when deployed on Vercel
  if (import.meta.env.PROD || import.meta.env.VITE_ENABLE_SERVERLESS_AGENT === 'true') {
    try {
      const res = await fetch('/api/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.toolCall?.name) {
          const exec = await executeAgentTool(
            data.toolCall.name,
            data.toolCall.args || {},
            ctx
          );
          return {
            reply:
              data.preface || summarizeToolResultAsText(data.toolCall.name, exec.result),
            toolExecution: {
              toolName: data.toolCall.name,
              summaryLabel: exec.summaryLabel,
              result: exec.result,
            },
          };
        }
        if (data.reply) {
          return { reply: data.reply };
        }
      }
    } catch {
      // Fall back seamlessly to local deterministic tool execution
    }
  }

  const inferred = inferLocalToolCall(prompt);
  const exec = await executeAgentTool(inferred.name, inferred.args, ctx);
  return {
    reply: summarizeToolResultAsText(inferred.name, exec.result),
    toolExecution: {
      toolName: inferred.name,
      summaryLabel: exec.summaryLabel,
      result: exec.result,
    },
  };
}
