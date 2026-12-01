import { Router } from 'express';
import { R, autenticar, permitir } from '../../middlewares/auth.js';
import { authRouter, usuariosRouter } from './acceso.routes.js';
import { cajaRouter } from './caja.routes.js';
import { catalogoRouter } from './catalogo.routes.js';
import { clientesRouter, eventosAdminRouter, recordatoriosRouter, reservasAdminRouter } from './comercial.routes.js';
import { cajasCrud, configRouter, metodosRouter, tasasRouter } from './configuracion.routes.js';
import { creditosRouter, fiarCuenta } from './creditos.routes.js';
import { inventarioRouter } from './inventario.routes.js';
import { reportesRouter } from './reportes.routes.js';
import { salonRouter } from './salon.routes.js';
import { conectarVivo } from '../../services/vivo.js';
import { pedidosQrRouter } from '../qr/qr.routes.js';
import { llamadasRouter, tabletsAdminRouter } from '../tablet/tablet.routes.js';
import { comandasRouter, cuentasRouter, posRouter } from './ventas.routes.js';
import { whatsappRouter } from './whatsapp.routes.js';
import { asistenciaRouter } from './asistencia.routes.js';
import { galeriaAdminRouter, subirImagenRouter } from '../imagenes/imagenes.routes.js';

/**
 * Panel administrativo — todo bajo /api/admin
 * Salvo el login, todas las rutas exigen  Authorization: Bearer <token>
 */
export const adminRouter = Router();

adminRouter.use('/auth', authRouter);
adminRouter.use(autenticar);

// Tiempo real: pedidos, comandas listas y cola de cobro
adminRouter.get('/vivo', conectarVivo);

// Operación
adminRouter.use('/salon', salonRouter);
adminRouter.use('/pos', permitir(...R.servicio), posRouter);
adminRouter.use('/cuentas/:id/fiar', fiarCuenta);
adminRouter.use('/cuentas', cuentasRouter);
adminRouter.use('/creditos', creditosRouter);
adminRouter.use('/comandas', comandasRouter);
adminRouter.use('/pedidos-qr', pedidosQrRouter);
adminRouter.use('/llamadas', llamadasRouter);
adminRouter.use('/tablets', tabletsAdminRouter);
adminRouter.use('/caja', cajaRouter);
adminRouter.use('/cajas', cajasCrud);

// Catálogo e inventario
adminRouter.use('/catalogo', permitir(...R.comandas), catalogoRouter);
adminRouter.use('/inventario', permitir(...R.gestion, 'barra', 'cocina', 'cajero'), inventarioRouter);

// Comercial
adminRouter.use('/reservas', reservasAdminRouter);
adminRouter.use('/eventos', permitir(...R.comercial), eventosAdminRouter);
adminRouter.use('/recordatorios', recordatoriosRouter);
adminRouter.use('/clientes', clientesRouter);
adminRouter.use('/whatsapp', whatsappRouter);
adminRouter.use('/asistencia', asistenciaRouter);
adminRouter.use('/galeria', permitir('gerente', 'rrpp'), galeriaAdminRouter);
adminRouter.use('/imagenes', permitir('gerente', 'rrpp'), subirImagenRouter);

// Administración
adminRouter.use('/tasas', tasasRouter);
adminRouter.use('/metodos-pago', metodosRouter);
adminRouter.use('/usuarios', usuariosRouter);
adminRouter.use('/config', configRouter);
adminRouter.use('/reportes', reportesRouter);
