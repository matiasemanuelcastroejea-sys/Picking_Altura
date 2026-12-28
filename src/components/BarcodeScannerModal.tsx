import React, { useEffect, useRef, useState } from 'react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import { Camera, Flashlight, FlashlightOff, Keyboard, X, AlertTriangle, RotateCcw } from 'lucide-react';

interface BarcodeScannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onDetected: (code: string) => void;
  title?: string;
}

const READER_ELEMENT_ID = 'barcode-scanner-reader';

function playScanBeep() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1180, ctx.currentTime);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.12);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.13);
  } catch {
    // Ignore audio errors on restricted devices
  }
}

export const BarcodeScannerModal: React.FC<BarcodeScannerModalProps> = ({
  isOpen,
  onClose,
  onDetected,
  title = 'Escanear código de barras',
}) => {
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const handledRef = useRef(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    if (!isOpen) return;

    handledRef.current = false;
    setCameraError(null);
    setTorchSupported(false);
    setTorchOn(false);
    setManualCode('');
    setIsStarting(true);

    let cancelled = false;
    let instance: Html5Qrcode | null = null;

    const startScanner = async () => {
      try {
        // Wait a tick for the modal DOM container to mount
        await new Promise((r) => setTimeout(r, 80));
        if (cancelled) return;

        instance = new Html5Qrcode(READER_ELEMENT_ID, {
          verbose: false,
          formatsToSupport: [
            Html5QrcodeSupportedFormats.EAN_13,
            Html5QrcodeSupportedFormats.EAN_8,
            Html5QrcodeSupportedFormats.CODE_128,
            Html5QrcodeSupportedFormats.QR_CODE,
            Html5QrcodeSupportedFormats.UPC_A,
            Html5QrcodeSupportedFormats.UPC_E,
            Html5QrcodeSupportedFormats.CODE_39,
          ],
        });
        scannerRef.current = instance;

        const config = {
          fps: 12,
          qrbox: (viewfinderWidth: number, viewfinderHeight: number) => {
            const width = Math.min(Math.floor(viewfinderWidth * 0.84), 320);
            const height = Math.min(Math.floor(viewfinderHeight * 0.44), 170);
            return { width: Math.max(width, 200), height: Math.max(height, 110) };
          },
          aspectRatio: 1.333,
        };

        await instance.start(
          { facingMode: 'environment' },
          config,
          (decodedText) => {
            if (handledRef.current) return;
            const cleaned = decodedText.trim();
            if (!cleaned) return;
            handledRef.current = true;
            playScanBeep();
            if (navigator.vibrate) {
              navigator.vibrate(60);
            }
            onDetected(cleaned);
            onClose();
          },
          () => {
            // Frame without barcode — ignore
          }
        );

        if (cancelled) {
          await instance.stop().catch(() => {});
          return;
        }

        setIsStarting(false);

        // Check torch/flash support safely
        try {
          const capabilities = instance.getRunningTrackCameraCapabilities();
          const torchFeature = capabilities?.torchFeature?.();
          if (torchFeature && torchFeature.isSupported()) {
            setTorchSupported(true);
          }
        } catch {
          setTorchSupported(false);
        }
      } catch (err: unknown) {
        if (cancelled) return;
        setIsStarting(false);
        const msg = err instanceof Error ? err.message : String(err);
        if (/permission|NotAllowedError/i.test(msg)) {
          setCameraError('Permiso de cámara denegado. Habilitá el acceso a la cámara en el navegador o ingresá el código manualmente.');
        } else if (/NotFoundError|Requested device not found/i.test(msg)) {
          setCameraError('No se detectó una cámara disponible en este dispositivo. Podés escribir el código manualmente.');
        } else {
          setCameraError('No se pudo iniciar la cámara trasera. Verificá que estés en HTTPS o ingresá el código manualmente.');
        }
      }
    };

    startScanner();

    return () => {
      cancelled = true;
      const active = scannerRef.current;
      scannerRef.current = null;
      if (active) {
        if (active.isScanning) {
          active
            .stop()
            .then(() => active.clear())
            .catch(() => {});
        } else {
          try {
            active.clear();
          } catch {
            // ignore
          }
        }
      }
    };
  }, [isOpen, retryKey, onClose, onDetected]);

  const handleToggleTorch = async () => {
    const active = scannerRef.current;
    if (!active || !torchSupported) return;
    try {
      const capabilities = active.getRunningTrackCameraCapabilities();
      const torchFeature = capabilities.torchFeature();
      const next = !torchOn;
      await torchFeature.apply(next);
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = manualCode.trim();
    if (!cleaned) return;
    onDetected(cleaned);
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-950/80 backdrop-blur-sm p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-2xl overflow-hidden border border-slate-200 shadow-2xl flex flex-col max-h-[92dvh]">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3.5 border-b border-slate-200 bg-slate-900 text-white">
          <div className="flex items-center gap-2.5 min-w-0">
            <Camera className="w-5 h-5 text-orange-400 shrink-0" />
            <div className="min-w-0">
              <h2 className="text-base font-bold leading-tight truncate">{title}</h2>
              <p className="text-xs text-slate-300 truncate">EAN-13 · EAN-8 · Code-128 · QR</p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {torchSupported && (
              <button
                type="button"
                onClick={handleToggleTorch}
                className={`min-h-[44px] px-3 rounded-lg flex items-center gap-1.5 text-xs font-semibold transition-colors ${
                  torchOn
                    ? 'bg-amber-400 text-slate-950'
                    : 'bg-slate-800 text-white hover:bg-slate-700'
                }`}
                aria-label={torchOn ? 'Apagar linterna' : 'Encender linterna'}
              >
                {torchOn ? <FlashlightOff className="w-4 h-4" /> : <Flashlight className="w-4 h-4" />}
                <span>{torchOn ? 'Apagar' : 'Linterna'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] min-w-[44px] rounded-lg bg-slate-800 hover:bg-slate-700 flex items-center justify-center text-white transition-colors"
              aria-label="Cerrar escáner"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Camera viewport */}
        <div className="p-4 space-y-4 overflow-y-auto">
          <div className="relative w-full aspect-[4/3] bg-slate-950 rounded-xl overflow-hidden border border-slate-800">
            <div id={READER_ELEMENT_ID} className="w-full h-full" />

            {isStarting && !cameraError && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/90 text-white gap-2 p-4 text-center">
                <div className="w-8 h-8 border-2 border-orange-500 border-t-transparent rounded-full animate-spin" />
                <p className="text-sm font-medium">Iniciando cámara trasera...</p>
              </div>
            )}

            {cameraError && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950 text-white p-5 text-center gap-3">
                <AlertTriangle className="w-9 h-9 text-amber-400" />
                <p className="text-sm text-slate-200 max-w-xs leading-relaxed">{cameraError}</p>
                <button
                  type="button"
                  onClick={() => setRetryKey((k) => k + 1)}
                  className="min-h-[44px] px-4 rounded-lg bg-slate-800 hover:bg-slate-700 text-white text-sm font-semibold flex items-center gap-2"
                >
                  <RotateCcw className="w-4 h-4" />
                  Reintentar cámara
                </button>
              </div>
            )}

            {!isStarting && !cameraError && (
              <div className="pointer-events-none absolute bottom-3 left-3 right-3 text-center">
                <span className="inline-block bg-slate-950/75 text-white text-xs font-medium px-3 py-1.5 rounded-md">
                  Apuntá el código de barras dentro del recuadro
                </span>
              </div>
            )}
          </div>

          {/* Manual fallback */}
          <form onSubmit={handleManualSubmit} className="space-y-2">
            <label
              htmlFor="manual-barcode-input"
              className="flex items-center gap-1.5 text-xs font-semibold text-slate-600 uppercase tracking-wide"
            >
              <Keyboard className="w-3.5 h-3.5" />
              O ingresá el código manualmente
            </label>
            <div className="flex gap-2">
              <input
                id="manual-barcode-input"
                type="text"
                inputMode="numeric"
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
                placeholder="Ej: 7790250040866"
                className="flex-1 min-h-[48px] px-3.5 rounded-xl border border-slate-300 bg-slate-50 font-mono text-base text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-500 focus:border-orange-500"
              />
              <button
                type="submit"
                disabled={!manualCode.trim()}
                className="min-h-[48px] px-5 rounded-xl bg-slate-900 text-white font-semibold text-sm hover:bg-slate-800 disabled:opacity-40 transition-colors shrink-0"
              >
                Usar
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
