-- =====================================================================
--  19 · Porciones ajustables en la receta, avisos por WhatsApp al cliente del QR
-- =====================================================================

-- Ingredientes con porciones: «Tomate: 2 rodajas» (normal) y el cliente puede pedir 1 o 3.
-- `cantidad` sigue siendo lo que descuenta la receta normal; cada porción descuenta cantidad / porciones.
ALTER TABLE receta_items ADD COLUMN IF NOT EXISTS porciones      smallint;   -- null = no se ajusta
ALTER TABLE receta_items ADD COLUMN IF NOT EXISTS max_porciones  smallint;
ALTER TABLE receta_items ADD COLUMN IF NOT EXISTS porcion_nombre text;       -- rodaja, lonja, cucharada…

-- Nuevo modificador: «porcion» (menos o más de un ingrediente, con su descuento exacto)
ALTER TABLE cuenta_item_modificadores DROP CONSTRAINT IF EXISTS cuenta_item_modificadores_tipo_check;
ALTER TABLE cuenta_item_modificadores ADD CONSTRAINT cuenta_item_modificadores_tipo_check CHECK (tipo IN ('sin','adicional','seleccion','porcion'));

-- El cliente del QR deja su WhatsApp para que le avisen cómo va su pedido
ALTER TABLE pedidos_qr ADD COLUMN IF NOT EXISTS whatsapp text;
-- Qué avisos ya se le mandaron (confirmado, listo…) para no repetirlos
ALTER TABLE pedidos_qr ADD COLUMN IF NOT EXISTS avisos_enviados text[] NOT NULL DEFAULT '{}';

INSERT INTO ajustes (clave, valor) VALUES ('qr_avisos_whatsapp', 'true'::jsonb) ON CONFLICT (clave) DO NOTHING;
