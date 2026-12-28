import React, { useMemo, useState } from 'react';
import { Check, Compass, PackagePlus, Search } from 'lucide-react';
import type { InventoryItem, PositionCatalogSlot } from '../types';
import type { ArticleCatalogEntry } from '../utils/csv';
import { generatePutawayPlan } from '../utils/putaway';
import { getNivelDisplayInfo, normalizeText } from '../utils/warehouseRules';

interface PutawayViewProps {
  items: InventoryItem[];
  positions: PositionCatalogSlot[];
  articleCatalog: Map<string, ArticleCatalogEntry>;
  onConfirmPutaway: (params: {
    ubicacion: string;
    posicion: string;
    codigo: string;
    descripcion: string;
    cantidad: number;
    fechaVencimiento: string;
  }) => Promise<void>;
}

export const PutawayView: React.FC<PutawayViewProps> = ({
  items,
  positions,
  articleCatalog,
  onConfirmPutaway,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCode, setSelectedCode] = useState('');
  const [cantidad, setCantidad] = useState(24);
  const [fechaVencimiento, setFechaVencimiento] = useState('');
  const [preferredAisle, setPreferredAisle] = useState('TODAS');
  const [submittingPos, setSubmittingPos] = useState<string | null>(null);

  const aisles = useMemo(() => {
    const set = new Set(positions.map((p) => p.ubicacion.trim().toUpperCase()));
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));
  }, [positions]);

  const articleSuggestions = useMemo(() => {
    const q = normalizeText(searchTerm);
    if (q.length < 2) return [];
    const results: ArticleCatalogEntry[] = [];
    for (const art of articleCatalog.values()) {
      const hay = normalizeText(`${art.codigo} ${art.descripcion} ${art.marca} ${art.rubro}`);
      if (hay.includes(q)) {
        results.push(art);
        if (results.length >= 8) break;
      }
    }
    return results;
  }, [searchTerm, articleCatalog]);

  const planRow = useMemo(() => {
    const code = (selectedCode || (/^\d{5,}$/.test(searchTerm.trim()) ? searchTerm.trim() : '')).trim();
    if (!code) return null;
    const { plan } = generatePutawayPlan(
      [
        {
          rowId: 'putaway-preview',
          codigo: code,
          cantidad: Math.max(1, cantidad),
          fechaVencimiento,
        },
      ],
      items,
      'nicho_cascada',
      preferredAisle,
      positions,
      articleCatalog
    );
    return plan[0] ?? null;
  }, [selectedCode, searchTerm, cantidad, fechaVencimiento, preferredAisle, items, positions, articleCatalog]);

  const handleConfirm = async (ubicacion: string, posicion: string) => {
    if (!planRow) return;
    const key = `${ubicacion}-${posicion}`;
    setSubmittingPos(key);
    try {
      await onConfirmPutaway({
        ubicacion,
        posicion,
        codigo: planRow.codigo,
        descripcion: planRow.descripcion,
        cantidad: Math.max(1, cantidad),
        fechaVencimiento,
      });
    } finally {
      setSubmittingPos(null);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Ingreso Inteligente (Putaway)</h1>
          <p className="page-subtitle">
            Motor de cascada por nicho (Rubro + Marca) · Calcula el mejor slot libre respetando FIFO
          </p>
        </div>
      </div>

      <div className="grid-2" style={{ alignItems: 'start' }}>
        {/* Left: Input Form */}
        <div className="card card-pad">
          <h2 className="card-title" style={{ marginBottom: 14 }}>
            Datos del artículo a ingresar
          </h2>

          <div style={{ marginBottom: 14, position: 'relative' }}>
            <label className="field-label">Buscar en catálogo ({articleCatalog.size.toLocaleString('es-AR')} artículos)</label>
            <div style={{ position: 'relative' }}>
              <Search
                size={15}
                style={{
                  position: 'absolute',
                  left: 12,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  color: 'var(--text-tertiary)',
                }}
              />
              <input
                className="input"
                style={{ paddingLeft: 36 }}
                placeholder="Escaneá código de barras o escribí nombre / marca..."
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setSelectedCode('');
                }}
              />
            </div>

            {articleSuggestions.length > 0 && !selectedCode && (
              <div
                style={{
                  marginTop: 6,
                  border: '1px solid var(--border-strong)',
                  borderRadius: 12,
                  background: 'var(--bg-surface)',
                  boxShadow: 'var(--shadow-elevated)',
                  overflow: 'hidden',
                }}
              >
                {articleSuggestions.map((art) => (
                  <button
                    key={art.codigo}
                    onClick={() => {
                      setSelectedCode(art.codigo);
                      setSearchTerm(`${art.codigo} — ${art.descripcion}`);
                    }}
                    style={{
                      width: '100%',
                      padding: '10px 14px',
                      border: 'none',
                      borderBottom: '1px solid var(--border-hairline)',
                      background: 'transparent',
                      textAlign: 'left',
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{art.descripcion}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                      <span className="mono">{art.codigo}</span> · {art.marca || 'Sin marca'} ·{' '}
                      {art.rubro || 'Sin rubro'}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid-2" style={{ marginBottom: 14 }}>
            <div>
              <label className="field-label">Cantidad (unidades)</label>
              <input
                type="number"
                min={1}
                className="input tabular"
                value={cantidad}
                onChange={(e) => setCantidad(Math.max(1, Number(e.target.value) || 1))}
              />
            </div>
            <div>
              <label className="field-label">Fecha de vencimiento (opcional)</label>
              <input
                type="date"
                className="input"
                value={fechaVencimiento}
                onChange={(e) => setFechaVencimiento(e.target.value)}
              />
            </div>
          </div>

          <div style={{ marginBottom: 6 }}>
            <label className="field-label">Pasillo preferido</label>
            <select
              className="select"
              value={preferredAisle}
              onChange={(e) => setPreferredAisle(e.target.value)}
            >
              <option value="TODAS">Automático por cascada de nicho</option>
              {aisles.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Right: Recommendations */}
        <div className="card">
          <div className="card-header">
            <div>
              <h2 className="card-title">Ubicaciones Recomendadas</h2>
              <p className="card-subtitle">
                {planRow
                  ? `${planRow.nicheSummary} · Stock actual en depósito: ${planRow.totalWarehouseStock.toLocaleString(
                      'es-AR'
                    )} u.`
                  : 'Seleccioná un artículo para ver las mejores posiciones disponibles'}
              </p>
            </div>
            <Compass size={18} style={{ color: 'var(--accent-blue)' }} />
          </div>

          <div className="card-pad">
            {!planRow ? (
              <div
                style={{
                  textAlign: 'center',
                  padding: '38px 16px',
                  color: 'var(--text-secondary)',
                }}
              >
                <PackagePlus
                  size={34}
                  style={{ color: 'var(--text-tertiary)', marginBottom: 10 }}
                />
                <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
                  Esperando artículo
                </div>
                <div style={{ fontSize: 13, marginTop: 4 }}>
                  Probá buscar <strong>REXONA</strong>, <strong>DOVE</strong> o{' '}
                  <strong>BABYSEC</strong> para simular el cálculo en cascada.
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: 12,
                    background: 'var(--bg-surface-secondary)',
                  }}
                >
                  <div style={{ fontWeight: 700, fontSize: 14.5 }}>{planRow.descripcion}</div>
                  <div
                    style={{
                      fontSize: 12.5,
                      color: 'var(--text-secondary)',
                      marginTop: 3,
                    }}
                  >
                    Código <span className="mono">{planRow.codigo}</span>
                    {planRow.newestActiveSummary && (
                      <> · Último lote: {planRow.newestActiveSummary}</>
                    )}
                  </div>
                </div>

                {planRow.candidates.map((cand, idx) => {
                  const niv = getNivelDisplayInfo(cand.nivel, cand.posicion);
                  const key = `${cand.ubicacion}-${cand.posicion}`;
                  const isBusy = submittingPos === key;

                  return (
                    <div
                      key={key}
                      style={{
                        border:
                          idx === 0
                            ? '1.5px solid var(--accent-blue)'
                            : '1px solid var(--border-hairline)',
                        borderRadius: 14,
                        padding: 15,
                        background:
                          idx === 0 ? 'var(--accent-blue-soft)' : 'var(--bg-surface)',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 10,
                          flexWrap: 'wrap',
                        }}
                      >
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <span className={idx === 0 ? 'pill pill-blue' : 'pill pill-neutral'}>
                              #{idx + 1} · {cand.stageLabel}
                            </span>
                            <span className={`pill pill-${niv.tone}`}>{niv.label}</span>
                          </div>
                          <div
                            style={{
                              fontSize: 17,
                              fontWeight: 700,
                              marginTop: 6,
                              letterSpacing: '-0.02em',
                            }}
                          >
                            {cand.ubicacion} · <span className="mono">{cand.posicion}</span>
                          </div>
                          <div
                            style={{
                              fontSize: 12.5,
                              color: 'var(--text-secondary)',
                              marginTop: 3,
                            }}
                          >
                            {cand.reasonLabel} — {cand.detailText}
                          </div>
                        </div>

                        <button
                          className={idx === 0 ? 'btn btn-primary' : 'btn btn-secondary'}
                          disabled={isBusy}
                          onClick={() => handleConfirm(cand.ubicacion, cand.posicion)}
                        >
                          <Check size={15} /> {isBusy ? 'Guardando...' : `Ingresar +${cantidad}`}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
