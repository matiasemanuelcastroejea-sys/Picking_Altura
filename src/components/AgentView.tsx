import React, { useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Send, Sparkles, Terminal } from 'lucide-react';
import type { InventoryRuntimeContext } from '../utils/agentTools';
import { type AgentMessage, runAgentPrompt } from '../utils/agentRunner';
import { formatTimestamp } from '../utils/fifo';

interface AgentViewProps {
  runtimeContext: InventoryRuntimeContext;
}

const QUICK_PROMPTS = [
  'Analizar depósito completo',
  'Ver desvíos FIFO prioritarios',
  'Posiciones libres en DEPOSITO',
  'Bajadas de altura pendientes',
  'Buscar REXONA',
  'Recomendar ingreso 7791293052403',
];

function renderMarkdownLite(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`')) {
      return (
        <code
          key={idx}
          className="mono"
          style={{
            background: 'rgba(120,120,128,0.14)',
            padding: '1px 5px',
            borderRadius: 5,
            fontSize: '0.9em',
          }}
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

export const AgentView: React.FC<AgentViewProps> = ({ runtimeContext }) => {
  const [messages, setMessages] = useState<AgentMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      timestamp: formatTimestamp().slice(11, 16),
      content:
        'Hola. Soy el **Asistente Operativo de Picking_Altura_2.7**, conectado directamente a tus 9 herramientas de inventario (`executeAgentTool`).\nPodés pedirme búsquedas FEFO/FIFO, auditorías de pasillos, posiciones libres, recomendaciones de ingreso o traslados completos de posición.',
    },
  ]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [expandedJson, setExpandedJson] = useState<Record<string, boolean>>({});
  const endRef = useRef<HTMLDivElement>(null);

  const sendPrompt = async (text: string) => {
    const clean = text.trim();
    if (!clean || loading) return;

    const userMsg: AgentMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: clean,
      timestamp: formatTimestamp().slice(11, 16),
    };
    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setLoading(true);

    try {
      const { reply, toolExecution } = await runAgentPrompt(clean, runtimeContext);
      const botMsg: AgentMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: reply,
        timestamp: formatTimestamp().slice(11, 16),
        toolExecution,
      };
      setMessages((prev) => [...prev, botMsg]);
    } finally {
      setLoading(false);
      setTimeout(() => endRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
    }
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Asistente Inteligente</h1>
          <p className="page-subtitle">
            Motor executeAgentTool en vivo · Compatible con Gemini API en Vercel y ejecución local
          </p>
        </div>
        <span className="pill pill-blue">
          <Sparkles size={13} /> 9 herramientas conectadas
        </span>
      </div>

      {/* Quick Chips */}
      <div className="toolbar-row" style={{ marginBottom: 14 }}>
        {QUICK_PROMPTS.map((qp) => (
          <button
            key={qp}
            className="btn btn-secondary btn-sm"
            onClick={() => sendPrompt(qp)}
            disabled={loading}
          >
            {qp}
          </button>
        ))}
      </div>

      <div className="card chat-layout">
        <div className="chat-messages">
          {messages.map((msg) => (
            <div
              key={msg.id}
              style={{
                display: 'flex',
                flexDirection: 'column',
                alignItems: msg.role === 'user' ? 'flex-end' : 'flex-start',
                gap: 6,
              }}
            >
              <div className={`chat-bubble ${msg.role}`}>
                {renderMarkdownLite(msg.content)}
              </div>

              {msg.toolExecution && (
                <div
                  style={{
                    maxWidth: '82%',
                    border: '1px solid var(--border-hairline)',
                    borderRadius: 12,
                    background: 'var(--bg-surface)',
                    overflow: 'hidden',
                    fontSize: 12.5,
                  }}
                >
                  <button
                    onClick={() =>
                      setExpandedJson((prev) => ({
                        ...prev,
                        [msg.id]: !prev[msg.id],
                      }))
                    }
                    style={{
                      width: '100%',
                      padding: '8px 12px',
                      border: 'none',
                      background: 'transparent',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                      color: 'var(--text-secondary)',
                      fontWeight: 600,
                    }}
                  >
                    <Terminal size={13} style={{ color: 'var(--accent-blue)' }} />
                    <span className="mono" style={{ color: 'var(--accent-blue)' }}>
                      {msg.toolExecution.toolName}
                    </span>
                    <span>· {msg.toolExecution.summaryLabel}</span>
                    {expandedJson[msg.id] ? (
                      <ChevronDown size={14} style={{ marginLeft: 'auto' }} />
                    ) : (
                      <ChevronRight size={14} style={{ marginLeft: 'auto' }} />
                    )}
                  </button>
                  {expandedJson[msg.id] && (
                    <pre
                      className="mono"
                      style={{
                        margin: 0,
                        padding: 12,
                        borderTop: '1px solid var(--border-hairline)',
                        background: 'var(--bg-surface-secondary)',
                        maxHeight: 280,
                        overflow: 'auto',
                        fontSize: 11.5,
                        color: 'var(--text-primary)',
                      }}
                    >
                      {JSON.stringify(msg.toolExecution.result, null, 2)}
                    </pre>
                  )}
                </div>
              )}
            </div>
          ))}
          {loading && (
            <div className="chat-bubble assistant" style={{ color: 'var(--text-secondary)' }}>
              Consultando base de datos en vivo...
            </div>
          )}
          <div ref={endRef} />
        </div>

        <form
          className="chat-composer"
          onSubmit={(e) => {
            e.preventDefault();
            sendPrompt(input);
          }}
        >
          <input
            className="input"
            placeholder="Escribí una consulta o acción (ej: buscar DOVE, analizar fifo, posiciones libres pasillo 2)..."
            value={input}
            onChange={(e) => setInput(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={loading || !input.trim()}
          >
            <Send size={15} /> Enviar
          </button>
        </form>
      </div>
    </div>
  );
};
