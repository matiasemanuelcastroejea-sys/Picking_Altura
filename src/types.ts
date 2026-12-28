export type StockMovementType = 'ingreso' | 'egreso' | 'fijar';

export interface InventoryItem {
  id: string;
  sheetRow?: number;
  Ubicación: string;
  Posicion: string;
  nivel?: number | null;
  Código: string;
  Descripción: string;
  'Fecha de Ingreso': string;
  'Fecha de Vencimiento': string;
  'Última Actualizacion': string;
  'Stock Actual': number;
  unidadesPorBulto?: number | null;
  RUBRO?: string;
  'SUB RUBRO'?: string;
  MARCA?: string;
  SUBMARCA?: string;
  alertaActiva?: boolean;
  alertaMotivo?: string;
  alertaFecha?: string;
}

export interface PositionCatalogSlot {
  posicion: string;
  ubicacion: string;
  nivel: number | null;
}

export interface ScheduledReplenishment {
  id: string;
  fechaProgramada: string;
  turno: 'MANANA' | 'TARDE' | string;
  tipoRepositor: 'INTERNO' | 'EXTERNO' | string;
  responsable: string;
  marca: string;
  submarca: string;
  rubro: string;
  subRubro: string;
  soloEnFalta: boolean;
  codigosEspecificos: string[];
  estado: 'PROGRAMADA' | 'COMPLETADA' | 'CANCELADA' | string;
  urgente: boolean;
  bajadasConfirmadas: string[];
  bajadasCanceladas: string[];
  notas: string;
  creadaEn: string;
}

export interface ExternalReplenisherRule {
  id: string;
  diasSemana: number[];
  turno: 'MANANA' | 'TARDE' | string;
  responsable: string;
  marca: string;
  submarca: string;
  rubro: string;
  subRubro: string;
  activo: boolean;
  notas?: string;
}

export interface BajadaLogEntry {
  fecha: string;
  hora: string;
  accion: 'BAJADO' | 'CANCELADO' | string;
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

export interface GoogleUserProfile {
  name: string;
  email: string;
  picture?: string;
}

export type SheetConnectionMode = 'snapshot' | 'google-oauth' | 'vercel-api';

export interface SheetSyncState {
  spreadsheetId: string;
  spreadsheetName: string;
  mode: SheetConnectionMode;
  connected: boolean;
  syncing: boolean;
  lastSyncedAt: string | null;
  error: string | null;
  user: GoogleUserProfile | null;
  confirmBeforeSheetWrite: boolean;
}
