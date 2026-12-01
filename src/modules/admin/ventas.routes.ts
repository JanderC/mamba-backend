import { avisarCambiosQr } from '../../services/avisosQr.js';
import { Router } from 'express';
import { z } from 'zod';
import { type Db, query, tx } from '../../db/pool.js';
import { R, permitir } from '../../middlewares/auth.js';
import { agregarItems, anularCuenta, anularItem, cerrar, detalleCuenta, itemSchema, pagar, pagoSchema, recalcular } from '../../services/cuentas.js';
import { SELECT_COMANDA, liberarImpresion, reclamarParaImprimir } from '../../services/impresion.js';
import { jornada, leerAjustes, tasaVigente } from '../../services/sistema.js';
import { emitir, lugarDe } from '../../services/vivo.js';
import { HttpError, notFound } from '../../utils/http.js';
import { MONEDAS, type Moneda, convertir, preciosEnTodas, redondearMoneda } from '../../utils/moneda.js';

// ====================================================================== Catálogo para el POS
export const posRouter = Router();

/**
 * Todo lo que la pantalla de pedido necesita en una sola llamada: categorías → productos → presentaciones
 * con precio en las 3 monedas, ingredientes que se pueden quitar, adicionales, y las cervezas en
 * inventario para armar tobos surtidos.
 */
posRouter.get('/catalogo', async (_req, res) => {
  res.json(await armarCatalogo());
});

/** Lo usa el POS y también la carta del QR de mesa (que oculta el stock exacto) */
export async function armarCatalogo() {
  const tasa = await tasaVigente();
  const [categorias, productos, variantes, receta, adicionales, seleccionables] = await Promise.all([
    query(`SELECT id, nombre, icono, tipo, estacion, con_alcohol FROM categorias_menu WHERE activo ORDER BY orden`),
    // vendidos: unidades de los últimos 30 días, para la pestaña «Más pedidos» del POS
    query(`SELECT p.id, p.categoria_id, p.nombre, p.descripcion, p.moneda_base, p.disponible, p.destacado, p.imagen_url,
                  COALESCE((SELECT SUM(i.cantidad) FROM cuenta_items i
                             WHERE i.producto_id = p.id AND i.estado <> 'anulado' AND i.creado_en > now() - interval '30 days'), 0) AS vendidos
             FROM productos p WHERE p.visible_pos ORDER BY p.orden, p.nombre`),
    query(`SELECT * FROM precios_producto WHERE activo ORDER BY orden, precio`),
    query(`SELECT r.id, r.precio_producto_id, r.insumo_id, r.cantidad, r.removible, COALESCE(r.etiqueta, i.nombre) AS etiqueta, i.stock,
                  r.porciones, r.max_porciones, r.porcion_nombre
             FROM receta_items r JOIN insumos i ON i.id = r.insumo_id ORDER BY r.orden`),
    query(`SELECT a.*, COALESCE((SELECT array_agg(categoria_id) FROM adicional_categorias WHERE adicional_id = a.id), '{}') AS categorias
             FROM adicionales a WHERE a.activo ORDER BY a.orden, a.nombre`),
    query(`SELECT id, nombre, categoria_insumo_id, stock, recargo_seleccion FROM insumos WHERE activo ORDER BY nombre`),
  ]);

  const out = categorias.map((c) => ({
    ...c,
    adicionales: adicionales
      .filter((a) => a.categorias.includes(c.id))
      .map((a) => ({ id: a.id, nombre: a.nombre, precios: preciosEnTodas(a, tasa) })),
    productos: productos
      .filter((p) => p.categoria_id === c.id)
      .map((p) => ({
        id: p.id, nombre: p.nombre, descripcion: p.descripcion, disponible: p.disponible, destacado: p.destacado, vendidos: Number(p.vendidos), imagen_url: p.imagen_url,
        variantes: variantes
          .filter((v) => v.producto_id === p.id)
          .map((v) => {
            const rec = receta.filter((r) => r.precio_producto_id === v.id);
            // Cuántas unidades se pueden vender con el stock actual (limitado por el ingrediente fijo más escaso)
            const fijos = rec.filter((r) => !r.removible);
            const disponibles = fijos.length ? Math.floor(Math.min(...fijos.map((r) => r.stock / r.cantidad))) : null;
            return {
              id: v.id,
              presentacion: v.presentacion,
              precios: preciosEnTodas({ ...v, moneda_base: p.moneda_base }, tasa),
              disponibles,
              removibles: rec.filter((r) => r.removible).map((r) => ({ id: r.id, etiqueta: r.etiqueta })),
              // Ingredientes que se piden a gusto: «Tomate: 2 rodajas» (se puede pedir menos o más)
              ajustables: rec.filter((r) => r.porciones).map((r) => ({
                id: r.id, etiqueta: r.etiqueta, porciones: r.porciones, maximo: r.max_porciones ?? r.porciones * 2, nombre: r.porcion_nombre || 'porción', removible: r.removible,
              })),
              seleccion: v.seleccion_cantidad
                ? {
                    cantidad: v.seleccion_cantidad,
                    opciones: seleccionables
                      .filter((s) => s.categoria_insumo_id === v.seleccion_categoria_insumo_id)
                      .map((s) => ({
                        insumo_id: s.id, nombre: s.nombre, stock: Math.floor(s.stock),
                        recargo: Object.fromEntries(
                          MONEDAS.map((m) => [m, redondearMoneda(convertir(s.recargo_seleccion, p.moneda_base, m, tasa), m)]),
                        ),
                      })),
                  }
                : null,
            };
          }),
      }))
      .filter((p) => p.variantes.length),
  }));
  return { tasa, categorias: out.filter((c) => c.productos.length) };
}

// ====================================================================== Cuentas
export const cuentasRouter = Router();

const idNum = (v: string | string[]) => {
  const n = Number(v);
  if (!Number.isInteger(n)) throw new HttpError(400, 'Identificador inválido');
  return n;
};

export const abrirSchema = z.object({
  tipo: z.enum(['mesa', 'barra', 'llevar']),
  mesa_id: z.number().int().nullish(),
  asiento: z.number().int().min(1).max(60).nullish(),
  personas: z.number().int().min(1).max(60).default(1),
  nombre_cliente: z.string().trim().max(80).nullish(),
  cliente_id: z.number().int().nullish(),
  mesonero_id: z.number().int().nullish(),
  moneda: z.enum(MONEDAS).optional(),
  reserva_id: z.uuid().nullish(),
  notas: z.string().max(300).nullish(),
});

export async function abrirCuenta(datos: z.infer<typeof abrirSchema>, usuarioId: number) {
  return tx((db) => abrirCuentaEn(db, datos, usuarioId));
}

/** Igual que abrirCuenta, pero dentro de una transacción ya abierta (p. ej. al aceptar un pedido del QR) */
export async function abrirCuentaEn(db: Db, datos: z.infer<typeof abrirSchema>, usuarioId: number) {
  const ajustes = await leerAjustes(db);
  {
    let servicio = 0;
    if (datos.tipo === 'mesa') {
      if (!datos.mesa_id) throw new HttpError(400, 'Selecciona la mesa');
      servicio = ajustes.servicio_auto_mesas ? ajustes.servicio_pct : 0;
    }
    if (datos.mesa_id) {
      const [mesa] = await query(`SELECT id, capacidad FROM mesas WHERE id = $1 AND activo`, [datos.mesa_id], db);
      if (!mesa) throw notFound('Mesa');
    }
    const [c] = await query<{ id: number }>(
      `INSERT INTO cuentas (tipo, mesa_id, personas, nombre_cliente, cliente_id, mesonero_id, moneda, servicio_pct, reserva_id, notas, asiento, numero)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'') RETURNING id`,
      [datos.tipo, datos.mesa_id ?? null, datos.personas, datos.nombre_cliente || null, datos.cliente_id ?? null,
       datos.mesonero_id ?? usuarioId, datos.moneda ?? ajustes.moneda_principal, servicio, datos.reserva_id ?? null, datos.notas || null, datos.asiento ?? null],
      db,
    );
    if (datos.reserva_id)
      await query(`UPDATE reservas SET estado = 'asistio', mesa_id = COALESCE($2, mesa_id) WHERE id = $1`, [datos.reserva_id, datos.mesa_id ?? null], db);
    return c.id;
  }
}

cuentasRouter.post('/', permitir(...R.servicio), async (req, res) => {
  const id = await abrirCuenta(abrirSchema.parse(req.body), req.usuario.id);
  const cuenta = await detalleCuenta(id);
  emitir({ tipo: 'cuenta', accion: 'abierta', cuenta_id: id, mesonero_id: cuenta.mesonero_id });
  res.status(201).json(cuenta);
});

const listaSchema = z.object({
  estado: z.enum(['abierta', 'pagada', 'anulada', 'fiada']).optional(),
  tipo: z.enum(['mesa', 'barra', 'llevar']).optional(),
  desde: z.iso.date().optional(),
  hasta: z.iso.date().optional(),
  q: z.string().optional(),
});

cuentasRouter.get('/', permitir(...R.servicio), async (req, res) => {
  const f = listaSchema.parse(req.query);
  const fecha = jornada('COALESCE(c.cerrada_en, c.abierta_en)');
  res.json(
    await query(
      `SELECT c.id, c.numero, c.tipo, c.estado, c.moneda, c.personas, c.nombre_cliente, c.subtotal, c.servicio, c.descuento, c.total,
              c.pagado, c.total_usd, c.abierta_en, c.cerrada_en, c.fiado_monto, c.fiado_motivo, cl.nombre AS cliente, m.numero AS mesa_numero, m.nombre AS mesa_nombre, z.nombre AS zona,
              u.nombre AS mesonero,
              (SELECT count(*) FROM cuenta_items i WHERE i.cuenta_id = c.id AND i.estado <> 'anulado') AS items
         FROM cuentas c
         LEFT JOIN mesas m ON m.id = c.mesa_id
         LEFT JOIN zonas z ON z.id = m.zona_id
         LEFT JOIN usuarios u ON u.id = c.mesonero_id
         LEFT JOIN clientes cl ON cl.id = c.cliente_id
        WHERE ($1::text IS NULL OR c.estado = $1)
          AND ($2::text IS NULL OR c.tipo = $2)
          AND ($3::date IS NULL OR ${fecha} >= $3)
          AND ($4::date IS NULL OR ${fecha} <= $4)
          AND ($5::text IS NULL OR c.numero ILIKE '%'||$5||'%' OR c.nombre_cliente ILIKE '%'||$5||'%')
        ORDER BY c.abierta_en DESC LIMIT 500`,
      [f.estado ?? null, f.tipo ?? null, f.desde ?? null, f.hasta ?? null, f.q?.trim() || null],
    ),
  );
});

// ---------------------------------------------------------------------- Tablet del mesonero
const SELECT_ACTIVA = `
  SELECT c.id, c.numero, c.tipo, c.asiento, c.personas, c.nombre_cliente, c.moneda, c.total, c.pagado, c.abierta_en, c.mesonero_id,
         c.cobro_solicitado_en, c.cobro_nota, m.numero AS mesa_numero, m.nombre AS mesa_nombre, m.tipo AS mesa_tipo, z.nombre AS zona,
         u.nombre AS mesonero,
         (SELECT count(*) FROM cuenta_items i WHERE i.cuenta_id = c.id AND i.estado = 'pendiente') AS en_cola,
         (SELECT count(*) FROM cuenta_items i WHERE i.cuenta_id = c.id AND i.estado = 'preparando') AS preparando,
         (SELECT count(*) FROM cuenta_items i WHERE i.cuenta_id = c.id AND i.estado <> 'anulado') AS items,
         COALESCE((SELECT json_agg(json_build_object('id', i.id, 'nombre', i.nombre, 'presentacion', i.presentacion, 'cantidad', i.cantidad,
                                                     'estacion', i.estacion, 'asiento', i.asiento) ORDER BY i.listo_en)
                     FROM cuenta_items i WHERE i.cuenta_id = c.id AND i.estado = 'listo'), '[]'::json) AS listos
    FROM cuentas c
    LEFT JOIN mesas m ON m.id = c.mesa_id
    LEFT JOIN zonas z ON z.id = m.zona_id
    LEFT JOIN usuarios u ON u.id = c.mesonero_id
   WHERE c.estado = 'abierta'`;

/** Cuentas abiertas del mesonero que consulta (o de todo el salón con ?todas=1) */
cuentasRouter.get('/activas', permitir(...R.servicio), async (req, res) => {
  const todas = req.query.todas === '1';
  res.json(await query(`${SELECT_ACTIVA} AND ($1::int IS NULL OR c.mesonero_id = $1) ORDER BY c.abierta_en`, [todas ? null : req.usuario.id]));
});

/** Cola de cobro del cajero: las cuentas que los mesoneros han pasado a caja, en orden de llegada */
cuentasRouter.get('/cola-cobro', permitir(...R.cobro), async (_req, res) => {
  res.json(await query(`${SELECT_ACTIVA} AND c.cobro_solicitado_en IS NOT NULL ORDER BY c.cobro_solicitado_en`));
});

cuentasRouter.get('/:id', permitir(...R.servicio), async (req, res) => {
  res.json(await detalleCuenta(idNum(req.params.id)));
});

const editarSchema = z
  .object({
    mesa_id: z.number().int().nullable(),
    asiento: z.number().int().min(1).max(60).nullable(),
    personas: z.number().int().min(1).max(60),
    nombre_cliente: z.string().trim().max(80).nullable(),
    cliente_id: z.number().int().nullable(),
    mesonero_id: z.number().int().nullable(),
    servicio_pct: z.number().min(0).max(100),
    descuento: z.number().min(0),
    descuento_motivo: z.string().max(200).nullable(),
    notas: z.string().max(300).nullable(),
  })
  .partial();

cuentasRouter.patch('/:id', permitir(...R.servicio), async (req, res) => {
  const id = idNum(req.params.id);
  const b = editarSchema.parse(req.body);
  if ((b.descuento !== undefined || b.servicio_pct !== undefined) && !['admin', 'gerente', 'cajero'].includes(req.usuario.rol))
    throw new HttpError(403, 'Solo caja o gerencia pueden cambiar descuentos y servicio');
  await tx(async (db) => {
    const [c] = await query(`SELECT estado, subtotal, tipo FROM cuentas WHERE id = $1 FOR UPDATE`, [id], db);
    if (!c) throw notFound('Cuenta');
    if (c.estado !== 'abierta') throw new HttpError(409, 'La cuenta ya está cerrada');
    if (b.descuento != null && b.descuento > c.subtotal) throw new HttpError(400, 'El descuento no puede superar el subtotal');
    const sets: string[] = [];
    const vals: unknown[] = [id];
    for (const [k, v] of Object.entries(b)) {
      vals.push(v);
      sets.push(`${k} = $${vals.length}`);
    }
    if (b.mesa_id !== undefined) sets.push(`tipo = CASE WHEN $${Object.keys(b).indexOf('mesa_id') + 2}::int IS NULL THEN tipo ELSE 'mesa' END`);
    if (sets.length) await query(`UPDATE cuentas SET ${sets.join(', ')} WHERE id = $1`, vals, db);
    await recalcular(db, id);
  });
  const cuenta = await detalleCuenta(id);
  // Si cambió el mesonero, al nuevo le llega «te asignaron esta mesa»
  emitir({ tipo: 'cuenta', accion: b.mesonero_id !== undefined ? 'asignada' : 'editada', cuenta_id: id, mesonero_id: cuenta.mesonero_id,
    ...(b.mesonero_id !== undefined && { lugar: lugarDe(cuenta), cliente: cuenta.nombre_cliente }) });
  res.json(cuenta);
});

cuentasRouter.post('/:id/items', permitir(...R.servicio), async (req, res) => {
  const id = idNum(req.params.id);
  const { items, directo } = z
    .object({ items: z.array(itemSchema).min(1, 'Agrega al menos un producto'), directo: z.boolean().default(false) })
    .parse(req.body);
  await tx((db) => agregarItems(db, id, items, req.usuario, directo));
  const cuenta = await detalleCuenta(id);

  // Aviso inmediato a barra y cocina: llega con la mesa, el cliente y quién lo tomó
  const ronda = Math.max(...cuenta.items.map((i: { ronda: number }) => i.ronda));
  const nuevos = cuenta.items.filter((i: { ronda: number }) => i.ronda === ronda);
  // Lo que quedó esperando en la barra no avisa a cocina todavía
  const [{ n: porEnviar }] = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM cuenta_items WHERE cuenta_id = $1 AND ronda = $2 AND en_barra_desde IS NOT NULL`, [id, ronda]);
  const yaSalen = nuevos.filter((i: { estacion: string }) => !(porEnviar && i.estacion === 'cocina'));
  emitir({
    tipo: 'pedido', cuenta_id: id, numero: cuenta.numero, lugar: lugarDe(cuenta), cliente: cuenta.nombre_cliente, mesonero: req.usuario.nombre,
    estaciones: [...new Set(yaSalen.map((i: { estacion: string }) => i.estacion))] as string[], items: nuevos.length, directo, por_enviar: porEnviar,
  });
  res.status(201).json(cuenta);
});

cuentasRouter.delete('/:id/items/:itemId', permitir(...R.servicio), async (req, res) => {
  const id = idNum(req.params.id);
  const { motivo } = z.object({ motivo: z.string().trim().min(3, 'Indica el motivo de la anulación') }).parse(req.body ?? {});
  await tx((db) => anularItem(db, id, idNum(req.params.itemId), motivo, req.usuario));
  const cuenta = await detalleCuenta(id);
  emitir({ tipo: 'cuenta', accion: 'item_anulado', cuenta_id: id, mesonero_id: cuenta.mesonero_id });
  res.json(cuenta);
});

/** Reasignar un ítem a otro asiento (para dividir la cuenta por puesto) */
cuentasRouter.patch('/:id/items/:itemId', permitir(...R.servicio), async (req, res) => {
  const id = idNum(req.params.id);
  const { asiento } = z.object({ asiento: z.number().int().min(1).max(60).nullable() }).parse(req.body);
  const r = await query(`UPDATE cuenta_items SET asiento = $3 WHERE id = $2 AND cuenta_id = $1 RETURNING id`, [id, idNum(req.params.itemId), asiento]);
  if (!r[0]) throw notFound('Ítem');
  res.json(await detalleCuenta(id));
});

// ---------------------------------------------------------------------- Mesonero → caja
/** El mesonero pasa la cuenta a caja: aparece al instante en la cola del cajero */
cuentasRouter.post('/:id/solicitar-cobro', permitir(...R.servicio), async (req, res) => {
  const id = idNum(req.params.id);
  const { nota } = z.object({ nota: z.string().trim().max(200).nullish() }).parse(req.body ?? {});
  const [c] = await query(`SELECT estado, total FROM cuentas WHERE id = $1`, [id]);
  if (!c) throw notFound('Cuenta');
  if (c.estado !== 'abierta') throw new HttpError(409, 'La cuenta ya está cerrada');
  if (Number(c.total) <= 0) throw new HttpError(400, 'La cuenta está vacía: no hay nada que cobrar');
  await query(`UPDATE cuentas SET cobro_solicitado_en = now(), cobro_solicitado_por = $2, cobro_nota = $3 WHERE id = $1`, [id, req.usuario.id, nota || null]);
  const cuenta = await detalleCuenta(id);
  emitir({ tipo: 'cobro', accion: 'solicitado', cuenta_id: id, numero: cuenta.numero, lugar: lugarDe(cuenta), cliente: cuenta.nombre_cliente,
    mesonero: req.usuario.nombre, mesonero_id: cuenta.mesonero_id });
  res.json(cuenta);
});

cuentasRouter.delete('/:id/solicitar-cobro', permitir(...R.servicio), async (req, res) => {
  const id = idNum(req.params.id);
  await query(`UPDATE cuentas SET cobro_solicitado_en = NULL, cobro_solicitado_por = NULL, cobro_nota = NULL WHERE id = $1 AND estado = 'abierta'`, [id]);
  const cuenta = await detalleCuenta(id);
  emitir({ tipo: 'cobro', accion: 'cancelado', cuenta_id: id, numero: cuenta.numero, lugar: lugarDe(cuenta), cliente: cuenta.nombre_cliente,
    mesonero: cuenta.mesonero, mesonero_id: cuenta.mesonero_id });
  res.json(cuenta);
});

// El mesonero también cobra en la mesa: el dinero entra a la caja abierta que elija
cuentasRouter.post('/:id/pagos', permitir(...R.cobro, 'mesonero'), async (req, res) => {
  const id = idNum(req.params.id);
  const datos = z
    .object({
      pagos: z.array(pagoSchema).min(1, 'Agrega al menos un pago'),
      sesion_caja_id: z.number().int(),
      asiento: z.number().int().nullish(),
      vuelto_moneda: z.enum(MONEDAS).nullish(),
      cerrar: z.boolean().default(false),
      // Cobro por producto: qué unidades de qué productos paga esta persona
      items: z.array(z.object({ id: z.number().int(), cantidad: z.number().positive() })).max(200).default([]),
    })
    .parse(req.body);
  const resultado = await tx(async (db) => {
    for (const it of datos.items) {
      const marcado = await query(
        `UPDATE cuenta_items SET pagado_cantidad = pagado_cantidad + $3
          WHERE id = $1 AND cuenta_id = $2 AND estado <> 'anulado' AND pagado_cantidad + $3 <= cantidad RETURNING id`,
        [it.id, id, it.cantidad], db);
      if (!marcado.length) throw new HttpError(409, 'Alguno de esos productos ya estaba pagado: actualiza y vuelve a elegir');
    }
    const r = await pagar(db, id, datos, req.usuario);
    // Atendida: sale de la cola de cobro
    await query(`UPDATE cuentas SET cobro_solicitado_en = NULL, cobro_solicitado_por = NULL, cobro_nota = NULL WHERE id = $1`, [id], db);
    return r;
  });
  const cuenta = await detalleCuenta(id);
  emitir({ tipo: 'cobro', accion: 'cobrado', cuenta_id: id, numero: cuenta.numero, lugar: lugarDe(cuenta), cliente: cuenta.nombre_cliente,
    mesonero: cuenta.mesonero, mesonero_id: cuenta.mesonero_id });
  res.status(201).json({ ...resultado, cuenta });
});

cuentasRouter.post('/:id/cerrar', permitir(...R.cobro, 'mesonero'), async (req, res) => {
  const id = idNum(req.params.id);
  await tx((db) => cerrar(db, id, req.usuario));
  const cuenta = await detalleCuenta(id);
  emitir({ tipo: 'cuenta', accion: 'cerrada', cuenta_id: id, mesonero_id: cuenta.mesonero_id });
  res.json(cuenta);
});

cuentasRouter.post('/:id/anular', permitir('gerente', 'cajero'), async (req, res) => {
  const id = idNum(req.params.id);
  const { motivo } = z.object({ motivo: z.string().trim().min(3, 'Indica el motivo') }).parse(req.body);
  await tx((db) => anularCuenta(db, id, motivo, req.usuario));
  const cuenta = await detalleCuenta(id);
  emitir({ tipo: 'cuenta', accion: 'anulada', cuenta_id: id, mesonero_id: cuenta.mesonero_id });
  res.json(cuenta);
});

// ====================================================================== Comandas (pantalla de cocina / barra)
export const comandasRouter = Router();

comandasRouter.get('/', permitir(...R.comandas), async (req, res) => {
  const { estacion } = z.object({ estacion: z.enum(['barra', 'cocina']).optional() }).parse(req.query);
  res.json(
    await query(
      `${SELECT_COMANDA}
        WHERE i.estado IN ('pendiente','preparando','listo') AND c.estado = 'abierta'
          AND i.en_barra_desde IS NULL
          AND ($1::text IS NULL OR i.estacion = $1)
        ORDER BY i.creado_en, i.id`,
      [estacion ?? null],
    ),
  );
});

/** Cambia el estado y avisa en vivo (al mesonero le llega "listo para llevar a la mesa") */
async function cambiarEstado(ids: number[], estado: 'pendiente' | 'preparando' | 'listo' | 'entregado') {
  const items = await query(
    `WITH act AS (
       UPDATE cuenta_items SET estado = $2, listo_en = CASE WHEN $2 = 'listo' THEN now() ELSE listo_en END
        WHERE id = ANY($1::bigint[]) AND estado <> 'anulado' RETURNING id, cuenta_id, nombre, cantidad, estacion)
     SELECT a.id, a.nombre, a.cantidad, a.cuenta_id, a.estacion, c.tipo, c.asiento, c.nombre_cliente AS cliente, c.mesonero_id,
            m.numero AS mesa_numero, m.tipo AS mesa_tipo
       FROM act a JOIN cuentas c ON c.id = a.cuenta_id LEFT JOIN mesas m ON m.id = c.mesa_id`,
    [ids, estado],
  );
  if (items.length)
    emitir({
      tipo: 'comanda', estado,
      items: items.map((i) => ({ id: i.id, nombre: i.nombre, cantidad: i.cantidad, cuenta_id: i.cuenta_id, lugar: lugarDe(i), cliente: i.cliente,
        mesonero_id: i.mesonero_id, estacion: i.estacion })),
    });
  // Al cliente del QR que dejó su WhatsApp: «preparando» y «¡listo!»
  if (items.length) void avisarCambiosQr([...new Set(items.map((i) => Number(i.cuenta_id)))]);
  return items.length;
}

/** Lo de cocina que mandaron los mesoneros y espera que la barra lo envíe */
comandasRouter.get('/por-enviar', permitir(...R.cobro), async (_req, res) => {
  res.json(await query(
    `${SELECT_COMANDA}
      WHERE i.en_barra_desde IS NOT NULL AND i.estado = 'pendiente' AND c.estado = 'abierta'
      ORDER BY i.en_barra_desde, i.id`,
  ));
});

/** La barra envía a cocina: aparece en la pantalla de cocina y la impresora saca la comanda */
comandasRouter.post('/enviar-cocina', permitir(...R.cobro), async (req, res) => {
  const { ids } = z.object({ ids: z.array(z.number().int()).min(1) }).parse(req.body);
  const enviados = await query<{ cuenta_id: number; n: number }>(
    `WITH act AS (
       UPDATE cuenta_items SET en_barra_desde = NULL, creado_en = now()
        WHERE id = ANY($1::bigint[]) AND en_barra_desde IS NOT NULL AND estado = 'pendiente' RETURNING cuenta_id)
     SELECT cuenta_id, count(*)::int AS n FROM act GROUP BY cuenta_id`,
    [ids],
  );
  for (const e of enviados) {
    const cuenta = await detalleCuenta(e.cuenta_id);
    // Igual que un pedido nuevo: cocina suena y la pantalla con impresora lo imprime
    emitir({ tipo: 'pedido', cuenta_id: e.cuenta_id, numero: cuenta.numero, lugar: lugarDe(cuenta), cliente: cuenta.nombre_cliente,
      mesonero: cuenta.mesonero ?? req.usuario.nombre, estaciones: ['cocina'], items: e.n, directo: false, por_enviar: 0 });
  }
  res.json({ ok: true, enviados: enviados.reduce((s, e) => s + e.n, 0) });
});

/** La pantalla que tiene la impresora pide lo nuevo por imprimir; queda marcado para que no salga dos veces */
comandasRouter.post('/imprimir', permitir(...R.comandas), async (req, res) => {
  const { estaciones } = z.object({ estaciones: z.array(z.enum(['barra', 'cocina'])).min(1).default(['cocina']) }).parse(req.body ?? {});
  res.json(await reclamarParaImprimir(estaciones));
});

/** La impresora falló: esos ítems vuelven a la cola */
comandasRouter.post('/imprimir/liberar', permitir(...R.comandas), async (req, res) => {
  const { ids } = z.object({ ids: z.array(z.number().int()).min(1) }).parse(req.body);
  await liberarImpresion(ids);
  res.json({ ok: true });
});

comandasRouter.patch('/:itemId', permitir(...R.comandas), async (req, res) => {
  const { estado } = z.object({ estado: z.enum(['pendiente', 'preparando', 'listo', 'entregado']) }).parse(req.body);
  const n = await cambiarEstado([idNum(req.params.itemId)], estado);
  if (!n) throw notFound('Ítem');
  res.json({ ok: true, estado });
});

/** Marca de una vez todos los ítems de una ronda/cuenta en una estación */
comandasRouter.post('/lote', permitir(...R.comandas), async (req, res) => {
  const { ids, estado } = z
    .object({ ids: z.array(z.number().int()).min(1), estado: z.enum(['preparando', 'listo', 'entregado']) })
    .parse(req.body);
  res.json({ ok: true, actualizados: await cambiarEstado(ids, estado) });
});

export type { Moneda };
