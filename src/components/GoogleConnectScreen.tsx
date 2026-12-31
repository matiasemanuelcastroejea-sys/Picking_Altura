import React from 'react';
import {
  FileSpreadsheet,
  ShieldCheck,
  RefreshCw,
  AlertTriangle,
  Sparkles,
  ExternalLink,
  Moon,
  Sun,
} from 'lucide-react';
import { PROJECT_SPREADSHEET_ID } from '../lib/googleSheets';

interface GoogleConnectScreenProps {
  isSigningIn: boolean;
  isLoadingDemo?: boolean;
  noticeMessage: string | null;
  userEmail?: string | null;
  isDarkMode?: boolean;
  onToggleDarkMode?: () => void;
  onSignIn: () => void;
  onEnterLocalPreview?: () => void;
}

export const GoogleConnectScreen: React.FC<GoogleConnectScreenProps> = ({
  isSigningIn,
  isLoadingDemo = false,
  noticeMessage,
  userEmail,
  isDarkMode = false,
  onToggleDarkMode,
  onSignIn,
  onEnterLocalPreview,
}) => {
  const sheetUrl = `https://docs.google.com/spreadsheets/d/${PROJECT_SPREADSHEET_ID}/edit`;

  return (
    <div className="min-h-dvh bg-[#F5F5F7] text-[#1D1D1F] flex flex-col">
      {/* Apple Frosted Top Bar */}
      <header className="h-14 apple-glass border-b border-black/[0.08] px-4 sm:px-6 flex items-center justify-between sticky top-0 z-20">
        <div className="flex items-center gap-2.5">
          <img
            src="/logo.png"
            alt="MAT IA · SGA - Gestión de Almacén"
            className="w-9 h-9 rounded-[9px] object-contain shrink-0 shadow-xs"
          />
          <div>
            <h1 className="text-[15px] font-semibold tracking-[-0.02em] leading-none text-[#1D1D1F]">
              SGA - Gestión de Almacén
            </h1>
            <p className="text-[11px] text-[#6E6E73] font-medium mt-0.5">
              Google Sheets en vivo
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {onToggleDarkMode && (
            <button
              type="button"
              onClick={onToggleDarkMode}
              className="min-h-[34px] min-w-[34px] px-2 rounded-full bg-black/[0.05] hover:bg-black/[0.08] text-[#1D1D1F] flex items-center justify-center transition-colors"
              title={isDarkMode ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
              aria-label={isDarkMode ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro'}
            >
              {isDarkMode ? (
                <Sun className="w-4 h-4 text-[#FFD070]" />
              ) : (
                <Moon className="w-4 h-4 text-[#6E6E73]" />
              )}
            </button>
          )}
          <a
            href={sheetUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[#0071E3] hover:text-[#0062C4] px-3 py-1.5 rounded-full bg-[#0071E3]/[0.08] hover:bg-[#0071E3]/[0.14] transition-colors"
          >
            <span>Picking_Altura_2.7</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-4 sm:p-5">
        <div className="w-full max-w-[468px] bg-white rounded-[24px] border border-black/[0.07] apple-card-shadow overflow-hidden">
          <div className="px-6 pt-5 pb-4 text-center space-y-2.5 border-b border-black/[0.06]">
            <div className="inline-flex items-center justify-center px-5 py-2.5 rounded-2xl bg-[#0B1426] border border-white/10 shadow-sm mx-auto">
              <img
                src="/sga_horiz.png"
                alt="MAT IA · SGA - Gestión de Almacén"
                className="h-12 sm:h-14 w-auto object-contain"
              />
            </div>
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#0071E3]/[0.09] text-[#0071E3] text-[11px] font-semibold tracking-tight">
              <FileSpreadsheet className="w-3.5 h-3.5" />
              <span>Conexión directa · Solo Picking_Altura_2.7</span>
            </div>
            <h2 className="text-[22px] font-bold tracking-[-0.03em] leading-tight text-[#1D1D1F]">
              SGA - Gestión de Almacén
            </h2>
            <p className="text-[13px] text-[#6E6E73] leading-snug max-w-sm mx-auto">
              Iniciá sesión con Google para abrir directamente Picking_Altura_2.7 sin listar otros archivos de tu Drive.
            </p>
          </div>

          <div className="p-5 sm:p-6 space-y-4">
            {userEmail && (
              <div className="p-3 rounded-2xl bg-[#FFF9EF] border border-[#FFDBA3] text-xs text-[#7A3E00] font-medium">
                Sesión detectada ({userEmail}). Volvé a autorizar el acceso a Google Sheets para leer y actualizar tu planilla en vivo.
              </div>
            )}

            {noticeMessage && (
              <div className="p-3 rounded-2xl bg-[#FFF2F1] border border-[#FFC2BE] text-xs text-[#8C000E] font-medium flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-[#D70015] shrink-0 mt-0.5" />
                <span>{noticeMessage}</span>
              </div>
            )}

            <div className="space-y-2 text-sm">
              <div className="flex items-start gap-3 p-2.5 rounded-xl bg-[#F5F5F7]">
                <div className="w-7 h-7 rounded-lg bg-white border border-black/[0.06] text-[#248A3D] flex items-center justify-center shrink-0 shadow-2xs">
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                </div>
                <div>
                  <p className="font-semibold text-[#1D1D1F] text-[13px] leading-snug">
                    Stock, Artículos, Posiciones y Reposición
                  </p>
                  <p className="text-[11.5px] text-[#6E6E73] leading-snug mt-0.5">
                    Vincula <span className="font-mono font-medium text-[#1D1D1F]">Picking_Altura_2.7</span> con Unidades por Bulto, niveles y agenda de repositores.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3 p-2.5 rounded-xl bg-[#F5F5F7]">
                <div className="w-7 h-7 rounded-lg bg-white border border-black/[0.06] text-[#0071E3] flex items-center justify-center shrink-0 shadow-2xs">
                  <ShieldCheck className="w-3.5 h-3.5" />
                </div>
                <div>
                  <p className="font-semibold text-[#1D1D1F] text-[13px] leading-snug">
                    Cambios confirmados celda por celda
                  </p>
                  <p className="text-[11.5px] text-[#6E6E73] leading-snug mt-0.5">
                    Cada egreso, ingreso por Excel o bajada de altura se confirma antes de escribir en Google Sheets.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3 p-2.5 rounded-xl bg-[#F5F5F7]">
                <div className="w-7 h-7 rounded-lg bg-white border border-black/[0.06] text-[#C96A00] flex items-center justify-center shrink-0 shadow-2xs">
                  <RefreshCw className="w-3.5 h-3.5" />
                </div>
                <div>
                  <p className="font-semibold text-[#1D1D1F] text-[13px] leading-snug">
                    Sincronización directa sin duplicados
                  </p>
                  <p className="text-[11.5px] text-[#6E6E73] leading-snug mt-0.5">
                    Trabajá en equipo desde celular o PC con escáner de códigos, Repositores, Mulero y Mat IA.
                  </p>
                </div>
              </div>
            </div>

            <div className="space-y-2.5 pt-1">
              <button
                type="button"
                disabled={isSigningIn || isLoadingDemo}
                onClick={onSignIn}
                className="w-full min-h-[48px] px-4 rounded-2xl bg-[#0071E3] hover:bg-[#0077ED] active:scale-[0.99] text-white font-semibold text-sm flex items-center justify-center gap-2.5 shadow-sm transition-all disabled:opacity-50"
              >
                {isSigningIn ? (
                  <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                ) : (
                  <span className="w-5 h-5 rounded-full bg-white flex items-center justify-center shrink-0">
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" aria-hidden="true">
                      <path
                        fill="#4285F4"
                        d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
                      />
                      <path
                        fill="#34A853"
                        d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 0 0 0 10.76l3.98-3.09z"
                      />
                      <path
                        fill="#EA4335"
                        d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
                      />
                    </svg>
                  </span>
                )}
                <span>{isSigningIn ? 'Conectando con Google...' : 'Continuar con Google'}</span>
              </button>

              {onEnterLocalPreview && (
                <button
                  type="button"
                  disabled={isSigningIn || isLoadingDemo}
                  onClick={onEnterLocalPreview}
                  className="w-full min-h-[44px] px-4 rounded-2xl bg-[#F5F5F7] hover:bg-[#E8E8ED] active:scale-[0.99] text-[#1D1D1F] border border-black/[0.08] font-medium text-[13.5px] flex items-center justify-center gap-2 transition-all disabled:opacity-50"
                >
                  {isLoadingDemo ? (
                    <span className="w-4 h-4 border-2 border-[#6E6E73] border-t-transparent rounded-full animate-spin" />
                  ) : (
                    <Sparkles className="w-4 h-4 text-[#0071E3]" />
                  )}
                  <span>
                    {isLoadingDemo
                      ? 'Cargando base Picking_Altura_2.7...'
                      : 'Abrir con base integrada (Picking_Altura_2.7)'}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};
