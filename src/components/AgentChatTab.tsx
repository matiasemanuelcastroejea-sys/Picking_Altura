import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera,
  ImagePlus,
  ScanBarcode,
  Send,
  Trash2,
  X,
  Bot,
  User,
  Wrench,
  Sparkles,
} from 'lucide-react';
import type {
  ChatMessage,
  DailyCloseEntry,
  ExternalReplenisherRule,
  GeminiContent,
  GeminiPart,
  InventoryItem,
  MatIaUserProfile,
  PositionCatalogSlot,
  ScheduledReplenishment,
  UserDailyActivitySummary,
} from '../types';
import type { ArticleCatalogEntry } from '../lib/csv';
import { executeAgentTool } from '../lib/agentTools';
import { formatTimestamp } from '../lib/fifo';
import type { GroupedMuleroAlert } from '../lib/replenishmentSchedule';
import {
  buildDailyCloseChatMessage,
  buildPersonalizedWelcomeMessage,
  getRoleDisplayLabel,
  getRoleQuickPrompts,
} from '../lib/matIaProfiles';
import { BarcodeScannerModal } from './BarcodeScannerModal';
import { MarkdownText } from './MarkdownText';

interface AgentChatTabProps {
  getItems: () => InventoryItem[];
  getPositionCatalog?: () => PositionCatalogSlot[];
  getArticleCatalog?: () => Map<string, ArticleCatalogEntry>;
  getScheduledReplenishments?: () => ScheduledReplenishment[];
  getExternalReplenisherRules?: () => ExternalReplenisherRule[];
  currentUser?: { name: string; email: string } | null;
  userProfile?: MatIaUserProfile | null;
  pendingGroupedAlerts?: GroupedMuleroAlert[];
  fetchMyDailyActivity?: () => Promise<UserDailyActivitySummary | null>;
  onSaveDailyClose?: (payload: {
    tareasAdicionales: string;
    observaciones: string;
  }) => Promise<{ ok: boolean; entry?: DailyCloseEntry; error?: string }>;
  dailyClosePromptDue?: boolean;
  isDrawerOpen?: boolean;
  onDailyCloseCompleted?: () => void;
  onUpsertItem: (item: InventoryItem) => void;
  onUpsertItemsBatch?: (items: InventoryItem[]) => void;
  totalItemsCount: number;
  compactDrawer?: boolean;
  onClose?: () => void;
}

interface PendingImage {
  dataUrl: string;
  base64: string;
  mimeType: string;
  fileName: string;
}

async function compressImageFile(file: File): Promise<PendingImage> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer la imagen.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Formato de imagen no válido.'));
      img.onload = () => {
        const maxSide = 1280;
        let { width, height } = img;
        if (width > maxSide || height > maxSide) {
          if (width >= height) {
            height = Math.round((height * maxSide) / width);
            width = maxSide;
          } else {
            width = Math.round((width * maxSide) / height);
            height = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('No se pudo procesar la imagen.'));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
        const base64 = dataUrl.split(',')[1] || '';
        resolve({
          dataUrl,
          base64,
          mimeType: 'image/jpeg',
          fileName: file.name || 'captura.jpg',
        });
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export const AgentChatTab: React.FC<AgentChatTabProps> = ({
  getItems,
  getPositionCatalog,
  getArticleCatalog,
  getScheduledReplenishments,
  getExternalReplenisherRules,
  currentUser = null,
  userProfile = null,
  pendingGroupedAlerts = [],
  fetchMyDailyActivity,
  onSaveDailyClose,
  dailyClosePromptDue = false,
  isDrawerOpen = true,
  onDailyCloseCompleted,
  onUpsertItem,
  onUpsertItemsBatch,
  totalItemsCount,
  compactDrawer = false,
  onClose,
}) => {
  const quickPrompts = useMemo(() => getRoleQuickPrompts(userProfile), [userProfile]);

  const welcomeText = useMemo(
    () =>
      buildPersonalizedWelcomeMessage({
        profile: userProfile,
        fallbackName: currentUser?.name,
        items: getItems(),
        pendingGroupedAlerts,
      }),
    [userProfile, currentUser?.name, getItems, pendingGroupedAlerts, totalItemsCount]
  );

  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: 'welcome',
      role: 'assistant',
      text: welcomeText,
      timestamp: formatTimestamp().slice(11, 16),
    },
  ]);

  const geminiHistoryRef = useRef<GeminiContent[]>([]);
  const dailyCloseTriggeredRef = useRef(false);
  const [isDailyCloseActive, setIsDailyCloseActive] = useState(false);
  const [inputText, setInputText] = useState('');
  const [pendingImage, setPendingImage] = useState<PendingImage | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [activeStatus, setActiveStatus] = useState<string | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Actualizar el saludo inicial con datos reales cuando cargan el perfil o el inventario
  // (solo si todavía no hubo conversación)
  useEffect(() => {
    setMessages((prev) => {
      if (prev.length === 1 && prev[0].id === 'welcome') {
        if (prev[0].text === welcomeText) return prev;
        return [{ ...prev[0], text: welcomeText }];
      }
      return prev;
    });
  }, [welcomeText]);

  // Reiniciar bandera de cierre si cambia el correo del usuario conectado
  useEffect(() => {
    dailyCloseTriggeredRef.current = false;
    setIsDailyCloseActive(false);
  }, [currentUser?.email]);

  // Disparar automáticamente el resumen de cierre del día cuando el usuario abre el chat a partir de su hora de cierre
  useEffect(() => {
    if (
      !isDrawerOpen ||
      !dailyClosePromptDue ||
      dailyCloseTriggeredRef.current ||
      !fetchMyDailyActivity
    ) {
      return;
    }

    dailyCloseTriggeredRef.current = true;
    let cancelled = false;

    const triggerDailyClose = async () => {
      setIsSending(true);
      setActiveStatus('Preparando tu resumen del día (pasillos y posiciones)...');
      try {
        const summary = await fetchMyDailyActivity();
        if (cancelled || !summary) return;
        if (summary.alreadyClosedToday) {
          onDailyCloseCompleted?.();
          return;
        }
        const displayName = userProfile?.nombre || currentUser?.name || 'Operador';
        const closeMessage = buildDailyCloseChatMessage(displayName, summary);
        setIsDailyCloseActive(true);

        // Registrar el mensaje de cierre en el historial de Gemini para que entienda la respuesta del usuario
        geminiHistoryRef.current = [
          ...geminiHistoryRef.current.slice(-10),
          {
            role: 'user',
            parts: [
              {
                text: '[Sistema: llegó la hora de cierre diario del usuario. Mostrale el resumen real con pasillos y posiciones y preguntale si hizo alguna tarea adicional para guardarla con registrar_cierre_diario.]',
              },
            ],
          },
          { role: 'model', parts: [{ text: closeMessage }] },
        ];

        setMessages((prev) => [
          ...prev,
          {
            id: `daily-close-${Date.now()}`,
            role: 'assistant',
            text: closeMessage,
            toolActions: [
              `Resumen real de hoy (${summary.totalAcciones} acciones · ${summary.pasillosVisitados.length} ubicaciones)`,
            ],
            timestamp: formatTimestamp().slice(11, 16),
          },
        ]);
      } finally {
        if (!cancelled) {
          setIsSending(false);
          setActiveStatus(null);
        }
      }
    };

    void triggerDailyClose();
    return () => {
      cancelled = true;
    };
  }, [
    isDrawerOpen,
    dailyClosePromptDue,
    fetchMyDailyActivity,
    userProfile?.nombre,
    currentUser?.name,
    onDailyCloseCompleted,
  ]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isSending, activeStatus]);

  const handleImageSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const processed = await compressImageFile(file);
      setPendingImage(processed);
      textareaRef.current?.focus();
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          role: 'assistant',
          text: 'No se pudo procesar la foto seleccionada. Probá tomarla nuevamente.',
          timestamp: formatTimestamp().slice(11, 16),
          isError: true,
        },
      ]);
    }
  };

  const sendMessage = async (overrideText?: string, scannedCode?: string) => {
    const textToSend = (overrideText ?? inputText).trim();
    const imageToSend = overrideText !== undefined ? null : pendingImage;

    if ((!textToSend && !imageToSend) || isSending) return;

    const userMsgText =
      textToSend ||
      'Leé el código de barras o etiqueta de esta imagen y buscá la posición prioritaria FEFO/FIFO en el depósito.';

    const userChatMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      text: textToSend || 'Foto de etiqueta / código de barras',
      imageUrl: imageToSend?.dataUrl,
      scannedCode,
      timestamp: formatTimestamp().slice(11, 16),
    };

    setMessages((prev) => [...prev, userChatMsg]);
    if (overrideText === undefined) {
      setInputText('');
      setPendingImage(null);
    }
    setIsSending(true);
    setActiveStatus(imageToSend ? 'Leyendo imagen y consultando base...' : 'Consultando inventario...');

    // Build Gemini user parts
    const userParts: GeminiPart[] = [{ text: userMsgText }];
    if (imageToSend) {
      userParts.push({
        inlineData: {
          mimeType: imageToSend.mimeType,
          data: imageToSend.base64,
        },
      });
    }

    // Keep history bounded to avoid oversized payloads while preserving context
    const workingHistory: GeminiContent[] = [
      ...geminiHistoryRef.current.slice(-16),
      { role: 'user', parts: userParts },
    ];

    const executedToolLabels: string[] = [];

    try {
      let finalResponseText = '';
      const MAX_LOOPS = 8;

      const userContextPayload = {
        nombre: userProfile?.nombre || currentUser?.name || '',
        email: currentUser?.email || userProfile?.gmail || '',
        rol: userProfile?.rol || 'GENERAL',
        zona: userProfile?.zona || '',
        turno: userProfile?.turno || '',
        horaCierre: userProfile?.horaCierre || '',
        notasDelDia: userProfile?.notasDelDia || '',
        isRegisteredProfile: Boolean(userProfile),
        isDailyCloseActive,
      };

      for (let step = 0; step < MAX_LOOPS; step++) {
        const res = await fetch('/api/agent/turn', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: workingHistory,
            userContext: userContextPayload,
          }),
        });

        const payload = await res.json();
        if (!res.ok) {
          throw new Error(payload?.error || `Error del servidor (${res.status})`);
        }

        const modelContent: GeminiContent | null = payload.modelContent ?? null;
        const functionCalls: Array<{ id?: string; name: string; args?: Record<string, unknown> }> =
          Array.isArray(payload.functionCalls) ? payload.functionCalls : [];

        if (modelContent && Array.isArray(modelContent.parts) && modelContent.parts.length > 0) {
          workingHistory.push(modelContent);
        } else if (payload.text) {
          workingHistory.push({ role: 'model', parts: [{ text: String(payload.text) }] });
        }

        if (functionCalls.length === 0) {
          finalResponseText = String(payload.text || '').trim();
          break;
        }

        // Execute all requested tools against live Google Sheets + full warehouse state
        const responseParts: GeminiPart[] = [];
        for (const call of functionCalls) {
          setActiveStatus(`Ejecutando ${call.name.replace(/_/g, ' ')}...`);
          const { result, summaryLabel } = await executeAgentTool(
            call.name,
            call.args ?? {},
            {
              getItems,
              getPositionCatalog,
              getArticleCatalog,
              getScheduledReplenishments,
              getExternalReplenisherRules,
              fetchMyDailyActivity,
              onSaveDailyClose,
              onUpsertItem,
              onUpsertItemsBatch,
            }
          );
          if (call.name === 'consultar_mi_actividad_hoy' && result.ok) {
            setIsDailyCloseActive(true);
            userContextPayload.isDailyCloseActive = true;
          }
          if (call.name === 'registrar_cierre_diario' && result.ok) {
            setIsDailyCloseActive(false);
            userContextPayload.isDailyCloseActive = false;
            onDailyCloseCompleted?.();
          }
          executedToolLabels.push(summaryLabel);
          responseParts.push({
            functionResponse: {
              ...(call.id ? { id: call.id } : {}),
              name: call.name,
              response: result,
            },
          });
        }

        workingHistory.push({
          role: 'user',
          parts: responseParts,
        });
        setActiveStatus('Preparando respuesta de picking...');
      }

      // Strip heavy inlineData from stored history so subsequent turns stay fast
      const compactHistory = workingHistory.map((turn) => ({
        ...turn,
        parts: turn.parts.map((part) => {
          if (part.inlineData) {
            return { text: '[Imagen adjunta procesada anteriormente]' };
          }
          return part;
        }),
      }));
      geminiHistoryRef.current = compactHistory;

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text:
            finalResponseText ||
            'Operación completada sobre la base de datos interna.',
          toolActions: executedToolLabels.length > 0 ? executedToolLabels : undefined,
          timestamp: formatTimestamp().slice(11, 16),
        },
      ]);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Error inesperado al consultar el asistente.';
      setMessages((prev) => [
        ...prev,
        {
          id: `err-${Date.now()}`,
          role: 'assistant',
          text: `No se pudo completar la consulta: ${msg}`,
          toolActions: executedToolLabels.length > 0 ? executedToolLabels : undefined,
          timestamp: formatTimestamp().slice(11, 16),
          isError: true,
        },
      ]);
    } finally {
      setIsSending(false);
      setActiveStatus(null);
    }
  };

  const handleBarcodeScanned = (code: string) => {
    const prompt = inputText.trim()
      ? `${inputText.trim()} (Código escaneado: ${code})`
      : `Buscar producto código ${code} con prioridad de picking FEFO/FIFO`;
    setInputText('');
    void sendMessage(prompt, code);
  };

  const handleClearChat = () => {
    geminiHistoryRef.current = [];
    setIsDailyCloseActive(false);
    setMessages([
      {
        id: 'welcome',
        role: 'assistant',
        text: welcomeText,
        timestamp: formatTimestamp().slice(11, 16),
      },
    ]);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  };

  return (
    <div
      className={
        compactDrawer
          ? 'flex flex-col h-full w-full bg-white'
          : 'flex flex-col h-[calc(100dvh-7.5rem)] sm:h-[calc(100dvh-5.25rem)] max-w-5xl mx-auto w-full'
      }
    >
      {/* Subheader bar */}
      <div
        className={
          compactDrawer
            ? 'flex items-center justify-between px-4 py-3 apple-glass text-[#1D1D1F] border-b border-black/[0.08] shrink-0'
            : 'flex items-center justify-between px-3 sm:px-4 py-2.5 bg-white border-b border-black/[0.08] shrink-0 sm:rounded-t-2xl sm:border-x sm:border-t'
        }
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-[10px] bg-[#0071E3] text-white flex items-center justify-center shrink-0 shadow-xs">
            <Sparkles className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <h2 className="text-sm font-semibold leading-tight truncate text-[#1D1D1F]">
                {userProfile ? `Mat IA · ${userProfile.nombre}` : 'Mat IA · SGA'}
              </h2>
              {userProfile && (
                <span className="px-1.5 py-0.5 rounded-md bg-[#0071E3]/10 text-[#0071E3] text-[10px] font-bold uppercase tracking-wide shrink-0">
                  {getRoleDisplayLabel(userProfile.rol)}
                </span>
              )}
            </div>
            <p className="text-[11px] truncate tabular-nums text-[#6E6E73]">
              {totalItemsCount.toLocaleString('es-AR')} registros · FEFO / FIFO + Escáner
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleClearChat}
            disabled={isSending}
            className="min-h-[34px] px-2 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors shrink-0 text-[#6E6E73] hover:text-[#1D1D1F] hover:bg-black/[0.05]"
            title="Nueva consulta (limpiar chat)"
          >
            <Trash2 className="w-4 h-4" />
            {!compactDrawer && <span className="hidden sm:inline">Nueva consulta</span>}
          </button>

          {compactDrawer && onClose && (
            <button
              type="button"
              onClick={onClose}
              className="min-h-[34px] min-w-[34px] rounded-lg text-[#6E6E73] hover:text-[#1D1D1F] hover:bg-black/[0.05] flex items-center justify-center transition-colors"
              title="Minimizar chat"
              aria-label="Minimizar chat"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Chat message feed */}
      <div
        className={
          compactDrawer
            ? 'flex-1 overflow-y-auto px-3 py-3 space-y-3 bg-[#F5F5F7]'
            : 'flex-1 overflow-y-auto px-3 sm:px-5 py-4 space-y-4 bg-[#F5F5F7] sm:border-x border-black/[0.07]'
        }
      >
        {messages.map((msg) => {
          const isUser = msg.role === 'user';
          return (
            <div key={msg.id} className={`flex gap-2.5 ${isUser ? 'justify-end' : 'justify-start'}`}>
              {!isUser && (
                <div className="w-8 h-8 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0 mt-0.5">
                  <Bot className="w-4 h-4 text-orange-400" />
                </div>
              )}

              <div
                className={`max-w-[88%] sm:max-w-[78%] rounded-2xl px-4 py-3 ${
                  isUser
                    ? 'bg-slate-900 text-white rounded-br-sm'
                    : msg.isError
                    ? 'bg-red-50 border border-red-200 text-red-900 rounded-bl-sm'
                    : 'bg-white border border-slate-200 text-slate-900 rounded-bl-sm shadow-xs'
                }`}
              >
                {msg.imageUrl && (
                  <div className="mb-2.5 overflow-hidden rounded-xl border border-white/15 bg-black/20">
                    <img
                      src={msg.imageUrl}
                      alt="Imagen adjunta por el operario"
                      className="max-h-52 w-auto object-contain mx-auto"
                    />
                  </div>
                )}

                {msg.scannedCode && (
                  <div className="mb-1.5 flex items-center gap-1.5 text-xs font-mono text-orange-300">
                    <ScanBarcode className="w-3.5 h-3.5" />
                    <span>Código escaneado: {msg.scannedCode}</span>
                  </div>
                )}

                {isUser ? (
                  <p className="text-sm sm:text-[15px] leading-relaxed whitespace-pre-wrap">{msg.text}</p>
                ) : (
                  <MarkdownText text={msg.text} />
                )}

                {msg.toolActions && msg.toolActions.length > 0 && (
                  <div className="mt-2.5 pt-2 border-t border-slate-100 flex flex-wrap gap-x-3 gap-y-1 text-[11px] font-medium text-slate-500">
                    {msg.toolActions.map((action, idx) => (
                      <span key={idx} className="inline-flex items-center gap-1">
                        <Wrench className="w-3 h-3 text-orange-600 shrink-0" />
                        <span>{action}</span>
                      </span>
                    ))}
                  </div>
                )}

                <div
                  className={`mt-1.5 text-[11px] tabular-nums ${
                    isUser ? 'text-slate-400 text-right' : 'text-slate-400'
                  }`}
                >
                  {msg.timestamp}
                </div>
              </div>

              {isUser && (
                <div className="w-8 h-8 rounded-lg bg-orange-600 text-white flex items-center justify-center shrink-0 mt-0.5">
                  <User className="w-4 h-4" />
                </div>
              )}
            </div>
          );
        })}

        {/* Starter quick actions when only welcome message exists */}
        {messages.length === 1 && !isSending && (
          <div className="pt-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2">
              Consultas rápidas de depósito
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {quickPrompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void sendMessage(prompt)}
                  className="text-left min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white border border-slate-200 hover:border-orange-400 hover:bg-orange-50/40 text-sm font-medium text-slate-800 transition-colors"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}

        {isSending && (
          <div className="flex items-start gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-slate-900 text-orange-400 flex items-center justify-center shrink-0">
              <Bot className="w-4 h-4" />
            </div>
            <div className="bg-white border border-slate-200 rounded-2xl rounded-bl-sm px-4 py-3 flex items-center gap-2.5">
              <div className="w-4 h-4 border-2 border-orange-600 border-t-transparent rounded-full animate-spin shrink-0" />
              <span className="text-sm font-medium text-slate-700">
                {activeStatus || 'Procesando...'}
              </span>
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Composer */}
      <div
        className={
          compactDrawer
            ? 'bg-white border-t border-slate-200 p-2.5 shrink-0 space-y-2'
            : 'bg-white border-t sm:border border-slate-200 sm:rounded-b-2xl p-2.5 sm:p-3 shrink-0 space-y-2'
        }
      >
        {pendingImage && (
          <div className="flex items-center gap-3 p-2 bg-slate-50 border border-slate-200 rounded-xl">
            <img
              src={pendingImage.dataUrl}
              alt="Vista previa"
              className="w-12 h-12 rounded-lg object-cover border border-slate-300 shrink-0"
            />
            <div className="flex-1 min-w-0">
              <p className="text-xs font-bold text-slate-800 truncate">Foto lista para analizar</p>
              <p className="text-xs text-slate-500 truncate">
                El agente leerá el código o etiqueta automáticamente
              </p>
            </div>
            <button
              type="button"
              onClick={() => setPendingImage(null)}
              className="min-h-[40px] min-w-[40px] rounded-lg hover:bg-slate-200 flex items-center justify-center text-slate-600"
              aria-label="Quitar foto"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Hidden file inputs for rear camera capture and gallery */}
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={handleImageSelected}
          className="hidden"
        />
        <input
          ref={galleryInputRef}
          type="file"
          accept="image/*"
          onChange={handleImageSelected}
          className="hidden"
        />

        <div className="flex items-end gap-1.5">
          {/* Live barcode scanner trigger */}
          <button
            type="button"
            onClick={() => setScannerOpen(true)}
            disabled={isSending}
            className={`min-h-[42px] ${
              compactDrawer ? 'min-w-[42px] px-2.5' : 'min-w-[48px] px-3'
            } rounded-xl bg-orange-600 hover:bg-orange-700 active:scale-[0.98] text-white font-semibold text-xs flex items-center justify-center gap-1.5 transition-all shrink-0 disabled:opacity-50`}
            title="Escanear código de barras con cámara en vivo"
          >
            <ScanBarcode className="w-4.5 h-4.5 shrink-0" />
            {!compactDrawer && <span className="hidden md:inline">Escanear</span>}
          </button>

          {/* Photo capture button */}
          <button
            type="button"
            onClick={() => cameraInputRef.current?.click()}
            disabled={isSending}
            className="min-h-[42px] min-w-[40px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 flex items-center justify-center transition-colors shrink-0 disabled:opacity-50"
            title="Sacar foto a etiqueta o código"
            aria-label="Sacar foto con cámara"
          >
            <Camera className="w-4.5 h-4.5" />
          </button>

          {/* Gallery upload button */}
          <button
            type="button"
            onClick={() => galleryInputRef.current?.click()}
            disabled={isSending}
            className="min-h-[42px] min-w-[40px] rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 flex items-center justify-center transition-colors shrink-0 disabled:opacity-50"
            title="Adjuntar imagen desde galería"
            aria-label="Adjuntar imagen"
          >
            <ImagePlus className="w-4.5 h-4.5" />
          </button>

          {/* Text input */}
          <div className="flex-1 min-w-0">
            <textarea
              ref={textareaRef}
              rows={1}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                compactDrawer
                  ? 'Consultar stock, FIFO o mover...'
                  : 'Escribí código, producto o acción (ej: sacar 10 de 779...)'
              }
              className="w-full min-h-[42px] max-h-28 px-3 py-2.5 rounded-xl border border-slate-300 bg-slate-50 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-orange-500 focus:border-orange-500 resize-none"
            />
          </div>

          {/* Send button */}
          <button
            type="button"
            onClick={() => void sendMessage()}
            disabled={isSending || (!inputText.trim() && !pendingImage)}
            className="min-h-[42px] min-w-[42px] rounded-xl bg-slate-900 hover:bg-slate-800 active:scale-[0.98] text-white flex items-center justify-center transition-all shrink-0 disabled:opacity-40"
            aria-label="Enviar mensaje"
          >
            <Send className="w-4.5 h-4.5" />
          </button>
        </div>
      </div>

      <BarcodeScannerModal
        isOpen={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onDetected={handleBarcodeScanned}
        title="Escanear código para Mat IA"
      />
    </div>
  );
};
