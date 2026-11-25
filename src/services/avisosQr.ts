import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { enviarWhatsApp } from './notificaciones.js';
import { leerAjustes } from './sistema.js';

/**
 * Avisos por WhatsApp al cliente que pidió desde el QR y dejó su número:
 * no tiene que quedarse mirando la página, le llega «confirmado», «preparando» y «¡listo!».
 * Cada aviso se manda una sola vez por pedido (se marca antes de enviar).
 */

/** Número local → internacional: 300 123 4567 → 573001234567 (CO) · 0412 123 4567 → 584121234567 (VE) */
export function normalizarWhatsapp(t: string | null | undefined): string | null {
  if (!t) return null;
  const d = t.replace(/\D/g, '');
  if (/^(57|58)\d{10}$/.test(d)) return d;
  if (/^3\d{9}$/.test(d)) return `57${d}`;
  if (/^04\d{9}$/.test(d)) return `58${d.slice(1)}`;
  if (/^4\d{9}$/.test(d)) return `58${d}`;
  if (d.length >= 11 && d.length <= 15) return d;
  return null;
}

type Etapa = 'confirmado' | 'preparando' | 'listo' | 'rechazado';

const enlace = (token: string) => {
  const base = env.CORS_ORIGIN.split(',')[0]?.trim();
  return base?.startsWith('https://') ? `\n\nVer tu pedido: ${base}/pedir/${token}` : '';
};

function mensaje(etapa: Etapa, p: { lugar: string; nombre: string | null; resumen: { cantidad: number; nombre: string }[]; motivo: string | null; token: string }) {
  const hola = p.nombre ? `Hola ${p.nombre.split(' ')[0]} 👋 ` : '';
  const lista = p.resumen.map((l) => `• ${Number(l.cantidad)} ${l.nombre}`).join('\n');
  switch (etapa) {
    case 'confirmado':
      return `${hola}*Mamba Bistro Bar* recibió tu pedido (${p.lugar}) ✅\n\n${lista}\n\nTe escribimos cuando esté listo. ¡Disfruta mientras tanto!${enlace(p.token)}`;
    case 'preparando':
      return `👨‍🍳 Ya estamos preparando tu pedido de ${p.lugar}.${enlace(p.token)}`;
    case 'listo':
      return `🔔 *¡Tu pedido está listo!* Ya te lo llevamos a ${p.lugar.toLowerCase().startsWith('mesa') ? `la ${p.lugar.toLowerCase()}` : p.lugar}. ¡Buen provecho! 🐍`;
    case 'rechazado':
      return `${hola}no pudimos tomar tu pedido de ${p.lugar}${p.motivo ? `: ${p.motivo}` : ''}. Llama a tu mesero y con gusto te atiende.`;
  }
}

/** Marca y manda un aviso (si no se había mandado ya) */
async function enviar(pedidoId: number, etapa: Etapa) {
  const [p] = await query(
    `UPDATE pedidos_qr p SET avisos_enviados = array_append(avisos_enviados, $2)
      WHERE p.id = $1 AND p.whatsapp IS NOT NULL AND NOT ($2 = ANY(avisos_enviados))
      RETURNING p.whatsapp, p.nombre_cliente, p.resumen, p.motivo,
                (SELECT m.qr_token FROM mesas m WHERE m.id = p.mesa_id) AS token,
                (SELECT CASE WHEN m.tipo = 'barra' THEN 'la barra' ELSE 'Mesa ' || m.numero END FROM mesas m WHERE m.id = p.mesa_id) AS lugar`,
    [pedidoId, etapa],
  );
  if (!p) return;
  try {
    const ok = await enviarWhatsApp(p.whatsapp, mensaje(etapa, { lugar: p.lugar, nombre: p.nombre_cliente, resumen: p.resumen, motivo: p.motivo, token: p.token }));
    if (!ok) console.warn('[avisos-qr] WhatsApp no vinculado: no se avisó al cliente');
  } catch (e) {
    console.warn(`[avisos-qr] no se pudo avisar el pedido ${pedidoId}:`, (e as Error).message);
  }
}

/** Después de aceptar o rechazar un pedido del QR */
export async function avisarPedidoQr(pedidoId: number, etapa: 'confirmado' | 'rechazado') {
  try {
    if (!(await leerAjustes()).qr_avisos_whatsapp) return;
    await enviar(pedidoId, etapa);
  } catch (e) {
    console.warn('[avisos-qr]', (e as Error).message);
  }
}

/**
 * Cocina o barra cambiaron el estado de productos de estas cuentas: si son de un pedido del QR,
 * se avisa «preparando» (solo si lleva cocina) y «¡listo!» cuando todo está listo o entregado.
 */
export async function avisarCambiosQr(cuentaIds: number[]) {
  try {
    if (!cuentaIds.length || !(await leerAjustes()).qr_avisos_whatsapp) return;
    const pedidos = await query<{ id: number; estados: string[]; cocina: boolean }>(
      `SELECT p.id,
              array_agg(i.estado) AS estados,
              bool_or(i.estacion = 'cocina') AS cocina
         FROM pedidos_qr p
         JOIN cuenta_items i ON i.cuenta_id = p.cuenta_id AND i.ronda = p.ronda AND i.estado <> 'anulado'
        WHERE p.cuenta_id = ANY($1::bigint[]) AND p.estado = 'aceptado' AND p.whatsapp IS NOT NULL
          AND p.atendido_en > now() - interval '6 hours'
        GROUP BY p.id`,
      [cuentaIds],
    );
    for (const p of pedidos) {
      // Si ya se entregó todo sin pasar por «listo» (bebidas que se llevan de una), no hace falta avisar
      const todosListos = p.estados.every((e) => e === 'listo' || e === 'entregado') && p.estados.some((e) => e === 'listo');
      if (todosListos) await enviar(p.id, 'listo');
      else if (p.cocina && p.estados.some((e) => e !== 'pendiente')) await enviar(p.id, 'preparando');
    }
  } catch (e) {
    console.warn('[avisos-qr]', (e as Error).message);
  }
}
