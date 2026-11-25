import { Router } from 'express';
import { z } from 'zod';
import { type Db, query, tx } from '../../db/pool.js';
import { R, permitir } from '../../middlewares/auth.js';
import { HttpError, notFound } from '../../utils/http.js';
import { MONEDAS } from '../../utils/moneda.js';
import { JORNADA_HOY, jornada } from '../../services/sistema.js';

export const inventarioRouter = Router();

/** Las tres bolsas en las que el dueño invierte y controla el inventario */
export const AREAS = ['cocina', 'barra', 'general'] as const;

inventarioRouter.get('/categorias', async (_req, res) => {
  res.json(await query(`SELECT * FROM categorias_insumo ORDER BY area, nombre`));
});

inventarioRouter.post('/categorias', permitir(...R.gestion), async (req, res) => {
  const c = z.object({ nombre: z.string().trim().min(2), icono: z.string().nullish(), area: z.enum(AREAS).default('general') }).parse(req.body);
  const [n] = await query(
    `INSERT INTO categorias_insumo (nombre, icono, area) VALUES ($1,$2,$3)
     ON CONFLICT (nombre) DO UPDATE SET icono = EXCLUDED.icono, area = EXCLUDED.area RETURNING *`,
    [c.nombre, c.icono ?? null, c.area],
  );
  res.status(201).json(n);
});

// ====================================================================== Insumos
inventarioRouter.get('/insumos', async (req, res) => {
  const { area } = z.object({ area: z.enum(AREAS).optional() }).parse(req.query);
  res.json(
    await query(
      `SELECT i.*, c.nombre AS categoria, c.icono,
              (i.stock <= i.stock_minimo) AS bajo,
              round(i.stock * i.costo_unitario, 2) AS valor
         FROM insumos i LEFT JOIN categorias_insumo c ON c.id = i.categoria_insumo_id
        WHERE ($1::text IS NULL OR i.area = $1)
        ORDER BY i.activo DESC, c.nombre, i.nombre`,
      [area ?? null],
    ),
  );
});

/**
 * Lo que hay invertido en cada área, a costo. Es la foto que el dueño compara
 * antes y después del fin de semana para saber cuánto se consumió y cuánto reponer.
 */
inventarioRouter.get('/resumen', async (_req, res) => {
  const filas = await query(
    `SELECT i.area, i.moneda_costo,
            count(*)::int                                  AS insumos,
            count(*) FILTER (WHERE i.stock <= i.stock_minimo)::int AS bajos,
            count(*) FILTER (WHERE i.stock <= 0)::int       AS agotados,
            round(SUM(i.stock * i.costo_unitario), 2)       AS valor
       FROM insumos i
      WHERE i.activo
      GROUP BY i.area, i.moneda_costo
      ORDER BY i.area`,
  );
  res.json(
    AREAS.map((area) => {
      const propias = filas.filter((f) => f.area === area);
      return {
        area,
        insumos: propias.reduce((s, f) => s + f.insumos, 0),
        bajos: propias.reduce((s, f) => s + f.bajos, 0),
        agotados: propias.reduce((s, f) => s + f.agotados, 0),
        /** Valor a costo por moneda: { COP: 16822322, USD: 0, VES: 0 } */
        valor: Object.fromEntries(MONEDAS.map((m) => [m, Number(propias.find((f) => f.moneda_costo === m)?.valor ?? 0)])),
      };
    }),
  );
});

const insumoSchema = z.object({
  codigo: z.string().trim().nullish(),
  nombre: z.string().trim().min(2),
  categoria_insumo_id: z.number().int().nullish(),
  /** Si no viene, se hereda del área de la categoría */
  area: z.enum(AREAS).optional(),
  unidad: z.enum(['und', 'ml', 'g']),
  presentacion_compra: z.string().nullish(),
  factor_compra: z.number().positive().default(1),
  stock_minimo: z.number().min(0).default(0),
  costo_unitario: z.number().min(0).default(0),
  moneda_costo: z.enum(MONEDAS),
  recargo_seleccion: z.number().min(0).default(0),
  activo: z.boolean().default(true),
  stock_inicial: z.number().min(0).optional(), // solo al crear
});

/** El área que se pidió, o la de su categoría, o 'general' */
async function areaDe(i: z.infer<typeof insumoSchema>, db?: Db) {
  if (i.area) return i.area;
  if (!i.categoria_insumo_id) return 'general';
  const [c] = await query<{ area: string }>(`SELECT area FROM categorias_insumo WHERE id = $1`, [i.categoria_insumo_id], db);
  return c?.area ?? 'general';
}

inventarioRouter.post('/insumos', permitir(...R.gestion), async (req, res) => {
  const i = insumoSchema.parse(req.body);
  const id = await tx(async (db) => {
    const codigo = i.codigo || `INS-${Date.now().toString(36).toUpperCase()}`;
    const [dup] = await query(`SELECT 1 FROM insumos WHERE codigo = $1`, [codigo], db);
    if (dup) throw new HttpError(409, 'Ya existe un insumo con ese código');
    const stock = i.stock_inicial ?? 0;
    const [n] = await query<{ id: number }>(
      `INSERT INTO insumos (codigo, nombre, categoria_insumo_id, area, unidad, presentacion_compra, factor_compra, stock, stock_minimo,
                            costo_unitario, moneda_costo, recargo_seleccion, activo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [codigo, i.nombre, i.categoria_insumo_id ?? null, await areaDe(i, db), i.unidad, i.presentacion_compra ?? null, i.factor_compra, stock, i.stock_minimo,
       i.costo_unitario, i.moneda_costo, i.recargo_seleccion, i.activo], db,
    );
    if (stock > 0)
      await query(
        `INSERT INTO movimientos_inventario (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, moneda_costo, nota, usuario_id)
         VALUES ($1,'entrada',$2,$2,$3,$4,'Inventario inicial',$5)`,
        [n.id, stock, i.costo_unitario, i.moneda_costo, req.usuario.id], db,
      );
    return n.id;
  });
  res.status(201).json({ id });
});

inventarioRouter.put('/insumos/:id', permitir(...R.gestion), async (req, res) => {
  const i = insumoSchema.parse(req.body);
  const [n] = await query(
    `UPDATE insumos SET nombre=$2, categoria_insumo_id=$3, area=$4, unidad=$5, presentacion_compra=$6, factor_compra=$7, stock_minimo=$8,
            costo_unitario=$9, moneda_costo=$10, recargo_seleccion=$11, activo=$12, codigo = COALESCE(NULLIF($13,''), codigo)
      WHERE id=$1 RETURNING id`,
    [req.params.id, i.nombre, i.categoria_insumo_id ?? null, await areaDe(i), i.unidad, i.presentacion_compra ?? null, i.factor_compra, i.stock_minimo,
     i.costo_unitario, i.moneda_costo, i.recargo_seleccion, i.activo, i.codigo ?? ''],
  );
  if (!n) throw notFound('Insumo');
  res.json(n);
});

// ====================================================================== Movimientos (kardex)
const movimientoSchema = z.object({
  insumo_id: z.number().int(),
  tipo: z.enum(['entrada', 'ajuste', 'merma', 'consumo_interno']),
  /**
   * entrada / merma / consumo_interno: cantidad que entra o sale (siempre positiva).
   * ajuste: el stock REAL contado físicamente (el sistema calcula la diferencia).
   */
  cantidad: z.number().min(0),
  /** true = la cantidad viene en la presentación de compra (cajas, botellas) y se multiplica por el factor */
  en_presentacion: z.boolean().default(false),
  /** Costo de la unidad de compra o base, según `en_presentacion` (solo entradas) */
  costo: z.number().min(0).nullish(),
  proveedor: z.string().nullish(),
  nota: z.string().nullish(),
});

inventarioRouter.post('/movimientos', permitir(...R.gestion, 'barra', 'cocina'), async (req, res) => {
  const m = movimientoSchema.parse(req.body);
  if (['ajuste', 'entrada'].includes(m.tipo) && !['admin', 'gerente'].includes(req.usuario.rol))
    throw new HttpError(403, 'Solo gerencia puede registrar entradas o ajustes');

  const resultado = await tx(async (db) => {
    const [ins] = await query(`SELECT * FROM insumos WHERE id = $1 FOR UPDATE`, [m.insumo_id], db);
    if (!ins) throw notFound('Insumo');
    const factor = m.en_presentacion ? Number(ins.factor_compra) : 1;
    const base = m.cantidad * factor;

    let delta: number;
    if (m.tipo === 'entrada') delta = base;
    else if (m.tipo === 'ajuste') delta = base - Number(ins.stock);
    else delta = -base;
    if (m.tipo !== 'ajuste' && base <= 0) throw new HttpError(400, 'La cantidad debe ser mayor a cero');
    if (delta === 0) throw new HttpError(400, 'El stock contado es igual al del sistema: no hay nada que ajustar');

    // Entradas: costo promedio ponderado
    let costo = Number(ins.costo_unitario);
    if (m.tipo === 'entrada' && m.costo != null) {
      const costoBase = m.costo / factor;
      const stockPrevio = Math.max(0, Number(ins.stock));
      costo = stockPrevio + base > 0 ? (stockPrevio * costo + base * costoBase) / (stockPrevio + base) : costoBase;
    }

    const [act] = await query<{ stock: number }>(
      `UPDATE insumos SET stock = stock + $2, costo_unitario = $3 WHERE id = $1 RETURNING stock`,
      [ins.id, delta, costo], db,
    );
    await query(
      `INSERT INTO movimientos_inventario (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, moneda_costo, proveedor, nota, usuario_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [ins.id, m.tipo, delta, act.stock, costo, ins.moneda_costo, m.proveedor || null, m.nota || null, req.usuario.id], db,
    );
    return { id: ins.id, stock: act.stock, delta };
  });
  res.status(201).json(resultado);
});

inventarioRouter.get('/movimientos', async (req, res) => {
  const f = z
    .object({ insumo_id: z.coerce.number().int().optional(), tipo: z.string().optional(), limite: z.coerce.number().int().max(500).default(200) })
    .parse(req.query);
  res.json(
    await query(
      `SELECT m.*, i.nombre AS insumo, i.unidad, u.nombre AS usuario
         FROM movimientos_inventario m
         JOIN insumos i ON i.id = m.insumo_id
         LEFT JOIN usuarios u ON u.id = m.usuario_id
        WHERE ($1::int IS NULL OR m.insumo_id = $1) AND ($2::text IS NULL OR m.tipo = $2)
        ORDER BY m.fecha DESC, m.id DESC LIMIT $3`,
      [f.insumo_id ?? null, f.tipo || null, f.limite],
    ),
  );
});

// ====================================================================== Conteo físico por área (cierre de cocina / barra)
/**
 * Lo que salió de cada insumo en la jornada: lo vendido según receta (con porciones exactas),
 * mermas, consumo interno y entradas. Es el «teórico» contra el que se compara el conteo físico.
 */
inventarioRouter.get('/consumo', async (req, res) => {
  const f = z.object({ area: z.enum(AREAS).optional(), desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query);
  res.json(
    await query(
      `SELECT i.id, i.nombre, i.unidad, i.area, i.stock, i.costo_unitario, i.moneda_costo, c.nombre AS categoria,
              COALESCE(-SUM(m.cantidad) FILTER (WHERE m.tipo IN ('venta','anulacion')), 0) AS vendido,
              COALESCE(-SUM(m.cantidad) FILTER (WHERE m.tipo = 'merma'), 0)               AS merma,
              COALESCE(-SUM(m.cantidad) FILTER (WHERE m.tipo = 'consumo_interno'), 0)     AS interno,
              COALESCE(SUM(m.cantidad) FILTER (WHERE m.tipo = 'entrada'), 0)             AS entradas,
              COALESCE(SUM(m.cantidad) FILTER (WHERE m.tipo = 'ajuste'), 0)              AS ajustes,
              (SELECT max(fecha) FROM movimientos_inventario a WHERE a.insumo_id = i.id AND a.tipo = 'ajuste') AS ultimo_conteo
         FROM insumos i
         LEFT JOIN categorias_insumo c ON c.id = i.categoria_insumo_id
         LEFT JOIN movimientos_inventario m ON m.insumo_id = i.id
              AND ${jornada('m.fecha')} >= COALESCE($2::date, ${JORNADA_HOY})
        WHERE i.activo AND ($1::text IS NULL OR i.area = $1)
        GROUP BY i.id, c.nombre
        ORDER BY c.nombre NULLS LAST, i.nombre`,
      [f.area ?? null, f.desde ?? null],
    ),
  );
});

/**
 * Guarda el conteo físico de varios insumos de una vez (fin del turno de cocina o barra).
 * Cada diferencia queda como «ajuste» en el kardex, con su valor a costo, y se devuelve el resumen.
 */
inventarioRouter.post('/conteo', permitir(...R.gestion, 'cocina', 'barra'), async (req, res) => {
  const c = z
    .object({
      area: z.enum(AREAS).optional(),
      nota: z.string().trim().max(200).nullish(),
      conteos: z.array(z.object({ insumo_id: z.number().int(), contado: z.number().min(0) })).min(1).max(500),
    })
    .parse(req.body);
  const resultado = await tx(async (db) => {
    const filas = [];
    for (const x of c.conteos) {
      const [ins] = await query(`SELECT * FROM insumos WHERE id = $1 FOR UPDATE`, [x.insumo_id], db);
      if (!ins) throw notFound('Insumo');
      const delta = Math.round((x.contado - Number(ins.stock)) * 1000) / 1000;
      filas.push({ insumo_id: ins.id, nombre: ins.nombre, unidad: ins.unidad, sistema: Number(ins.stock), contado: x.contado, diferencia: delta,
        valor: Math.round(delta * Number(ins.costo_unitario) * 100) / 100, moneda: ins.moneda_costo });
      if (delta === 0) continue;
      await query(`UPDATE insumos SET stock = $2 WHERE id = $1`, [ins.id, x.contado], db);
      await query(
        `INSERT INTO movimientos_inventario (insumo_id, tipo, cantidad, stock_resultante, costo_unitario, moneda_costo, nota, usuario_id)
         VALUES ($1,'ajuste',$2,$3,$4,$5,$6,$7)`,
        [ins.id, delta, x.contado, ins.costo_unitario, ins.moneda_costo,
         `Conteo físico${c.area ? ` de ${c.area}` : ''} · ${req.usuario.nombre}${c.nota ? ` · ${c.nota}` : ''}`, req.usuario.id], db,
      );
    }
    return filas;
  });
  res.status(201).json({
    contados: resultado.length,
    con_diferencia: resultado.filter((r) => r.diferencia !== 0).length,
    filas: resultado,
  });
});
