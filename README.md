# Picking Altura 2.7 · Web App (Apple Style)

Aplicación web de gestión de depósito y picking en altura (FEFO → FIFO), diseñada con estética Apple (macOS / iPadOS), integrada con la planilla de Google Sheets **`Picking_Altura_2.7`** (`19D1RyDKNT4mt1FtMUPmZCO9eBmUCMamHk7cl58Zne0M`) y lista para desplegar en **Vercel**.

## Funcionalidades incluidas

- **Resumen del Depósito**: KPIs en tiempo real, distribución vertical por nivel (`Piso`, `1°`, `2°`, `3°`), atención prioritaria y mapa interactivo de pasillos (`PASILLO 1–11`, `DEPOSITO`).
- **Picking & Stock (FEFO → FIFO)**: Búsqueda instantánea por código de barras, descripción, marca, rubro, pasillo y nivel; tarjeta de extracción prioritaria #1; movimientos (`Ingreso`, `Egreso`, `Fijar`, `Editar`, `Mover Posición Completa`) con prevención estricta de stock negativo y alerta automática en retiros de Depósito.
- **Ingreso Inteligente (Putaway)**: Motor en cascada por nicho (`Rubro + Marca`) conectado al catálogo de **10.684 artículos** y **938 posiciones**.
- **Auditoría de Pasillos & FIFO**: Desvíos FIFO (más viejo en Depósito, más viejo en P8–11, niveles invertidos), cohesión de nichos P1–7, nichos dispersos P8–11 y explorador de posiciones libres.
- **Reposición & Bajadas de Altura**: Sincronizado con `Reposicion_Programada` y `Registro_Bajadas`, confirmando bajadas de nivel 2 y 3 con trazabilidad de usuario y fecha.
- **Alertas & Control**: Retiros de Depósito, inconsistencias de stock negativo heredadas y mercadería sin rotación (30+ días).
- **Asistente IA**: Conectado directamente a las 9 herramientas de `src/utils/agentTools.ts` (`executeAgentTool`), con ejecución local instantánea y soporte opcional para Gemini API en `/api/agent`.

## Despliegue en Vercel

1. Subí este proyecto a GitHub e importalo en [vercel.com/new](https://vercel.com/new) (Framework Preset: **Vite**).
2. En **Project Settings → Environment Variables**, elegí cómo conectar en vivo con `Picking_Altura_2.7`:
   - **Opción A (Service Account — sin login del operario):**
     - `GOOGLE_SPREADSHEET_ID=19D1RyDKNT4mt1FtMUPmZCO9eBmUCMamHk7cl58Zne0M`
     - `GOOGLE_SERVICE_ACCOUNT_EMAIL=<tu-sa>@<proyecto>.iam.gserviceaccount.com`
     - `GOOGLE_PRIVATE_KEY=<clave privada PEM>`
     - Compartí la planilla `Picking_Altura_2.7` con el email de la Service Account con permiso de **Editor**.
   - **Opción B (Google OAuth en navegador):**
     - `VITE_GOOGLE_CLIENT_ID=<tu-client-id>.apps.googleusercontent.com`
     - Agregá tu dominio `https://<tu-app>.vercel.app` en *Authorized JavaScript Origins* de Google Cloud Console.
3. *(Opcional)* Agregá `GEMINI_API_KEY` para activar razonamiento conversacional con Gemini sobre `executeAgentTool`.

## Desarrollo local

```bash
npm install
npm run dev
```
