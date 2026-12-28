import type { VercelRequest, VercelResponse } from '@vercel/node';
import crypto from 'node:crypto';

const DEFAULT_SPREADSHEET_ID =
  process.env.GOOGLE_SPREADSHEET_ID ||
  process.env.VITE_GOOGLE_SPREADSHEET_ID ||
  '19D1RyDKNT4mt1FtMUPmZCO9eBmUCMamHk7cl58Zne0M';

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getServiceAccountAccessToken(): Promise<string | null> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim();
  const privateKeyRaw = process.env.GOOGLE_PRIVATE_KEY;
  if (!email || !privateKeyRaw) return null;

  const privateKey = privateKeyRaw.replace(/\\n/g, '\n');
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(
    JSON.stringify({
      iss: email,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now,
    })
  );

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  const signature = base64Url(signer.sign(privateKey));
  const jwt = `${header}.${claim}.${signature}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });

  if (!tokenRes.ok) {
    throw new Error(`Error OAuth Service Account (${tokenRes.status})`);
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  return tokenJson.access_token ?? null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  try {
    const token = await getServiceAccountAccessToken();
    if (!token) {
      return res.status(200).json({
        configured: false,
        message:
          'Configurá GOOGLE_SERVICE_ACCOUNT_EMAIL y GOOGLE_PRIVATE_KEY en Vercel para sincronización server-side.',
      });
    }

    const spreadsheetId = String(
      req.query.spreadsheetId || req.body?.spreadsheetId || DEFAULT_SPREADSHEET_ID
    );

    if (req.method === 'GET') {
      const ranges = [
        `'Base de Datos'!A:L`,
        `'Articulos'!A:G`,
        `'Posiciones'!A:C`,
        `'Reposicion_Programada'!A:S`,
        `'Registro_Bajadas'!A:P`,
      ];
      const params = new URLSearchParams();
      for (const r of ranges) params.append('ranges', r);
      params.set('valueRenderOption', 'FORMATTED_VALUE');

      const sheetsRes = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
          spreadsheetId
        )}/values:batchGet?${params.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );

      if (!sheetsRes.ok) {
        const text = await sheetsRes.text();
        return res.status(sheetsRes.status).json({ configured: true, error: text });
      }

      const data = (await sheetsRes.json()) as {
        valueRanges?: Array<{ values?: string[][] }>;
      };
      const vr = data.valueRanges || [];
      return res.status(200).json({
        configured: true,
        spreadsheetId,
        ranges: {
          baseDatos: vr[0]?.values || [],
          articulos: vr[1]?.values || [],
          posiciones: vr[2]?.values || [],
          reposicionProgramada: vr[3]?.values || [],
          registroBajadas: vr[4]?.values || [],
        },
      });
    }

    if (req.method === 'POST') {
      const { action, items, values } = req.body || {};

      if (action === 'upsertItems' && Array.isArray(items)) {
        const updates: Array<{ range: string; values: unknown[][] }> = [];
        const appends: unknown[][] = [];

        for (const entry of items) {
          if (entry.sheetRow && Number(entry.sheetRow) >= 2) {
            updates.push({
              range: `'Base de Datos'!A${entry.sheetRow}:K${entry.sheetRow}`,
              values: [entry.values],
            });
          } else {
            appends.push(entry.values);
          }
        }

        if (updates.length > 0) {
          const updRes = await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
              spreadsheetId
            )}/values:batchUpdate`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: updates }),
            }
          );
          if (!updRes.ok) {
            return res.status(updRes.status).json({ ok: false, error: await updRes.text() });
          }
        }

        if (appends.length > 0) {
          const appRes = await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
              spreadsheetId
            )}/values/${encodeURIComponent(`'Base de Datos'!A:K`)}:append?valueInputOption=USER_ENTERED`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({ values: appends }),
            }
          );
          if (!appRes.ok) {
            return res.status(appRes.status).json({ ok: false, error: await appRes.text() });
          }
        }

        return res.status(200).json({ ok: true });
      }

      if (action === 'appendBajada' && Array.isArray(values)) {
        const appRes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
            spreadsheetId
          )}/values/${encodeURIComponent(`'Registro_Bajadas'!A:P`)}:append?valueInputOption=USER_ENTERED`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ values: [values] }),
          }
        );
        if (!appRes.ok) {
          return res.status(appRes.status).json({ ok: false, error: await appRes.text() });
        }
        return res.status(200).json({ ok: true });
      }

      if (action === 'syncReplenishments' && Array.isArray(req.body?.rows)) {
        const range = encodeURIComponent(`'Reposicion_Programada'!A:S`);
        await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
            spreadsheetId
          )}/values/${range}:clear`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        const putRes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
            spreadsheetId
          )}/values/${range}?valueInputOption=USER_ENTERED`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ values: req.body.rows }),
          }
        );
        if (!putRes.ok) {
          return res.status(putRes.status).json({ ok: false, error: await putRes.text() });
        }
        return res.status(200).json({ ok: true });
      }

      return res.status(400).json({ ok: false, error: 'Acción no soportada.' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({
      configured: true,
      error: err instanceof Error ? err.message : 'Error interno en /api/sheets',
    });
  }
}
