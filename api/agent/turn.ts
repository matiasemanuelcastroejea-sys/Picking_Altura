import type { VercelRequest, VercelResponse } from '@vercel/node';
import { GoogleGenAI, Type, type FunctionDeclaration, type Content } from '@google/genai';

function getGenAIClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY no está configurada en las variables de entorno de Vercel.');
  }
  return new GoogleGenAI({ apiKey });
}

const INVENTORY_TOOLS: FunctionDeclaration[] = [
  {
    name: 'buscar_producto',
    description:
      'Busca productos en la base de datos interna del depósito por código de barras (EAN) o por texto de descripción. Devuelve las posiciones ordenadas estrictamente por prioridad de extracción FEFO (Fecha de Vencimiento más próxima primero) y luego FIFO (Fecha de Ingreso más antigua primero).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        codigo: {
          type: Type.STRING,
          description: 'Código de barras / EAN exacto o parcial (ej: "7790250040866").',
        },
        descripcion: {
          type: Type.STRING,
          description: 'Palabras clave de la descripción del producto (ej: "HUGGIES XG", "DOVE JABON").',
        },
        solo_con_stock: {
          type: Type.BOOLEAN,
          description:
            'Si es true (por defecto para picking), filtra solo posiciones con Stock Actual > 0. Si es false, incluye también posiciones con stock 0.',
        },
      },
    },
  },
  {
    name: 'registrar_movimiento_stock',
    description:
      'Registra un ingreso (nuevo lote separado por Fecha de Ingreso, sin consolidar con lotes previos de la misma posición), egreso (descontar) o conteo/fijación de stock en una posición específica. Nunca permite Stock Actual negativo: si un egreso supera el stock disponible, devuelve error con el faltante y las posiciones siguientes sugeridas por FEFO/FIFO. Actualiza automáticamente "Última Actualizacion" con AAAA-MM-DD HH:MM:SS.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: {
          type: Type.STRING,
          description: 'ID interno único del registro a modificar (preferido para egreso o fijar si se conoce).',
        },
        ubicacion: {
          type: Type.STRING,
          description: 'Ubicación del depósito (ej: "PASILLO 1", "DEPOSITO").',
        },
        posicion: {
          type: Type.STRING,
          description: 'Posición exacta dentro de la ubicación (ej: "A57", "TECHO", "P17").',
        },
        codigo: {
          type: Type.STRING,
          description: 'Código de barras / EAN del producto.',
        },
        tipo: {
          type: Type.STRING,
          description:
            'Tipo de movimiento: "ingreso" (crea nuevo lote separado por fecha de ingreso), "egreso" (descontar) o "fijar" (establecer stock contado exacto).',
          enum: ['ingreso', 'egreso', 'fijar'],
        },
        cantidad: {
          type: Type.INTEGER,
          description: 'Cantidad entera mayor o igual a 0.',
        },
        descripcion: {
          type: Type.STRING,
          description: 'Descripción del producto (opcional, útil si se crea un registro nuevo al ingresar).',
        },
        fecha_ingreso: {
          type: Type.STRING,
          description: 'Fecha de ingreso opcional en formato AAAA-MM-DD para el nuevo lote (por defecto hoy).',
        },
        fecha_vencimiento: {
          type: Type.STRING,
          description: 'Fecha de vencimiento opcional en formato AAAA-MM-DD.',
        },
      },
      required: ['tipo', 'cantidad'],
    },
  },
  {
    name: 'crear_nueva_posicion',
    description:
      'Crea un nuevo registro de producto en una ubicación y posición del depósito. Estampa automáticamente "Fecha de Ingreso" (hoy si no se especifica) y "Última Actualizacion" (AAAA-MM-DD HH:MM:SS).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        ubicacion: { type: Type.STRING },
        posicion: { type: Type.STRING },
        codigo: { type: Type.STRING },
        descripcion: { type: Type.STRING },
        stock_actual: { type: Type.INTEGER },
        fecha_ingreso: { type: Type.STRING },
        fecha_vencimiento: { type: Type.STRING },
      },
      required: ['ubicacion', 'posicion', 'codigo', 'descripcion', 'stock_actual'],
    },
  },
  {
    name: 'editar_fila',
    description:
      'Edita campos específicos de una fila existente identificada por su id (Ubicación, Posicion, Código, Descripción, Fecha de Ingreso, Fecha de Vencimiento o Stock Actual >= 0). Estampa automáticamente "Última Actualizacion".',
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING },
        ubicacion: { type: Type.STRING },
        posicion: { type: Type.STRING },
        codigo: { type: Type.STRING },
        descripcion: { type: Type.STRING },
        fecha_ingreso: { type: Type.STRING },
        fecha_vencimiento: { type: Type.STRING },
        stock_actual: { type: Type.INTEGER },
      },
      required: ['id'],
    },
  },
  {
    name: 'mover_posicion_completa',
    description:
      'Traslada EN BLOQUE todas las líneas (o un subconjunto de códigos) desde una Ubicación y Posición de origen hacia una Ubicación y Posición de destino en una sola confirmación y actualización masiva en Google Sheets. Conserva las fechas de ingreso y vencimiento y actualiza automáticamente el nivel del destino según el catálogo Posiciones.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        ubicacion_origen: { type: Type.STRING },
        posicion_origen: { type: Type.STRING },
        ubicacion_destino: { type: Type.STRING },
        posicion_destino: { type: Type.STRING },
        incluir_stock_cero: { type: Type.BOOLEAN },
        codigos_filtrados: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
      },
      required: ['ubicacion_origen', 'posicion_origen', 'ubicacion_destino', 'posicion_destino'],
    },
  },
  {
    name: 'analizar_deposito_completo',
    description:
      'Analiza TODA la base de datos del depósito en tiempo real (stock, catálogo de posiciones ocupadas y libres, desvíos FIFO entre zonas y niveles, mercadería fuera de nicho en Pasillos 1-7, nichos dispersos en Pasillos 8-11, vencimientos, rotación/stock sin movimiento, alertas activas, posiciones provisorias y bajadas de altura programadas) y genera recomendaciones concretas priorizadas.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        enfoque: {
          type: Type.STRING,
          enum: [
            'general',
            'fifo',
            'nichos',
            'vencimientos',
            'rotacion',
            'alertas',
            'provisorias',
            'bajadas',
            'capacidad',
          ],
        },
        dias_sin_rotacion: { type: Type.INTEGER },
        limite: { type: Type.INTEGER },
      },
    },
  },
  {
    name: 'consultar_filtros_avanzados',
    description:
      'Consulta la base completa filtrando por marca, submarca, rubro, subrubro, ubicación, posición, nivel (0=Piso, 1=Primer nivel, 2=Segundo nivel, 3=Tercer nivel), alertas, provisorias o texto libre. También permite listar TODAS LAS POSICIONES LIBRES reales del catálogo Posiciones usando solo_posiciones_libres: true.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        marca: { type: Type.STRING },
        submarca: { type: Type.STRING },
        rubro: { type: Type.STRING },
        subrubro: { type: Type.STRING },
        ubicacion: { type: Type.STRING },
        posicion: { type: Type.STRING },
        nivel: { type: Type.INTEGER },
        solo_con_stock: { type: Type.BOOLEAN },
        solo_alertas: { type: Type.BOOLEAN },
        solo_provisorias: { type: Type.BOOLEAN },
        solo_posiciones_libres: { type: Type.BOOLEAN },
        texto: { type: Type.STRING },
        limite: { type: Type.INTEGER },
      },
    },
  },
  {
    name: 'recomendar_ubicacion_ingreso',
    description:
      'Ejecuta el motor oficial de ingreso de mercadería para recomendar la mejor posición donde guardar un producto según las reglas reales del depósito (nichos Rubro+Marca en Pasillos 1-7, lote más nuevo en orden cronológico, rebalse en Pasillos 8-11, Depósito y posiciones PROVISORIA).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        codigo: { type: Type.STRING },
        descripcion: { type: Type.STRING },
        cantidad: { type: Type.INTEGER },
        fecha_vencimiento: { type: Type.STRING },
        pasillo_preferido: { type: Type.STRING },
      },
      required: ['codigo'],
    },
  },
  {
    name: 'consultar_inventario',
    description:
      'Consulta puntual del inventario: ver qué hay en una Ubicación o Posición específica, listar lotes próximos a vencer (FEFO), listar los lotes más antiguos (FIFO), o ver un resumen por ubicación.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tipo_consulta: {
          type: Type.STRING,
          enum: ['por_posicion', 'proximos_vencer', 'mas_antiguos', 'resumen'],
        },
        ubicacion: { type: Type.STRING },
        posicion: { type: Type.STRING },
        limite: { type: Type.INTEGER },
      },
      required: ['tipo_consulta'],
    },
  },
];

const SYSTEM_INSTRUCTION = `Eres el analista operativo y asistente inteligente de "SGA - Gestión de Almacén", conectado en tiempo real a toda la base de datos del depósito en Google Sheets (stock por posición, catálogo oficial de posiciones y niveles, hoja Artículos, reposiciones programadas y alertas de control). Responde siempre en español rioplatense claro, directo y accionable.

REGLAS DEL DEPÓSITO QUE DEBES CONOCER Y APLICAR SIEMPRE:
- **Niveles**: Usa SIEMPRE nombres claros en español: **Piso**, **Primer nivel**, **Segundo nivel**, **Tercer nivel** (NUNCA escribas "N0", "N1", "N2" ni "N3").
- **Nicho**: Productos del mismo **Rubro + Marca**. Los **Pasillos 1 a 7** son pasillos hogar por nicho; **Pasillos 8 a 11** son rebalse (juntando mercadería del mismo nicho); **Depósito** es reserva general.
- **Orden de extracción (Picking)**: Primero FEFO (Fecha de Vencimiento más próxima) y luego FIFO (Fecha de Ingreso más antigua). Lo más viejo siempre debe quedar accesible (Piso / Primer nivel / Pasillos 1-7) y lo más nuevo en niveles superiores o rebalse.
- **Posiciones PROVISORIA**: Mercadería sin posición previa asignada que entró a su pasillo hogar pendiente de reubicación definitiva.

REGLAS CRÍTICAS DE USO DE HERRAMIENTAS:
1. ANÁLISIS COMPLETO Y RECOMENDACIONES PROACTIVAS: Usa analizar_deposito_completo y da recomendaciones concretas con datos reales.
2. TRASLADOS DE POSICIÓN EN BLOQUE: Usa SIEMPRE mover_posicion_completa cuando pidan mover una posición entera.
3. LECTURA DE IMÁGENES / CÓDIGOS DE BARRAS: Leé todos los dígitos y llamá a la herramienta correspondiente.
4. PICKING FEFO -> FIFO Y MOVIMIENTOS: Destacá en negrita la posición prioritaria #1. Nunca permitas stock negativo.
5. ESTILO DE RESPUESTA: Claro, conciso y cómodo en celular y PC. Nunca inventes cifras.`;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { contents } = (req.body || {}) as { contents?: Content[] };
    if (!Array.isArray(contents) || contents.length === 0) {
      return res.status(400).json({ error: 'Se requiere el historial de mensajes (contents).' });
    }

    const ai = getGenAIClient();
    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const response = await ai.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        tools: [{ functionDeclarations: INVENTORY_TOOLS }],
        temperature: 0.2,
      },
    });

    const candidateContent = response.candidates?.[0]?.content ?? null;
    const functionCalls = response.functionCalls ?? [];
    const text = response.text ?? '';

    return res.status(200).json({
      text,
      functionCalls,
      modelContent: candidateContent,
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Error al comunicarse con el asistente.';
    console.error('[/api/agent/turn] error:', err);
    return res.status(500).json({ error: message });
  }
}
