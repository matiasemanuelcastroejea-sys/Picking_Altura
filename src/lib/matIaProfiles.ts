import type {
  InventoryItem,
  MatIaUserProfile,
  MatIaUserRole,
  UserDailyActionBucket,
  UserDailyActivitySummary,
  UserDailyAisleDetail,
} from '../types';
import { getDaysUntilExpiry } from './fifo';
import type { GroupedMuleroAlert } from './replenishmentSchedule';
import { isProvisionalPosition } from './warehouseRules';

export const USERS_MATIA_SHEET_TITLE = 'Usuarios_MatIA';
export const DAILY_CLOSE_SHEET_TITLE = 'Cierre_Diario';

export const USERS_MATIA_HEADERS = [
  'Gmail',
  'Nombre',
  'Rol',
  'Zona / Pasillos (Opcional)',
  'Turno (Opcional)',
  'Hora Cierre',
  'Notas / Tareas del Día',
  'Activo',
] as const;

export const DAILY_CLOSE_HEADERS = [
  'Fecha',
  'Hora',
  'Usuario',
  'Cuenta Google',
  'Rol',
  'Resumen App',
  'Pasillos / Posiciones',
  'Tareas Adicionales Declaradas',
  'Observaciones',
] as const;

function normalizeText(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normalizeEmail(raw: unknown): string {
  return String(raw ?? '').trim().toLowerCase();
}

export function getRoleDisplayLabel(role: MatIaUserRole): string {
  switch (role) {
    case 'MULERO':
      return 'Mulero';
    case 'ENCARGADO':
      return 'Encargado';
    case 'REPOSITOR':
      return 'Repositor';
    default:
      return 'Operador';
  }
}

function parseRole(raw: unknown): MatIaUserRole {
  const s = normalizeText(raw);
  if (s.includes('muler') || s.includes('altura') || s.includes('autoelev')) return 'MULERO';
  if (s.includes('encarg') || s.includes('admin') || s.includes('superv') || s.includes('jefe')) {
    return 'ENCARGADO';
  }
  if (s.includes('repos') || s.includes('gondol')) return 'REPOSITOR';
  return 'GENERAL';
}

function parseCloseTime(raw: unknown, role: MatIaUserRole): string {
  const s = String(raw ?? '').trim();
  if (!s) {
    // Por defecto los muleros tienen cierre sugerido a las 17:00 salvo que indiquen "NO" o "-"
    return role === 'MULERO' ? '17:00' : '';
  }
  const lower = normalizeText(s);
  if (lower === 'no' || lower === '-' || lower === 'ninguno' || lower === 'off') {
    return '';
  }
  const match = s.match(/^(\d{1,2})(?::(\d{2}))?/);
  if (!match) return role === 'MULERO' ? '17:00' : '';
  const hh = Math.min(23, Math.max(0, Number.parseInt(match[1], 10)));
  const mm = Math.min(59, Math.max(0, Number.parseInt(match[2] ?? '0', 10)));
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function parseActiveFlag(raw: unknown): boolean {
  const s = normalizeText(raw);
  if (!s) return true;
  if (s === 'no' || s === 'false' || s === '0' || s === 'inactivo' || s === 'pausado') {
    return false;
  }
  return true;
}

/**
 * Parsea la pestaña `Usuarios_MatIA` de Google Sheets en una lista de perfiles de usuario.
 * Tolera cualquier orden razonable de columnas por cabecera o el orden estándar A:H.
 */
export function parseMatIaUsersFromSheetMatrix(matrix: unknown[][]): MatIaUserProfile[] {
  if (!matrix || matrix.length < 2) return [];

  const headers = (matrix[0] ?? []).map(normalizeText);
  const findCol = (patterns: RegExp[], fallback: number): number => {
    const idx = headers.findIndex((h) => patterns.some((rx) => rx.test(h)));
    return idx >= 0 ? idx : fallback;
  };

  const colGmail = findCol([/gmail|correo|email|cuenta/], 0);
  const colNombre = findCol([/nombre|apodo|usuario/], 1);
  const colRol = findCol([/^rol$|puesto|perfil|funcion/], 2);
  const colZona = findCol([/zona|pasillo|sector|marca/], 3);
  const colTurno = findCol([/turno|horario/], 4);
  const colHoraCierre = findCol([/cierre|hora/], 5);
  const colNotas = findCol([/nota|tarea|indicacion|consigna/], 6);
  const colActivo = findCol([/activo|estado/], 7);

  const byEmail = new Map<string, MatIaUserProfile>();

  for (let r = 1; r < matrix.length; r++) {
    const row = matrix[r];
    if (!row || row.length === 0) continue;
    const gmail = normalizeEmail(row[colGmail]);
    if (!gmail || !gmail.includes('@')) continue;

    const rol = parseRole(row[colRol]);
    const nombreRaw = String(row[colNombre] ?? '').trim();
    const nombre = nombreRaw || gmail.split('@')[0];
    const zonaRaw = String(row[colZona] ?? '').trim();
    const zona = normalizeText(zonaRaw) === 'todos' ? '' : zonaRaw;
    const turno = String(row[colTurno] ?? '').trim();
    const horaCierre = parseCloseTime(row[colHoraCierre], rol);
    const notasDelDia = String(row[colNotas] ?? '').trim();
    const activo = parseActiveFlag(row[colActivo]);

    byEmail.set(gmail, {
      gmail,
      nombre,
      rol,
      zona,
      turno,
      horaCierre,
      notasDelDia,
      activo,
    });
  }

  return Array.from(byEmail.values());
}

export function findMatIaUserProfile(
  profiles: MatIaUserProfile[],
  email?: string | null
): MatIaUserProfile | null {
  const target = normalizeEmail(email);
  if (!target) return null;
  return profiles.find((p) => p.activo && normalizeEmail(p.gmail) === target) ?? null;
}

export function isAfterCloseTime(horaCierre: string, now: Date = new Date()): boolean {
  const trimmed = String(horaCierre ?? '').trim();
  const match = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return false;
  const targetMinutes = Number.parseInt(match[1], 10) * 60 + Number.parseInt(match[2], 10);
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  return currentMinutes >= targetMinutes;
}

export function getDailyCloseLocalStorageKey(
  spreadsheetId: string,
  email: string,
  todayISO: string
): string {
  return `mat_ia_daily_close_v1:${spreadsheetId}:${normalizeEmail(email)}:${todayISO}`;
}

export function hasLocalDailyCloseDone(
  spreadsheetId: string,
  email: string,
  todayISO: string
): boolean {
  try {
    return (
      window.localStorage.getItem(
        getDailyCloseLocalStorageKey(spreadsheetId, email, todayISO)
      ) === 'done'
    );
  } catch {
    return false;
  }
}

export function markLocalDailyCloseDone(
  spreadsheetId: string,
  email: string,
  todayISO: string
): void {
  try {
    window.localStorage.setItem(
      getDailyCloseLocalStorageKey(spreadsheetId, email, todayISO),
      'done'
    );
  } catch {
    // Ignore storage quota errors
  }
}

function normalizeSheetDateToISO(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (slash) {
    return `${slash[3]}-${slash[2].padStart(2, '0')}-${slash[1].padStart(2, '0')}`;
  }
  return s;
}

function addPositionToAisleMap(
  map: Map<string, { ubicacion: string; posiciones: Set<string>; count: number }>,
  ubicacionRaw: string,
  posicionRaw: string
): void {
  const ub = ubicacionRaw.trim().toUpperCase();
  const pos = posicionRaw.trim().toUpperCase();
  if (!ub && !pos) return;
  const key = ub || 'SIN UBICACIÓN';
  let entry = map.get(key);
  if (!entry) {
    entry = { ubicacion: key, posiciones: new Set<string>(), count: 0 };
    map.set(key, entry);
  }
  entry.count += 1;
  if (pos) entry.posiciones.add(pos);
}

function mapToSortedAisleDetails(
  map: Map<string, { ubicacion: string; posiciones: Set<string>; count: number }>
): UserDailyAisleDetail[] {
  return Array.from(map.values())
    .sort((a, b) => a.ubicacion.localeCompare(b.ubicacion, 'es', { numeric: true }))
    .map((entry) => ({
      ubicacion: entry.ubicacion,
      posiciones: Array.from(entry.posiciones).sort((a, b) =>
        a.localeCompare(b, 'es', { numeric: true })
      ),
      count: entry.count,
    }));
}

/**
 * Construye el resumen real de actividad de un usuario para la fecha dada (`todayISO`)
 * combinando `Registro_Bajadas` + `Registro_Actividad` + `Cierre_Diario`, sin duplicar bajadas
 * y agrupando las posiciones exactas por pasillo/ubicación.
 */
export function buildUserDailyActivitySummary(params: {
  email: string;
  todayISO: string;
  loweringMatrix?: unknown[][];
  activityMatrix?: unknown[][];
  dailyCloseMatrix?: unknown[][];
}): UserDailyActivitySummary {
  const targetEmail = normalizeEmail(params.email);
  const todayISO = params.todayISO;

  const recentRows: UserDailyActivitySummary['recentRows'] = [];
  const globalAisleMap = new Map<
    string,
    { ubicacion: string; posiciones: Set<string>; count: number }
  >();
  const bucketMap = new Map<
    string,
    {
      accion: string;
      modulo: string;
      count: number;
      totalUnits: number;
      aisleMap: Map<string, { ubicacion: string; posiciones: Set<string>; count: number }>;
      ejemplosDetalle: string[];
    }
  >();

  const registerEvent = (ev: {
    hora: string;
    modulo: string;
    accion: string;
    ubicacion: string;
    posicion: string;
    codigo: string;
    descripcion: string;
    cantidad: string;
    detalle: string;
  }) => {
    recentRows.push(ev);
    addPositionToAisleMap(globalAisleMap, ev.ubicacion, ev.posicion);

    const bucketKey = `${ev.modulo}||${ev.accion}`;
    let bucket = bucketMap.get(bucketKey);
    if (!bucket) {
      bucket = {
        accion: ev.accion,
        modulo: ev.modulo,
        count: 0,
        totalUnits: 0,
        aisleMap: new Map(),
        ejemplosDetalle: [],
      };
      bucketMap.set(bucketKey, bucket);
    }
    bucket.count += 1;
    const qtyNum = Math.abs(Number(ev.cantidad));
    if (Number.isFinite(qtyNum) && qtyNum > 0) {
      bucket.totalUnits += qtyNum;
    }
    addPositionToAisleMap(bucket.aisleMap, ev.ubicacion, ev.posicion);
    if (ev.detalle && bucket.ejemplosDetalle.length < 5) {
      bucket.ejemplosDetalle.push(ev.detalle);
    }
  };

function isNonCountableActivity(accion: string): boolean {
  const norm = normalizeText(accion);
  if (!norm) return false;
  if (norm === 'cancelado' || norm === 'cancelada' || norm.includes('cancelad')) return true;
  if (norm.includes('descargar excel') || norm.includes('exportar excel')) return true;
  return false;
}

  let totalBajadas = 0;
  let sawLoweringSheetRowsForUser = false;

  // 1. Registro_Bajadas: Fecha(0), Hora(1), Acción(2), Usuario(3), Cuenta Google(4), Ubicación(5), Posición(6), Nivel(7), Código(8), Descripción(9), Cantidad(10), ..., Motivo(15)
  const loweringRows = params.loweringMatrix ?? [];
  for (let r = 1; r < loweringRows.length; r++) {
    const row = loweringRows[r];
    if (!row || row.length < 5) continue;
    const rowDate = normalizeSheetDateToISO(row[0]);
    const rowEmail = normalizeEmail(row[4]);
    if (rowDate !== todayISO || rowEmail !== targetEmail) continue;

    sawLoweringSheetRowsForUser = true;
    const rawAccion = String(row[2] ?? '').trim().toUpperCase();
    // Los movimientos CANCELADO se registran en la planilla pero NO se contabilizan en indicadores
    if (rawAccion === 'CANCELADO' || isNonCountableActivity(rawAccion)) continue;

    const accionLabel =
      rawAccion === 'BAJADO'
        ? 'Bajadas en altura realizadas'
        : rawAccion === 'REABIERTO'
        ? 'Bajadas en altura reabiertas'
        : `Bajada en altura (${rawAccion || 'acción'})`;

    if (rawAccion === 'BAJADO') totalBajadas += 1;

    registerEvent({
      hora: String(row[1] ?? '').trim(),
      modulo: 'Bajada en Altura',
      accion: accionLabel,
      ubicacion: String(row[5] ?? '').trim(),
      posicion: String(row[6] ?? '').trim(),
      codigo: String(row[8] ?? '').trim(),
      descripcion: String(row[9] ?? '').trim(),
      cantidad: String(row[10] ?? '').trim(),
      detalle: String(row[15] ?? '').trim(),
    });
  }

  // 2. Registro_Actividad: Fecha(0), Hora(1), Usuario(2), Cuenta Google(3), Módulo(4), Acción(5), Ubicación(6), Posición(7), Código(8), Descripción(9), Cantidad(10), Detalle(11)
  const activityRows = params.activityMatrix ?? [];
  for (let r = 1; r < activityRows.length; r++) {
    const row = activityRows[r];
    if (!row || row.length < 6) continue;
    const rowDate = normalizeSheetDateToISO(row[0]);
    const rowEmail = normalizeEmail(row[3]);
    if (rowDate !== todayISO || rowEmail !== targetEmail) continue;

    const modulo = String(row[4] ?? '').trim();
    const accion = String(row[5] ?? '').trim();
    // Evitar duplicar bajadas si ya se leyeron desde Registro_Bajadas y excluir cierres diarios, CANCELADO y Descargar Excel de los indicadores
    if (modulo.toLowerCase() === 'cierre diario') continue;
    if (isNonCountableActivity(accion)) continue;
    if (sawLoweringSheetRowsForUser && modulo.toLowerCase() === 'bajada en altura') {
      continue;
    }

    if (modulo.toLowerCase() === 'bajada en altura' && accion.toUpperCase() === 'BAJADO') {
      totalBajadas += 1;
    }

    registerEvent({
      hora: String(row[1] ?? '').trim(),
      modulo: modulo || 'General',
      accion: accion || 'Acción registrada',
      ubicacion: String(row[6] ?? '').trim(),
      posicion: String(row[7] ?? '').trim(),
      codigo: String(row[8] ?? '').trim(),
      descripcion: String(row[9] ?? '').trim(),
      cantidad: String(row[10] ?? '').trim(),
      detalle: String(row[11] ?? '').trim(),
    });
  }

  // 3. Cierre_Diario: Fecha(0), Hora(1), Usuario(2), Cuenta Google(3)
  let alreadyClosedToday = false;
  const closeRows = params.dailyCloseMatrix ?? [];
  for (let r = 1; r < closeRows.length; r++) {
    const row = closeRows[r];
    if (!row || row.length < 4) continue;
    if (
      normalizeSheetDateToISO(row[0]) === todayISO &&
      normalizeEmail(row[3]) === targetEmail
    ) {
      alreadyClosedToday = true;
      break;
    }
  }

  recentRows.sort((a, b) => a.hora.localeCompare(b.hora));

  const buckets: UserDailyActionBucket[] = Array.from(bucketMap.values())
    .sort((a, b) => b.count - a.count)
    .map((b) => ({
      accion: b.accion,
      modulo: b.modulo,
      count: b.count,
      totalUnits: b.totalUnits,
      porPasillo: mapToSortedAisleDetails(b.aisleMap),
      ejemplosDetalle: b.ejemplosDetalle,
    }));

  return {
    fecha: todayISO,
    email: targetEmail,
    totalAcciones: recentRows.length,
    totalBajadas,
    buckets,
    pasillosVisitados: mapToSortedAisleDetails(globalAisleMap),
    recentRows,
    alreadyClosedToday,
  };
}

function formatAisleListInline(aisles: UserDailyAisleDetail[], maxPositionsPerAisle = 5): string {
  if (aisles.length === 0) return '';
  return aisles
    .slice(0, 6)
    .map((a) => {
      if (a.posiciones.length === 0) return `**${a.ubicacion}**`;
      const shown = a.posiciones.slice(0, maxPositionsPerAisle).map((p) => `\`${p}\``).join(', ');
      const extra =
        a.posiciones.length > maxPositionsPerAisle
          ? ` (+${a.posiciones.length - maxPositionsPerAisle} más)`
          : '';
      return `**${a.ubicacion}** (${shown}${extra})`;
    })
    .join(' · ');
}

export function formatSummaryCompactText(summary: UserDailyActivitySummary): {
  resumenSistema: string;
  pasillosPosiciones: string;
} {
  if (summary.totalAcciones === 0) {
    return {
      resumenSistema: 'Sin movimientos registrados en la app hoy',
      pasillosPosiciones: '—',
    };
  }

  const resumenSistema = summary.buckets
    .map((b) => `${b.count} ${b.accion}`)
    .join(' · ');

  const pasillosPosiciones = summary.pasillosVisitados
    .map((a) => {
      const posList =
        a.posiciones.length > 0
          ? ` (${a.posiciones.slice(0, 8).join(', ')}${
              a.posiciones.length > 8 ? ` +${a.posiciones.length - 8}` : ''
            })`
          : '';
      return `${a.ubicacion}${posList}`;
    })
    .join(' | ');

  return {
    resumenSistema,
    pasillosPosiciones: pasillosPosiciones || '—',
  };
}

/**
 * Arma el mensaje conversacional de cierre del día con detalle real por pasillos y posiciones.
 */
export function buildDailyCloseChatMessage(
  displayName: string,
  summary: UserDailyActivitySummary
): string {
  const [, month, day] = summary.fecha.split('-');
  const dateShort = day && month ? `${day}/${month}` : summary.fecha;

  if (summary.totalAcciones === 0) {
    return (
      `¡Hola **${displayName}**! Ya llegamos al cierre de hoy (**${dateShort}**).\n\n` +
      `Hoy no quedaron movimientos registrados con tu cuenta en el sistema.\n\n` +
      `¿Hiciste tareas en el depósito hoy (descarga, armado de pallets, orden de pasillos, limpieza, control físico, etc.) que quieras dejar asentadas? **Contame qué hiciste y lo guardo en tu cierre diario.**`
    );
  }

  const lines = summary.buckets.slice(0, 8).map((b) => {
    const aislesText = formatAisleListInline(b.porPasillo, 5);
    if (aislesText) {
      return `- **${b.count} ${b.accion}**: ${aislesText}`;
    }
    const extraDetail =
      b.ejemplosDetalle.length > 0 ? ` *(${b.ejemplosDetalle[0]})*` : '';
    return `- **${b.count} ${b.accion}**${extraDetail}`;
  });

  const closedNote = summary.alreadyClosedToday
    ? '\n\n*(Ya tenés un cierre guardado hoy, pero si querés sumar algo más contame y lo agrego.)*'
    : '';

  return (
    `¡Hola **${displayName}**! Ya llegamos al cierre de hoy (**${dateShort}**). Esto es lo que quedó registrado con tu cuenta:\n\n` +
    `${lines.join('\n')}\n\n` +
    `Aparte de todas estas tareas, **¿hiciste algo más hoy** (descarga de camión, orden de pallets, limpieza, ayuda en otro sector, etc.) que quieras agregar? **Contame y lo dejo asentado en tu cierre.**` +
    closedNote
  );
}

/**
 * Arma el mensaje inicial personalizado de Mat IA según el perfil de `Usuarios_MatIA`.
 */
export function buildPersonalizedWelcomeMessage(params: {
  profile: MatIaUserProfile | null;
  fallbackName?: string;
  items: InventoryItem[];
  pendingGroupedAlerts: GroupedMuleroAlert[];
}): string {
  const { profile, fallbackName, items, pendingGroupedAlerts } = params;

  if (!profile) {
    const greeting = fallbackName ? `¡Hola **${fallbackName}**! ` : '';
    return (
      `${greeting}Listo para analizar y operar toda tu base de **SGA - Gestión de Almacén**.\n\n` +
      `- **Análisis completo y recomendaciones:** reviso FIFO, nichos, vencimientos, rotación, posiciones libres, provisorias y bajadas de altura.\n` +
      `- **Traslados en bloque:** pedime *"mové todo lo de PASILLO X · POSICIÓN Y a PASILLO Z · POSICIÓN W"* y lo hago en una sola confirmación.\n` +
      `- **Picking y stock:** escaneá un código, sacá foto o consultá cualquier marca, rubro o artículo.`
    );
  }

  const activeItems = items.filter((i) => i['Stock Actual'] > 0);
  const provisionalCount = activeItems.filter((i) => isProvisionalPosition(i.Posicion)).length;
  const activeAlertsCount = items.filter((i) => Boolean(i.alertaActiva)).length;
  const now = new Date();
  let expiredCount = 0;
  let expiring30Count = 0;
  for (const item of activeItems) {
    if (!item['Fecha de Vencimiento']?.trim()) continue;
    const days = getDaysUntilExpiry(item['Fecha de Vencimiento'], now);
    if (days === null) continue;
    if (days < 0) expiredCount++;
    else if (days <= 30) expiring30Count++;
  }

  const urgentLowerings = pendingGroupedAlerts.filter((g) => g.esUrgente);

  if (profile.rol === 'MULERO') {
    const bulletLines: string[] = [];

    if (pendingGroupedAlerts.length > 0) {
      const topPos = pendingGroupedAlerts
        .slice(0, 3)
        .map((g) => `\`${g.ubicacion} · ${g.posicion}\``)
        .join(', ');
      bulletLines.push(
        `- **Bajadas en altura:** **${pendingGroupedAlerts.length}** posición(es) pendiente(s)${
          urgentLowerings.length > 0 ? ` (**${urgentLowerings.length} urgente(s)**)` : ''
        } — ej. ${topPos}.`
      );
    } else {
      bulletLines.push(`- **Bajadas en altura:** al día (sin posiciones pendientes ahora).`);
    }

    bulletLines.push(
      `- **Posiciones PROVISORIA:** **${provisionalCount}** línea(s) pendiente(s) de ubicar.`
    );
    bulletLines.push(
      `- **Alertas activas:** **${activeAlertsCount}** alerta(s) para controlar en el depósito.`
    );
    bulletLines.push(
      `- **Vencimientos:** **${expiredCount}** vencido(s) y **${expiring30Count}** por vencer en ≤ 30 días.`
    );

    const notesBlock = profile.notasDelDia
      ? `\n\n**Nota del encargado para hoy:** ${profile.notasDelDia}`
      : '';

    const closeHint = profile.horaCierre
      ? `\n\n*A las **${profile.horaCierre}** (o cuando me digas) hacemos juntos tu cierre del día con tus pasillos y posiciones.*`
      : '';

    return (
      `¡Hola **${profile.nombre}**! Soy **Mat IA**. Así está tu panorama operativo ahora:\n\n` +
      `${bulletLines.join('\n')}` +
      notesBlock +
      `\n\n¿Por cuál tarea querés arrancar o querés que te arme el orden de trabajo?` +
      closeHint
    );
  }

  if (profile.rol === 'ENCARGADO') {
    const notesBlock = profile.notasDelDia
      ? `\n\n**Recordatorio cargado:** ${profile.notasDelDia}`
      : '';
    return (
      `¡Hola **${profile.nombre}**! Soy **Mat IA** en modo **Encargado**.\n\n` +
      `- **Bajadas en altura pendientes:** ${pendingGroupedAlerts.length} (${urgentLowerings.length} urgentes)\n` +
      `- **Alertas activas:** ${activeAlertsCount} · **Provisorias:** ${provisionalCount}\n` +
      `- **Vencimientos críticos:** ${expiredCount} vencidos · ${expiring30Count} ≤ 30 días` +
      notesBlock +
      `\n\nPedime auditoría FIFO, análisis de capacidad o seguimiento del equipo.`
    );
  }

  // REPOSITOR o GENERAL registrado
  const notesBlock = profile.notasDelDia
    ? `\n\n**Consigna para hoy:** ${profile.notasDelDia}`
    : '';
  return (
    `¡Hola **${profile.nombre}**! Soy **Mat IA** (${getRoleDisplayLabel(profile.rol)}).` +
    (profile.zona ? ` Zona asignada: **${profile.zona}**.` : '') +
    notesBlock +
    `\n\nConsultame prioridades FEFO/FIFO, stock por pasillo o pedime cualquier movimiento.`
  );
}

export function getRoleQuickPrompts(profile: MatIaUserProfile | null): string[] {
  if (profile?.rol === 'MULERO') {
    return [
      '¿Cuáles son mis bajadas en altura prioritarias ahora?',
      'Mostrame las posiciones PROVISORIA que faltan asignar',
      '¿Qué alertas activas y vencimientos urgentes hay para controlar?',
      'Hacer mi cierre del día y mostrarme en qué pasillos estuve hoy',
    ];
  }
  if (profile?.rol === 'REPOSITOR') {
    return [
      '¿Qué productos tienen prioridad FEFO/FIFO en altura ahora?',
      '¿Qué desvíos FIFO tenemos hoy para corregir?',
      '¿Qué vencimientos próximos hay que sacar primero?',
      'Hacer mi cierre del día y resumir lo que hice hoy',
    ];
  }
  return [
    'Analizá todo el depósito y recomendame mejoras prioritarias',
    '¿Qué desvíos FIFO o productos fuera de nicho tenemos hoy?',
    '¿Qué posiciones libres hay en Piso en los pasillos 1 a 11?',
    '¿Qué posiciones provisorias faltan asignar y dónde conviene moverlas?',
  ];
}
