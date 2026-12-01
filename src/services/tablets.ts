import { randomBytes } from 'node:crypto';
import { pool, query } from '../db/pool.js';
import type { UsuarioToken } from '../middlewares/auth.js';
import { HttpError, notFound } from '../utils/http.js';
import { mesoneroDeMesa, tomarMesa } from './pedidosQr.js';
import { leerAjustes } from './sistema.js';
import { emitir, lugarDe } from './vivo.js';

/**
 * Tablets de mesa (app «Mamba Mesa»): el cliente ve la carta, pide, llama al mesonero, ve sus pedidos y pone videos
 * para los niños. Cada tablet queda vinculada a una mesa con una clave secreta que crea la gerencia al configurarla;
 * con ella usa el mismo camino de pedidos del QR (aprobación, cocina/barra, avisos).
 */

export type TabletMesa = { id: number; nombre: string | null; mesa_id: number; numero: number; tipo: string; qr_token: string };

const lugarMesa = (m: { numero: number; tipo: string }) => lugarDe({ tipo: m.tipo === 'barra' ? 'barra' : 'mesa', mesa_numero: m.numero, mesa_tipo: m.tipo });

const vistas = new Map<number, number>();

/** La tablet por su clave (y anota que está conectada) */
export async function tabletPorClave(clave: string): Promise<TabletMesa> {
  if (!/^[a-f0-9]{32,64}$/i.test(clave)) throw new HttpError(410, 'Esta tablet no está vinculada a ninguna mesa.');
  const [t] = await query<TabletMesa>(
    `SELECT t.id, t.nombre, t.mesa_id, m.numero, m.tipo, m.qr_token
       FROM tablets t JOIN mesas m ON m.id = t.mesa_id WHERE t.clave = $1 AND t.activa AND m.activo`, [clave]);
  if (!t) throw new HttpError(410, 'Esta tablet ya no está vinculada a ninguna mesa. Pide al personal que la configure.');
  if (Date.now() - (vistas.get(t.id) ?? 0) > 30_000) {
    vistas.set(t.id, Date.now());
    await query(`UPDATE tablets SET ultima_conexion = now() WHERE id = $1`, [t.id]);
  }
  return t;
}

/** La gerencia vincula una tablet a una mesa (desde la propia tablet, con su usuario) */
export async function vincularTablet(mesaId: number, nombre: string | null, usuario: UsuarioToken, anterior?: string | null) {
  const [mesa] = await query<{ id: number; numero: number; tipo: string }>(`SELECT id, numero, tipo FROM mesas WHERE id = $1 AND activo`, [mesaId]);
  if (!mesa) throw notFound('Mesa');
  // Si esta tablet ya estaba vinculada (cambio de mesa), la clave vieja deja de servir
  if (anterior) await query(`UPDATE tablets SET activa = false WHERE clave = $1`, [anterior]);
  const clave = randomBytes(24).toString('hex');
  const [t] = await query<{ id: number }>(
    `INSERT INTO tablets (mesa_id, nombre, clave, creada_por, ultima_conexion) VALUES ($1,$2,$3,$4, now()) RETURNING id`,
    [mesa.id, nombre || null, clave, usuario.id]);
  return { id: t.id, clave, mesa: { id: mesa.id, numero: mesa.numero, lugar: lugarMesa(mesa) } };
}

export async function listarTablets() {
  return query(
    `SELECT t.id, t.nombre, t.mesa_id, m.numero AS mesa_numero, m.tipo AS mesa_tipo, z.nombre AS zona, t.creada_en, t.ultima_conexion,
            t.bateria, t.cargando, t.version, (t.ultima_conexion > now() - interval '3 minutes') AS en_linea, u.nombre AS creada_por
       FROM tablets t JOIN mesas m ON m.id = t.mesa_id LEFT JOIN zonas z ON z.id = m.zona_id LEFT JOIN usuarios u ON u.id = t.creada_por
      WHERE t.activa ORDER BY m.numero, t.id`);
}

// ---------------------------------------------------------------------- Llamar al mesonero
/** Tras este tiempo sin que nadie diga «Voy», le suena a todos */
const ESCALAR_SEG = 120;

export async function llamarMesonero(mesa: { id: number; numero: number; tipo: string }, motivo: string, tabletId: number | null) {
  const [activa] = await query(
    `SELECT id, estado, mesonero_id, escalada, extract(epoch FROM now() - repetida_en)::int AS seg
       FROM llamadas_mesa WHERE mesa_id = $1 AND estado IN ('pendiente','en_camino') ORDER BY id DESC LIMIT 1`, [mesa.id]);
  const lugar = lugarMesa(mesa);
  if (activa) {
    if (activa.estado === 'en_camino') return estadoLlamada(activa.id);
    if (activa.seg < 45) throw new HttpError(429, 'Ya le avisamos a tu mesonero. En un momento viene.');
    await query(`UPDATE llamadas_mesa SET veces = veces + 1, repetida_en = now(), motivo = $2 WHERE id = $1`, [activa.id, motivo]);
    emitir({ tipo: 'llamada', accion: 'repetida', id: Number(activa.id), mesa_id: mesa.id, lugar, motivo, mesonero_id: activa.mesonero_id, para_todos: activa.escalada || !activa.mesonero_id });
    return estadoLlamada(activa.id);
  }
  const { cuenta_id, mesonero_id } = await mesoneroDeMesa(mesa.id);
  const [l] = await query<{ id: number }>(
    `INSERT INTO llamadas_mesa (mesa_id, tablet_id, cuenta_id, mesonero_id, motivo, escalada) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [mesa.id, tabletId, cuenta_id, mesonero_id, motivo, !mesonero_id]);
  emitir({ tipo: 'llamada', accion: 'nueva', id: l.id, mesa_id: mesa.id, lugar, motivo, mesonero_id, para_todos: !mesonero_id });
  return estadoLlamada(l.id);
}

/** Lo que ve la mesa de su llamada: esperando / «Carlos va en camino» */
async function estadoLlamada(id: number) {
  const [l] = await query(
    `SELECT l.id, l.estado, l.motivo, l.creada_en, split_part(u.nombre, ' ', 1) AS por
       FROM llamadas_mesa l LEFT JOIN usuarios u ON u.id = l.atendida_por WHERE l.id = $1`, [id]);
  return l ?? null;
}

export async function llamadaActivaDeMesa(mesaId: number) {
  const [l] = await query<{ id: number }>(
    `SELECT id FROM llamadas_mesa WHERE mesa_id = $1 AND (estado IN ('pendiente','en_camino') OR atendida_en > now() - interval '20 seconds')
      ORDER BY id DESC LIMIT 1`, [mesaId]);
  return l ? estadoLlamada(l.id) : null;
}

/** Para el personal: las llamadas sin cerrar, la más vieja primero */
export async function llamadasActivas() {
  return query(
    `SELECT l.id, l.mesa_id, m.numero AS mesa_numero, m.tipo AS mesa_tipo, l.motivo, l.estado, l.escalada, l.veces, l.mesonero_id,
            mu.nombre AS mesonero, u.nombre AS por, l.creada_en, l.en_camino_en,
            floor(extract(epoch FROM now() - l.creada_en))::int AS segundos
       FROM llamadas_mesa l JOIN mesas m ON m.id = l.mesa_id
       LEFT JOIN usuarios mu ON mu.id = l.mesonero_id LEFT JOIN usuarios u ON u.id = l.atendida_por
      WHERE l.estado IN ('pendiente','en_camino') ORDER BY l.creada_en`);
}

async function llamadaConMesa(id: number) {
  const [l] = await query(
    `SELECT l.*, m.numero, m.tipo FROM llamadas_mesa l JOIN mesas m ON m.id = l.mesa_id WHERE l.id = $1`, [id]);
  if (!l) throw notFound('Llamada');
  return l;
}

export async function irALlamada(id: number, usuario: UsuarioToken) {
  const l = await llamadaConMesa(id);
  if (l.estado === 'en_camino' && l.atendida_por !== usuario.id) {
    const [u] = await query<{ nombre: string }>(`SELECT nombre FROM usuarios WHERE id = $1`, [l.atendida_por]);
    throw new HttpError(409, `Ya va ${u?.nombre ?? 'otro compañero'}`);
  }
  if (l.estado === 'atendida' || l.estado === 'cancelada') throw new HttpError(409, 'Esa llamada ya fue atendida');
  await query(`UPDATE llamadas_mesa SET estado = 'en_camino', atendida_por = $2, en_camino_en = now() WHERE id = $1`, [id, usuario.id]);
  await tomarMesa((await mesoneroDeMesa(l.mesa_id)).cuenta_id, usuario);
  emitir({ tipo: 'llamada', accion: 'en_camino', id, mesa_id: l.mesa_id, lugar: lugarMesa(l), motivo: l.motivo, mesonero_id: l.mesonero_id, para_todos: l.escalada, por: usuario.nombre });
  return { ok: true };
}

export async function cerrarLlamada(id: number, usuario: UsuarioToken) {
  const l = await llamadaConMesa(id);
  if (l.estado === 'atendida' || l.estado === 'cancelada') return { ok: true };
  await query(`UPDATE llamadas_mesa SET estado = 'atendida', atendida_por = COALESCE(atendida_por, $2), atendida_en = now() WHERE id = $1`, [id, usuario.id]);
  emitir({ tipo: 'llamada', accion: 'atendida', id, mesa_id: l.mesa_id, lugar: lugarMesa(l), motivo: l.motivo, mesonero_id: l.mesonero_id, para_todos: l.escalada, por: usuario.nombre });
  return { ok: true };
}

/** Cada 15 s: si nadie respondió en 2 min le suena a todos; «en camino» se cierra sola a los 5 min; lo olvidado se cancela */
async function revisarLlamadas() {
  const escaladas = await query(
    `UPDATE llamadas_mesa l SET escalada = true FROM mesas m
      WHERE m.id = l.mesa_id AND l.estado = 'pendiente' AND NOT l.escalada AND l.creada_en < now() - make_interval(secs => $1)
      RETURNING l.id, l.mesa_id, l.motivo, l.mesonero_id, m.numero, m.tipo`, [ESCALAR_SEG]);
  for (const l of escaladas)
    emitir({ tipo: 'llamada', accion: 'escalada', id: Number(l.id), mesa_id: l.mesa_id, lugar: lugarMesa(l), motivo: l.motivo, mesonero_id: l.mesonero_id, para_todos: true });
  const cerradas = await query(
    `UPDATE llamadas_mesa l SET estado = CASE WHEN l.estado = 'en_camino' THEN 'atendida' ELSE 'cancelada' END, atendida_en = now() FROM mesas m
      WHERE m.id = l.mesa_id AND ((l.estado = 'en_camino' AND l.en_camino_en < now() - interval '5 minutes')
                               OR (l.estado = 'pendiente' AND l.repetida_en < now() - interval '20 minutes'))
      RETURNING l.id, l.estado, l.mesa_id, l.motivo, l.mesonero_id, l.escalada, m.numero, m.tipo`);
  for (const l of cerradas)
    emitir({ tipo: 'llamada', accion: l.estado === 'atendida' ? 'atendida' : 'cancelada', id: Number(l.id), mesa_id: l.mesa_id, lugar: lugarMesa(l), motivo: l.motivo, mesonero_id: l.mesonero_id, para_todos: l.escalada });
}

let revisor: NodeJS.Timeout | null = null;
export function iniciarRevisorLlamadas() {
  revisor ??= setInterval(() => {
    revisarLlamadas().catch((e) => console.warn('[llamadas]', (e as Error).message));
  }, 15_000);
  revisor.unref();
}

// ---------------------------------------------------------------------- Estado de la mesa (la tablet pregunta cada pocos segundos)
/**
 * ¿Terminó la visita? Cuando todas las cuentas de los pedidos de esta tablet se cerraron (pagaron) y no queda nada
 * pendiente, la tablet se limpia sola para los siguientes clientes.
 */
export async function estadoMesa(t: TabletMesa, ids: number[]) {
  const [llamada, [mesa]] = await Promise.all([
    llamadaActivaDeMesa(t.mesa_id),
    query<{ abiertas: number; pendientes: number; aceptados: number; abiertas_mias: number }>(
      `SELECT (SELECT count(*)::int FROM cuentas WHERE mesa_id = $1 AND estado = 'abierta') AS abiertas,
              (SELECT count(*)::int FROM pedidos_qr WHERE mesa_id = $1 AND id = ANY($2::bigint[]) AND estado = 'pendiente') AS pendientes,
              (SELECT count(*)::int FROM pedidos_qr WHERE mesa_id = $1 AND id = ANY($2::bigint[]) AND estado = 'aceptado') AS aceptados,
              (SELECT count(*)::int FROM pedidos_qr p JOIN cuentas c ON c.id = p.cuenta_id
                WHERE p.mesa_id = $1 AND p.id = ANY($2::bigint[]) AND c.estado = 'abierta') AS abiertas_mias`,
      [t.mesa_id, ids.slice(0, 40)]),
  ]);
  return {
    mesa: { numero: t.numero, lugar: lugarMesa(t) },
    llamada,
    cuenta_abierta: mesa.abiertas > 0,
    visita_terminada: ids.length > 0 && mesa.aceptados > 0 && mesa.pendientes === 0 && mesa.abiertas_mias === 0,
  };
}

const latidos = new Map<number, number>();
export async function latidoTablet(id: number, d: { bateria?: number | null; cargando?: boolean | null; version?: string | null }) {
  if (Date.now() - (latidos.get(id) ?? 0) < 20_000) return;
  latidos.set(id, Date.now());
  await query(`UPDATE tablets SET ultima_conexion = now(), bateria = $2, cargando = $3, version = $4 WHERE id = $1`,
    [id, d.bateria ?? null, d.cargando ?? null, d.version ?? null]);
}

const intentosPin = new Map<number, number[]>();
/** El personal sale del modo tablet con el PIN de Configuración (máx. 5 intentos por minuto) */
export async function revisarPin(tabletId: number, pin: string) {
  const ahora = Date.now();
  const recientes = (intentosPin.get(tabletId) ?? []).filter((t) => ahora - t < 60_000);
  if (recientes.length >= 5) throw new HttpError(429, 'Demasiados intentos. Espera un minuto.');
  intentosPin.set(tabletId, [...recientes, ahora]);
  const { tablet_pin } = await leerAjustes();
  if (String(pin) !== String(tablet_pin)) throw new HttpError(403, 'PIN incorrecto');
  intentosPin.delete(tabletId);
  return { ok: true };
}

// ---------------------------------------------------------------------- Videos para niños (YouTube)
/** Saca el código del video de cualquier enlace de YouTube (watch, youtu.be, shorts, embed) o del código suelto */
export function idDeYoutube(texto: string): string | null {
  const t = texto.trim();
  if (/^[\w-]{11}$/.test(t)) return t;
  const m = t.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/i);
  return m?.[1] ?? null;
}

export async function agregarVideo(url: string) {
  const id = idDeYoutube(url);
  if (!id) throw new HttpError(400, 'Pega el enlace de un video de YouTube (no de una lista ni de un canal)');
  // oEmbed confirma que existe y que su dueño deja verlo fuera de YouTube; de paso trae el título y el canal
  const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`).catch(() => null);
  if (!r) throw new HttpError(502, 'No se pudo consultar YouTube. Revisa la conexión e inténtalo de nuevo.');
  if (r.status === 401 || r.status === 403) throw new HttpError(400, 'Ese video no se puede ver fuera de YouTube (su dueño lo bloqueó). Elige otro.');
  if (!r.ok) throw new HttpError(400, 'Ese video no existe o es privado.');
  const info = (await r.json()) as { title?: string; author_name?: string };
  const [{ orden }] = await query<{ orden: number }>(`SELECT COALESCE(max(orden), 0) + 1 AS orden FROM videos_ninos`);
  const [v] = await query(
    `INSERT INTO videos_ninos (youtube_id, titulo, canal, orden) VALUES ($1,$2,$3,$4)
     ON CONFLICT (youtube_id) DO UPDATE SET activo = true, error = NULL, error_en = NULL, titulo = EXCLUDED.titulo, canal = EXCLUDED.canal RETURNING *`,
    [id, (info.title ?? 'Video').slice(0, 150), info.author_name?.slice(0, 80) ?? null, orden]);
  return v;
}

export const listarVideos = (paraTablet: boolean) =>
  query(`SELECT id, youtube_id, titulo, canal, orden, activo, error, error_en FROM videos_ninos ${paraTablet ? 'WHERE activo' : ''} ORDER BY orden, id`, [], pool);

/**
 * Una tablet avisa que no pudo reproducir un video: la gerencia lo ve marcado en el panel para quitarlo si sigue fallando.
 * No se esconde de las demás tablets: el fallo puede ser del wifi de esa tablet (YouTube a veces pide «confirmar que no eres un bot»).
 */
export async function videoConError(youtubeId: string, codigo: number) {
  const texto = codigo === 100 || codigo === 105 ? 'El video ya no existe en YouTube' : 'YouTube no lo dejó reproducir (su dueño lo bloquea fuera de YouTube o la conexión de la tablet)';
  await query(`UPDATE videos_ninos SET error = $2, error_en = now() WHERE youtube_id = $1 AND error IS NULL`, [youtubeId, `${texto} (código ${codigo})`]);
}
