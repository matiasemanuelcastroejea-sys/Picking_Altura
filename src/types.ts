export interface InventoryItem {
  id: string;
  Ubicación: string;
  Posicion: string;
  Código: string;
  Descripción: string;
  'Fecha de Ingreso': string; // AAAA-MM-DD
  'Fecha de Vencimiento': string; // AAAA-MM-DD o ""
  'Última Actualizacion': string; // AAAA-MM-DD HH:MM:SS
  'Stock Actual': number; // entero >= 0
  RUBRO: string;
  'SUB RUBRO': string;
  MARCA: string;
  SUBMARCA: string;
  alertaActiva?: boolean;
  alertaMotivo?: string;
  alertaFecha?: string; // AAAA-MM-DD HH:MM:SS
  unidadesPorBulto?: number; // entero >= 0 (0 = sin configurar)
  nivel?: number | null; // 0 = Piso, 1 = Primer nivel, 2 = Altura (requiere tercero), 3 = Depósito alto
  sheetRowNumber?: number; // Fila 1-based real en la hoja de Google Sheets
}

export interface PositionCatalogSlot {
  ubicacion: string;
  posicion: string;
  nivel: number | null;
}

export type QuantityInputUnit = 'unidades' | 'bultos';

export type StockMovementType = 'ingreso' | 'egreso' | 'fijar';

export type ActiveTab =
  | 'posicion'
  | 'ubicar'
  | 'reposicion'
  | 'buscador'
  | 'control';

export interface GeminiPart {
  text?: string;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  functionCall?: {
    id?: string;
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    id?: string;
    name: string;
    response: Record<string, unknown>;
  };
  thought?: boolean;
  thoughtSignature?: string;
  [key: string]: unknown;
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  imageUrl?: string;
  scannedCode?: string;
  toolActions?: string[];
  timestamp: string;
  isError?: boolean;
}

export interface PriorityBadgeInfo {
  isPrimaryPick: boolean;
  priorityType: 'FEFO_VENCIDO' | 'FEFO_PROXIMO' | 'FEFO' | 'FIFO_PRIORITARIO' | 'NORMAL';
  daysUntilExpiry: number | null;
  rankForCode: number | null;
}

export type ReplenishmentShift = 'MANANA' | 'TARDE' | 'TODO_EL_DIA';

export type ReplenishmentActorType = 'INTERNO' | 'EXTERNO';

export type ReplenishmentPlanStatus = 'PROGRAMADA' | 'EN_CURSO' | 'COMPLETADA';

export interface ScheduledReplenishment {
  id: string;
  fechaProgramada: string; // AAAA-MM-DD
  turno: ReplenishmentShift;
  tipoRepositor: ReplenishmentActorType;
  responsable: string;
  marca: string;
  submarca: string;
  rubro: string;
  subrubro: string;
  onlyRestockAlerts: boolean;
  codigosEspecificos: string[]; // si está vacío, aplica a todos los productos del filtro
  posicionesEspecificas?: string[]; // si tiene valores (ej. "PASILLO 2 · F33"), limita las bajadas únicamente a esas posiciones
  notas: string;
  estado: ReplenishmentPlanStatus;
  bajadasConfirmadas: string[]; // item.id ya bajados por el mulero
  bajadasCanceladas?: string[]; // item.id cancelados por el mulero (no hace falta bajar)
  creadaEn: string; // AAAA-MM-DD HH:MM:SS
  esUrgente?: boolean;
}

export type LoweringLogAction = 'BAJADO' | 'CANCELADO' | 'REABIERTO';

export interface LoweringLogEntry {
  fecha: string; // AAAA-MM-DD
  hora: string; // HH:MM:SS
  accion: LoweringLogAction;
  usuario: string;
  cuentaGoogle: string;
  ubicacion: string;
  posicion: string;
  nivel: string;
  codigo: string;
  descripcion: string;
  cantidad: number;
  fechaProgramada: string;
  turno: string;
  tipoRepositor: string;
  responsable: string;
  motivo: string;
}

export type ActivityLogModule =
  | 'Stock'
  | 'Reposición'
  | 'Posición'
  | 'Ingresar Excel'
  | 'Control'
  | 'Bajada en Altura'
  | 'Asistente IA'
  | 'Cierre Diario'
  | 'Sistema';

export interface ActivityLogInput {
  modulo: ActivityLogModule;
  accion: string;
  ubicacion?: string;
  posicion?: string;
  codigo?: string;
  descripcion?: string;
  cantidad?: number | string;
  detalle?: string;
}

export interface ActivityLogEntry {
  fecha: string; // AAAA-MM-DD
  hora: string; // HH:MM:SS
  usuario: string;
  cuentaGoogle: string;
  modulo: ActivityLogModule;
  accion: string;
  ubicacion: string;
  posicion: string;
  codigo: string;
  descripcion: string;
  cantidad: number | string;
  detalle: string;
}

export type MatIaUserRole = 'MULERO' | 'ENCARGADO' | 'REPOSITOR' | 'GENERAL';

export interface MatIaUserProfile {
  gmail: string;
  nombre: string;
  rol: MatIaUserRole;
  zona: string; // Opcional; vacío = todo el depósito
  turno: string; // Opcional
  horaCierre: string; // HH:MM (ej. "17:00"), vacío = sin aviso automático
  notasDelDia: string;
  activo: boolean;
}

export interface DailyCloseEntry {
  fecha: string; // AAAA-MM-DD
  hora: string; // HH:MM:SS
  usuario: string;
  cuentaGoogle: string;
  rol: string;
  resumenSistema: string;
  pasillosPosiciones: string;
  tareasAdicionales: string;
  observaciones: string;
}

export interface UserDailyAisleDetail {
  ubicacion: string;
  posiciones: string[];
  count: number;
}

export interface UserDailyActionBucket {
  accion: string;
  modulo: string;
  count: number;
  totalUnits: number;
  porPasillo: UserDailyAisleDetail[];
  ejemplosDetalle: string[];
}

export interface UserDailyActivitySummary {
  fecha: string;
  email: string;
  totalAcciones: number;
  totalBajadas: number;
  buckets: UserDailyActionBucket[];
  pasillosVisitados: UserDailyAisleDetail[];
  recentRows: Array<{
    hora: string;
    modulo: string;
    accion: string;
    ubicacion: string;
    posicion: string;
    codigo: string;
    descripcion: string;
    cantidad: string;
    detalle: string;
  }>;
  alreadyClosedToday: boolean;
}

export interface ExternalReplenisherRule {
  id: string;
  nombreProveedor: string;
  diasSemana: number[]; // 0=Dom, 1=Lun, 2=Mar, 3=Mié, 4=Jue, 5=Vie, 6=Sáb
  turno: ReplenishmentShift;
  marca: string;
  submarca: string;
  rubro: string;
  subrubro: string;
  activo: boolean;
  notas: string;
}

