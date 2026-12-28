import type { VercelRequest, VercelResponse } from '@vercel/node';

const TOOL_DECLARATIONS = [
  {
    name: 'buscar_producto',
    description: 'Busca un producto por código de barras o descripción y devuelve su posición prioritaria FEFO/FIFO.',
    parameters: {
      type: 'OBJECT',
      properties: {
        codigo: { type: 'STRING' },
        descripcion: { type: 'STRING' },
        solo_con_stock: { type: 'BOOLEAN' },
      },
    },
  },
  {
    name: 'analizar_deposito_completo',
    description: 'Analiza el depósito completo (general, capacidad, fifo, nichos, vencimientos, rotacion, alertas, provisorias, bajadas).',
    parameters: {
      type: 'OBJECT',
      properties: {
        enfoque: { type: 'STRING' },
        dias_sin_rotacion: { type: 'INTEGER' },
        limite: { type: 'INTEGER' },
      },
    },
  },
  {
    name: 'consultar_filtros_avanzados',
    description: 'Filtra inventario por marca, rubro, ubicación, nivel, alertas o consulta posiciones libres del catálogo.',
    parameters: {
      type: 'OBJECT',
      properties: {
        marca: { type: 'STRING' },
        rubro: { type: 'STRING' },
        ubicacion: { type: 'STRING' },
        posicion: { type: 'STRING' },
        nivel: { type: 'INTEGER' },
        solo_posiciones_libres: { type: 'BOOLEAN' },
        limite: { type: 'INTEGER' },
      },
    },
  },
  {
    name: 'recomendar_ubicacion_ingreso',
    description: 'Recomienda la mejor posición para ingresar mercadería respetando nicho y cascada.',
    parameters: {
      type: 'OBJECT',
      properties: {
        codigo: { type: 'STRING' },
        cantidad: { type: 'INTEGER' },
        pasillo_preferido: { type: 'STRING' },
      },
      required: ['codigo'],
    },
  },
  {
    name: 'consultar_inventario',
    description: 'Consulta resumen global, por posición, próximos a vencer o lotes más antiguos.',
    parameters: {
      type: 'OBJECT',
      properties: {
        tipo_consulta: { type: 'STRING' },
        ubicacion: { type: 'STRING' },
        posicion: { type: 'STRING' },
      },
    },
  },
  {
    name: 'mover_posicion_completa',
    description: 'Traslada todas las líneas activas de una posición origen a una destino conservando fechas.',
    parameters: {
      type: 'OBJECT',
      properties: {
        ubicacion_origen: { type: 'STRING' },
        posicion_origen: { type: 'STRING' },
        ubicacion_destino: { type: 'STRING' },
        posicion_destino: { type: 'STRING' },
      },
      required: ['ubicacion_origen', 'posicion_origen', 'ubicacion_destino', 'posicion_destino'],
    },
  },
];

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ configured: false });
  }

  const prompt = String(req.body?.prompt || '').trim();
  if (!prompt) {
    return res.status(400).json({ error: 'Prompt requerido.' });
  }

  try {
    const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(
        apiKey
      )}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: {
            parts: [
              {
                text: 'Sos el asistente operativo de Picking_Altura_2.7 en español rioplatense. Elegí siempre la herramienta de inventario más precisa para responder al operario.',
              },
            ],
          },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
        }),
      }
    );

    if (!geminiRes.ok) {
      return res.status(502).json({ configured: true, error: 'Gemini API error' });
    }

    const data = (await geminiRes.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };

    const parts = data.candidates?.[0]?.content?.parts || [];
    const fnCall = parts.find((p) => p.functionCall)?.functionCall;
    const textPart = parts.find((p) => p.text)?.text;

    if (fnCall) {
      return res.status(200).json({
        toolCall: { name: fnCall.name, args: fnCall.args || {} },
      });
    }

    return res.status(200).json({ reply: textPart || 'Listo.' });
  } catch (err) {
    return res.status(500).json({
      error: err instanceof Error ? err.message : 'Error interno en /api/agent',
    });
  }
}
