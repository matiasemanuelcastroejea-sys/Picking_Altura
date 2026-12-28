import type { InventoryItem } from '../types';

export interface ArticleCatalogEntry {
  codigo: string;
  descripcion: string;
  rubro: string;
  subRubro: string;
  marca: string;
  submarca: string;
  unidadesPorBulto?: number | null;
}

export type CompactArticleTuple = [
  string,
  string,
  string,
  string,
  string,
  string,
  number | null,
];

export function hydrateArticleCatalog(
  tuples: CompactArticleTuple[]
): Map<string, ArticleCatalogEntry> {
  const map = new Map<string, ArticleCatalogEntry>();
  for (const row of tuples) {
    const [codigo, descripcion, rubro, subRubro, marca, submarca, unidadesPorBulto] = row;
    if (!codigo) continue;
    map.set(codigo.trim(), {
      codigo: codigo.trim(),
      descripcion: descripcion || '',
      rubro: rubro || '',
      subRubro: subRubro || '',
      marca: marca || '',
      submarca: submarca || '',
      unidadesPorBulto: unidadesPorBulto ?? null,
    });
  }
  return map;
}

function escapeCsvCell(value: unknown): string {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportInventoryToCsv(items: InventoryItem[], filename = 'picking_altura_export.csv') {
  const headers = [
    'ID',
    'Ubicación',
    'Posicion',
    'Nivel',
    'Código',
    'Descripción',
    'Rubro',
    'Marca',
    'Submarca',
    'Fecha de Ingreso',
    'Fecha de Vencimiento',
    'Última Actualizacion',
    'Stock Actual',
    'Unidades por bulto',
    'Alerta',
    'Motivo Alerta',
  ];

  const rows = items.map((item) => [
    item.id,
    item.Ubicación,
    item.Posicion,
    item.nivel ?? '',
    item.Código,
    item.Descripción,
    item.RUBRO ?? '',
    item.MARCA ?? '',
    item.SUBMARCA ?? '',
    item['Fecha de Ingreso'],
    item['Fecha de Vencimiento'],
    item['Última Actualizacion'],
    item['Stock Actual'],
    item.unidadesPorBulto ?? '',
    item.alertaActiva ? 'SI' : '',
    item.alertaMotivo ?? '',
  ]);

  const csvContent =
    '\uFEFF' +
    [headers, ...rows].map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');

  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
