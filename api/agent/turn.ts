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
  {
    name: 'consultar_mi_actividad_hoy',
    description:
      'Consulta la actividad real de HOY del usuario conectado desde Registro_Bajadas y Registro_Actividad, devolviendo cada tarea agrupada con los pasillos y posiciones exactas donde estuvo y el detalle horario. Usala SIEMPRE cuando el usuario pida su resumen del día, pregunte qué hizo hoy, en qué pasillos/posiciones estuvo o quiera hacer su cierre diario.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'registrar_cierre_diario',
    description:
      'Guarda el cierre de jornada del usuario actual en la hoja Cierre_Diario (y refleja un registro en Registro_Actividad), combinando automáticamente su actividad registrada en la app (pasillos y posiciones) con las tareas adicionales que el usuario declaró en el chat. Usala cuando el usuario responda al cierre del día contando qué más hizo o confirmando que no hizo tareas adicionales.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tareas_adicionales: {
          type: Type.STRING,
          description:
            'Resumen claro y prolijo de las tareas adicionales declaradas por el usuario (ej. "Descarga de camión Unilever (14:00-15:30); Orden de pallets vacíos en Pasillo 4"). Si el usuario indicó que no hizo nada extra, usar "Sin tareas adicionales".',
        },
        observaciones: {
          type: Type.STRING,
          description:
            'Observaciones, novedades, roturas o pendientes para el próximo turno mencionados por el usuario (opcional).',
        },
      },
      required: ['tareas_adicionales'],
    },
  },
];

interface AgentUserContextPayload {
  nombre?: string;
  email?: string;
  rol?: string;
  zona?: string;
  turno?: string;
  horaCierre?: string;
  notasDelDia?: string;
  isRegisteredProfile?: boolean;
  isDailyCloseActive?: boolean;
}

const BASE_SYSTEM_INSTRUCTION = `Eres "Mat IA", el analista operativo y asistente inteligente de "SGA - Gestión de Almacén", conectado en tiempo real a toda la base de datos del depósito en Google Sheets (stock por posición, catálogo oficial de posiciones y niveles, hoja Artículos, reposiciones programadas, alertas de control y registro de actividad). Responde siempre en español rioplatense claro, cercano, directo y accionable.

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
5. ACTIVIDAD Y CIERRE DIARIO:
   - Cuando el usuario pregunte qué hizo hoy, en qué pasillos estuvo o pida su cierre del día, llamá SIEMPRE a consultar_mi_actividad_hoy y mostrá las tareas detallando los **pasillos y posiciones exactas** donde trabajó (para que reconozca su trabajo real y no sean números en el aire), y luego preguntale si hizo alguna tarea extra para agregar. Los movimientos CANCELADO y las descargas de Excel no se contabilizan en indicadores ni resúmenes.
   - Cuando el usuario responda contando tareas adicionales que hizo hoy (o aclare que no hizo nada más aparte de lo registrado), llamá SIEMPRE a registrar_cierre_diario con un resumen limpio de lo que contó, confirmale que ya quedó asentado en Cierre_Diario y despedite deseándole simplemente **"¡Buen descanso!"** (nunca digas "Buen provecho").
6. ESTILO DE RESPUESTA: Claro, conciso y cómodo en celular y PC. Nunca inventes cifras ni posiciones.`;

function buildSystemInstruction(userContext?: AgentUserContextPayload): string {
  if (!userContext) return BASE_SYSTEM_INSTRUCTION;

  const lines: string[] = ['', 'CONTEXTO DEL USUARIO ACTUAL:'];
  if (userContext.nombre) lines.push(`- Nombre: ${userContext.nombre} (llamalo por su nombre de forma natural).`);
  if (userContext.email) lines.push(`- Cuenta Google: ${userContext.email}`);
  if (userContext.isRegisteredProfile && userContext.rol) {
    lines.push(`- Rol asignado en Usuarios_MatIA: ${userContext.rol}`);
    if (userContext.rol === 'MULERO') {
      lines.push(
        '- Responsabilidades principales de este Mulero: (1) Bajadas en altura (urgentes y programadas), (2) Asignación/reubicación de posiciones PROVISORIA, (3) Control de alertas activas (inconsistencias y retiros de Depósito), y (4) Control de vencimientos. Cuando pregunte qué hacer o pida tareas, priorizá exactamente esas 4 áreas usando datos reales con analizar_deposito_completo.'
      );
    } else if (userContext.rol === 'REPOSITOR') {
      lines.push(
        '- Foco de este Repositor: reposición de góndola respetando estrictamente FEFO/FIFO y productos en falta.'
      );
    } else if (userContext.rol === 'ENCARGADO') {
      lines.push(
        '- Foco de este Encargado: visión ejecutiva del depósito, auditoría FIFO, alertas activas, capacidad y seguimiento operativo.'
      );
    }
  }
  if (userContext.zona) lines.push(`- Zona / Pasillos asignados: ${userContext.zona}`);
  if (userContext.turno) lines.push(`- Turno: ${userContext.turno}`);
  if (userContext.notasDelDia) {
    lines.push(`- Consigna / Nota del encargado para hoy: "${userContext.notasDelDia}" (tenela muy presente al sugerir tareas).`);
  }
  if (userContext.isDailyCloseActive) {
    lines.push(
      '- ESTADO ACTUAL: Estás en la conversación de CIERRE DEL DÍA con este usuario. Ya le mostraste el resumen real con sus pasillos y posiciones. Cuando te cuente qué tareas extra hizo (o te diga que no hizo nada más), invocá inmediatamente registrar_cierre_diario para guardarlo y cerrá deseándole simplemente "¡Buen descanso!" (no digas "Buen provecho").'
    );
  }

  return `${BASE_SYSTEM_INSTRUCTION}\n${lines.join('\n')}`;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { contents, userContext } = (req.body || {}) as {
      contents?: Content[];
      userContext?: AgentUserContextPayload;
    };
    if (!Array.isArray(contents) || contents.length === 0) {
      return res.status(400).json({ error: 'Se requiere el historial de mensajes (contents).' });
    }

    const ai = getGenAIClient();
    const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
    const response = await ai.models.generateContent({
      model,
      contents,
      config: {
        systemInstruction: buildSystemInstruction(userContext),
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
