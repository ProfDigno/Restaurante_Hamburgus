-- Cierre de caja: el delivery lo lleva el entregador y ya no está en caja.
-- Desde este cambio la diferencia se calcula contra lo vendido SIN delivery y sin sumar los pagos a delivery en efectivo;
-- ambos quedan solo como información. cierre_delivery_fuera marca las cajas cerradas con esta regla
-- (las cerradas antes conservan su cálculo con delivery). Idempotente.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='caja_gral' AND column_name='cierre_delivery_fuera' AND table_schema=current_schema()) THEN
    ALTER TABLE caja_gral ADD COLUMN cierre_delivery_fuera boolean NOT NULL DEFAULT false;
  END IF;
END $$;
