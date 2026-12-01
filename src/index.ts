import { app } from './app.js';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { aplicarMigraciones } from './services/migraciones.js';
import { asegurarImpresion } from './services/impresion.js';
import { asegurarTablasQr } from './services/pedidosQr.js';
import { iniciarTareasProgramadas } from './services/recordatorios.js';
import { iniciarRevisorLlamadas } from './services/tablets.js';
import { autoIniciarWhatsapp } from './services/whatsapp/conexion.js';

const server = app.listen(env.PORT, () => {
  console.log(`🐍 Mamba API escuchando en http://localhost:${env.PORT}/api`);
  iniciarTareasProgramadas();
  // Llamadas al mesonero: si nadie responde en 2 min le suena a todos
  iniciarRevisorLlamadas();
  void autoIniciarWhatsapp();
  // Cambios de esquema aditivos (inventario por áreas…)
  void aplicarMigraciones();
  // Marca de «ya impreso» para las comandas en papel
  asegurarImpresion().catch((e) => console.error('[impresion] no se pudo preparar', (e as Error).message));
  // Códigos QR de las mesas y bandeja de pedidos del cliente (aditivo, idempotente)
  asegurarTablasQr().catch((e) => console.error('[qr] no se pudieron preparar las tablas', (e as Error).message));
});

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') console.error(`❌ El puerto ${env.PORT} ya lo está usando otro programa. Cambia PORT en backend/.env (y NEXT_PUBLIC_API_URL en frontend/.env.local).`);
  else console.error(err);
  process.exit(1);
});

async function shutdown() {
  server.close();
  await pool.end();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
