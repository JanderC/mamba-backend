-- =====================================================================
--  TABLETS EN LAS MESAS · LLAMAR AL MESONERO · VIDEOS PARA NIÑOS · LICOR APROBADO POR EL MESONERO
--  Aditiva; se aplica sola al arrancar (se puede correr varias veces).
-- =====================================================================

-- Qué categorías llevan alcohol: lo que el cliente pide de ellas (QR o tablet) lo aprueba el mesonero.
-- Solo la primera vez se marcan las bebidas y combos que no son «sin alcohol», malteadas ni cafés; luego lo maneja la gerencia.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'categorias_menu' AND column_name = 'con_alcohol') THEN
    ALTER TABLE categorias_menu ADD COLUMN con_alcohol boolean NOT NULL DEFAULT false;
    UPDATE categorias_menu SET con_alcohol = true
     WHERE tipo IN ('bebida', 'combo')
       AND (slug || ' ' || nombre) !~* '(sin.alcohol|malteada|caf[eé]|jugo|limonada|gaseosa|soda|agua|batido)';
  END IF;
END $$;

ALTER TABLE pedidos_qr ADD COLUMN IF NOT EXISTS con_licor boolean NOT NULL DEFAULT false;
ALTER TABLE pedidos_qr ADD COLUMN IF NOT EXISTS tablet_id integer;

-- Cada tablet queda vinculada a una mesa con una clave secreta (no se puede pedir a otra mesa)
CREATE TABLE IF NOT EXISTS tablets (
  id               serial PRIMARY KEY,
  mesa_id          integer NOT NULL REFERENCES mesas(id),
  nombre           text,
  clave            text NOT NULL UNIQUE,
  activa           boolean NOT NULL DEFAULT true,
  creada_en        timestamptz NOT NULL DEFAULT now(),
  creada_por       integer REFERENCES usuarios(id),
  ultima_conexion  timestamptz,
  bateria          smallint,
  cargando         boolean,
  version          text
);
CREATE INDEX IF NOT EXISTS idx_tablets_mesa ON tablets (mesa_id) WHERE activa;

-- «Llamar al mesonero» desde la tablet (o el QR): le suena al mesonero de la mesa y, si no responde, a todos
CREATE TABLE IF NOT EXISTS llamadas_mesa (
  id            bigserial PRIMARY KEY,
  mesa_id       integer NOT NULL REFERENCES mesas(id),
  tablet_id     integer REFERENCES tablets(id),
  cuenta_id     bigint REFERENCES cuentas(id),
  mesonero_id   integer REFERENCES usuarios(id),
  motivo        text NOT NULL,
  estado        text NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'en_camino', 'atendida', 'cancelada')),
  escalada      boolean NOT NULL DEFAULT false,
  veces         smallint NOT NULL DEFAULT 1,
  creada_en     timestamptz NOT NULL DEFAULT now(),
  repetida_en   timestamptz NOT NULL DEFAULT now(),
  atendida_por  integer REFERENCES usuarios(id),
  en_camino_en  timestamptz,
  atendida_en   timestamptz
);
CREATE INDEX IF NOT EXISTS idx_llamadas_activas ON llamadas_mesa (mesa_id) WHERE estado IN ('pendiente', 'en_camino');

-- Videos de YouTube para los niños (la gerencia elige cuáles)
CREATE TABLE IF NOT EXISTS videos_ninos (
  id          serial PRIMARY KEY,
  youtube_id  text NOT NULL UNIQUE,
  titulo      text NOT NULL,
  canal       text,
  orden       smallint NOT NULL DEFAULT 0,
  activo      boolean NOT NULL DEFAULT true,
  creado_en   timestamptz NOT NULL DEFAULT now()
);

-- Si YouTube no deja reproducir un video dentro de la tablet (su dueño lo bloqueó), la tablet lo reporta y deja de ofrecerlo
ALTER TABLE videos_ninos ADD COLUMN IF NOT EXISTS error text;
ALTER TABLE videos_ninos ADD COLUMN IF NOT EXISTS error_en timestamptz;

INSERT INTO ajustes (clave, valor) VALUES ('licor_aprueba_mesonero', 'true'::jsonb) ON CONFLICT (clave) DO NOTHING;
-- PIN para que el personal salga del modo tablet (cámbialo en Configuración → Tablets)
INSERT INTO ajustes (clave, valor) VALUES ('tablet_pin', '"2580"'::jsonb) ON CONFLICT (clave) DO NOTHING;
