import type { ActivityLogInput } from '../types';

export const ACTIVITY_LOG_SHEET_TITLE = 'Registro_Actividad';

export const ACTIVITY_LOG_HEADERS = [
  'Fecha',
  'Hora',
  'Usuario',
  'Cuenta Google',
  'Módulo',
  'Acción',
  'Ubicación',
  'Posición',
  'Código',
  'Descripción',
  'Cantidad',
  'Detalle',
] as const;

type ActivityLogSink = (entry: ActivityLogInput) => Promise<void>;

let activeSink: ActivityLogSink | null = null;
let logQueue: Promise<void> = Promise.resolve();

/**
 * Registra el destino activo de auditoría (conectado desde App.tsx hacia Google Sheets).
 */
export function registerActivityLogSink(sink: ActivityLogSink | null): void {
  activeSink = sink;
}

/**
 * Encola el registro de una interacción del usuario en segundo plano (sin bloquear la UI).
 * La cola secuencial garantiza que la creación inicial de la pestaña `Registro_Actividad`
 * nunca sufra condiciones de carrera cuando ocurren varias acciones seguidas.
 */
export function logUserActivity(entry: ActivityLogInput): void {
  const sink = activeSink;
  if (!sink) return;

  logQueue = logQueue
    .then(() => sink(entry))
    .catch(() => {
      // Silencioso: un fallo de red al auditar nunca debe interrumpir al operador.
    });
}
