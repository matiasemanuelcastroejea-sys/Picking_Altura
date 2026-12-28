# Picking de Altura 2.7 · Apple UI Edition (Vercel Ready)

Aplicación completa de gestión de depósito y picking en altura (portada íntegramente desde Google AI Studio con todas sus funciones originales, rediseñada con visual estilo **Apple HIG**, vinculada a **`Picking_Altura_2.7`** y preparada para desplegar en **Vercel**).

## Todas las funciones incluidas

1. **Stock (Buscador FEFO → FIFO + Escáner)**: búsqueda por código/descripción, escáner de cámara (`html5-qrcode`), ingresos/egresos por unidades o **bultos (`unidadesPorBulto`)**, alertas de retiro de Depósito y edición rápida.
2. **Reposición (Repositores Internos, Externos Fijos y Exportación)**: armado de pedidos de reposición, agenda programada (`Reposicion_Programada`), reglas fijas por día de semana para repositores externos (`EXTERNO_FIJO`), solo en falta y exportación.
3. **Posición (Control de Posiciones)**: inspección completa de una ubicación/posición, traslados en bloque (`mover_posicion_completa`), creación de lotes y control de niveles.
4. **Ingresar Excel (Putaway Masivo)**: carga de archivos `.xlsx` / `.xls` / `.csv`, consolidación automática, recomendaciones en cascada por nicho (`Rubro + Marca`) y guardado masivo en Google Sheets.
5. **Control (Mulero Nivel 2/3, Alertas y Auditoría de Pasillos)**: panel de bajadas de altura para Mulero con registro en `Registro_Bajadas`, alertas activas de Depósito y auditoría completa de FIFO y cohesión de nichos.
6. **Agente IA Multimodal**: drawer flotante conectado a `/api/agent/turn` (Vercel Serverless Function) con lectura de fotos de códigos de barras y las 9 herramientas de `src/lib/agentTools.ts`.
7. **Google Drive + Google Sheets en vivo**: inicio de sesión con Google (Firebase Auth), selector de planillas, detección automática de **`Picking_Altura_2.7`** (`19D1RyDKNT4mt1FtMUPmZCO9eBmUCMamHk7cl58Zne0M`), confirmación celda por celda antes de escribir, y botón de acceso rápido con la base integrada para pruebas locales.

## Despliegue en Vercel

1. Importá el repositorio `matiasemanuelcastroejea-sys/Picking_Altura` en [vercel.com/new](https://vercel.com/new) (Framework Preset: **Vite**).
2. En **Vercel → Settings → Environment Variables**, agregá:
   - `GEMINI_API_KEY`: tu API Key de Google AI Studio (activa el **Agente IA** en `/api/agent/turn`).
   - *(Opcional)* `GEMINI_MODEL=gemini-3.5-flash-lite`
   - *(Opcional)* `VITE_GOOGLE_SPREADSHEET_ID=19D1RyDKNT4mt1FtMUPmZCO9eBmUCMamHk7cl58Zne0M` (ya viene configurada por defecto).
3. En **Firebase Console** (`gen-lang-client-0730138649` → Authentication → Settings → **Authorized domains**), agregá tu dominio de Vercel (ej. `picking-altura.vercel.app`) para habilitar el botón **Continuar con Google**.

## Desarrollo local

```bash
npm install
npm run dev
```
