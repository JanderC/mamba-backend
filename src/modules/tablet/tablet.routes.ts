import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../db/pool.js';
import { R, permitir } from '../../middlewares/auth.js';
import { asegurarTablasQr, cartaQr, crearPedidoQr, cuentaQr, estadoPedidosQr, pedidoQrSchema, pedirCuentaQr } from '../../services/pedidosQr.js';
import {
  agregarVideo, cerrarLlamada, videoConError, estadoMesa, irALlamada, latidoTablet, listarTablets, listarVideos, llamadasActivas, llamarMesonero, revisarPin,
  tabletPorClave, vincularTablet,
} from '../../services/tablets.js';
import { HttpError, notFound } from '../../utils/http.js';

const idNum = (v: string | string[]) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Identificador inválido');
  return n;
};
const idsDe = (v: unknown) => String(v ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 40);

export const motivoSchema = z.object({ motivo: z.string().trim().min(2).max(80).default('Necesito algo') });

// ====================================================================== Público: /api/tablet/:clave (app «Mamba Mesa»)
export const tabletRouter = Router();
tabletRouter.use(async (_req, _res, next) => {
  await asegurarTablasQr();
  next();
});

/** Todo para arrancar: la mesa, la carta y los videos */
tabletRouter.get('/:clave', async (req, res) => {
  const t = await tabletPorClave(String(req.params.clave));
  const [carta, videos] = await Promise.all([cartaQr(t.qr_token), listarVideos(true)]);
  res.set('Cache-Control', 'no-store');
  res.json({ ...carta, tablet: { id: t.id, nombre: t.nombre }, videos });
});

tabletRouter.get('/:clave/estado', async (req, res) => {
  const t = await tabletPorClave(String(req.params.clave));
  res.set('Cache-Control', 'no-store');
  res.json(await estadoMesa(t, idsDe(req.query.ids)));
});

tabletRouter.post('/:clave/pedidos', async (req, res) => {
  const t = await tabletPorClave(String(req.params.clave));
  const datos = pedidoQrSchema.parse(req.body);
  res.status(201).json(await crearPedidoQr(t.qr_token, datos, { ip: `tablet-${t.id}`, tablet_id: t.id }));
});

tabletRouter.get('/:clave/pedidos', async (req, res) => {
  const t = await tabletPorClave(String(req.params.clave));
  res.set('Cache-Control', 'no-store');
  res.json(await estadoPedidosQr(t.qr_token, idsDe(req.query.ids)));
});

tabletRouter.get('/:clave/cuenta', async (req, res) => {
  const t = await tabletPorClave(String(req.params.clave));
  res.set('Cache-Control', 'no-store');
  res.json(await cuentaQr(t.qr_token, idsDe(req.query.ids)));
});

tabletRouter.post('/:clave/cuenta', async (req, res) => {
  const t = await tabletPorClave(String(req.params.clave));
  const { pago, previos } = z.object({ pago: z.string().trim().max(80).nullish(), previos: z.array(z.number().int()).max(40).default([]) }).parse(req.body ?? {});
  res.json(await pedirCuentaQr(t.qr_token, `tablet-${t.id}`, pago, previos));
});

tabletRouter.post('/:clave/llamar', async (req, res) => {
  const t = await tabletPorClave(String(req.params.clave));
  const { motivo } = motivoSchema.parse(req.body ?? {});
  res.json(await llamarMesonero({ id: t.mesa_id, numero: t.numero, tipo: t.tipo }, motivo, t.id));
});

tabletRouter.post('/:clave/latido', async (req, res) => {
  const t = await tabletPorClave(String(req.params.clave));
  const d = z.object({ bateria: z.number().int().min(0).max(100).nullish(), cargando: z.boolean().nullish(), version: z.string().max(20).nullish() }).parse(req.body ?? {});
  await latidoTablet(t.id, d);
  res.json({ ok: true });
});

tabletRouter.post('/:clave/videos/:youtubeId/error', async (req, res) => {
  await tabletPorClave(String(req.params.clave));
  const { codigo } = z.object({ codigo: z.number().int() }).parse(req.body ?? {});
  const id = String(req.params.youtubeId);
  if (!/^[\w-]{11}$/.test(id)) throw new HttpError(400, 'Video inválido');
  await videoConError(id, codigo);
  res.json({ ok: true });
});

tabletRouter.post('/:clave/pin', async (req, res) => {
  const t = await tabletPorClave(String(req.params.clave));
  const { pin } = z.object({ pin: z.string().max(12) }).parse(req.body ?? {});
  res.json(await revisarPin(t.id, pin));
});

// ====================================================================== Panel: /api/admin/tablets (gerencia)
export const tabletsAdminRouter = Router();

tabletsAdminRouter.get('/', permitir(...R.gestion), async (_req, res) => {
  res.json(await listarTablets());
});

/** Se llama desde la tablet al configurarla: el gerente entra con su usuario y elige la mesa */
tabletsAdminRouter.post('/', permitir(...R.gestion), async (req, res) => {
  const d = z.object({ mesa_id: z.number().int(), nombre: z.string().trim().max(40).nullish(), anterior: z.string().max(64).nullish() }).parse(req.body);
  res.status(201).json(await vincularTablet(d.mesa_id, d.nombre ?? null, req.usuario, d.anterior));
});

tabletsAdminRouter.patch('/:id', permitir(...R.gestion), async (req, res) => {
  const d = z.object({ mesa_id: z.number().int().optional(), nombre: z.string().trim().max(40).nullish() }).parse(req.body);
  const [t] = await query(
    `UPDATE tablets SET mesa_id = COALESCE($2, mesa_id), nombre = CASE WHEN $4 THEN $3 ELSE nombre END WHERE id = $1 AND activa RETURNING id`,
    [idNum(req.params.id), d.mesa_id ?? null, d.nombre ?? null, d.nombre !== undefined]);
  if (!t) throw notFound('Tablet');
  res.json({ ok: true });
});

/** Desvincular: la tablet deja de funcionar hasta que la vuelvan a configurar */
tabletsAdminRouter.delete('/:id', permitir(...R.gestion), async (req, res) => {
  await query(`UPDATE tablets SET activa = false WHERE id = $1`, [idNum(req.params.id)]);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------- Videos para niños
tabletsAdminRouter.get('/videos', permitir(...R.gestion), async (_req, res) => {
  res.json(await listarVideos(false));
});

tabletsAdminRouter.post('/videos', permitir(...R.gestion), async (req, res) => {
  const { url } = z.object({ url: z.string().trim().min(5).max(300) }).parse(req.body);
  res.status(201).json(await agregarVideo(url));
});

tabletsAdminRouter.patch('/videos/:id', permitir(...R.gestion), async (req, res) => {
  const d = z.object({ titulo: z.string().trim().min(1).max(150).optional(), activo: z.boolean().optional(), orden: z.number().int().optional(), reintentar: z.boolean().optional() }).parse(req.body);
  const [v] = await query(
    `UPDATE videos_ninos SET titulo = COALESCE($2, titulo), activo = COALESCE($3, activo), orden = COALESCE($4, orden),
            error = CASE WHEN $5 THEN NULL ELSE error END, error_en = CASE WHEN $5 THEN NULL ELSE error_en END WHERE id = $1 RETURNING *`,
    [idNum(req.params.id), d.titulo ?? null, d.activo ?? null, d.orden ?? null, d.reintentar === true]);
  if (!v) throw notFound('Video');
  res.json(v);
});

tabletsAdminRouter.delete('/videos/:id', permitir(...R.gestion), async (req, res) => {
  await query(`DELETE FROM videos_ninos WHERE id = $1`, [idNum(req.params.id)]);
  res.json({ ok: true });
});

// ====================================================================== Panel: /api/admin/llamadas (meseros, barra, caja, gerencia)
export const llamadasRouter = Router();

llamadasRouter.get('/', permitir(...R.servicio), async (_req, res) => {
  res.json(await llamadasActivas());
});

llamadasRouter.post('/:id/voy', permitir(...R.servicio), async (req, res) => {
  res.json(await irALlamada(idNum(req.params.id), req.usuario));
});

llamadasRouter.post('/:id/atendida', permitir(...R.servicio), async (req, res) => {
  res.json(await cerrarLlamada(idNum(req.params.id), req.usuario));
});
