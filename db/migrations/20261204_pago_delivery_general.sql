-- Pagos a delivery general: liquidación en bloque de cada entregador (independiente de Pagos a delivery y de la Rendición).
-- El entregador paga a la caja solo los pedidos (sin delivery); el delivery es su ganancia.
-- resultado = POS + efectivo entregado − monto pedido. Positivo: la caja le paga esa diferencia en efectivo
-- (gasto "Pago a delivery" de la caja abierta). Cero: no se debe nada. Negativo: el entregador debe la diferencia.
-- No marca pedidos como pagados. Compatible con PostgreSQL 9.5 e idempotente.
CREATE SEQUENCE IF NOT EXISTS pago_delivery_general_id_seq;
CREATE TABLE IF NOT EXISTS pago_delivery_general (
  idpago_delivery_general integer NOT NULL DEFAULT nextval('pago_delivery_general_id_seq'::regclass) PRIMARY KEY,
  fecha_creado timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  creado_por text NOT NULL DEFAULT 'SISTEMA',
  fk_identregador_delivery integer NOT NULL REFERENCES entregador_delivery(identregador_delivery),
  fecha_desde date NOT NULL,
  fecha_hasta date NOT NULL,
  -- Lo que mostraba el sistema al liquidar (informativo).
  cantidad_pedidos integer NOT NULL DEFAULT 0 CHECK (cantidad_pedidos >= 0),
  total_ventas numeric(14,0) NOT NULL DEFAULT 0 CHECK (total_ventas >= 0),
  total_delivery numeric(14,0) NOT NULL DEFAULT 0 CHECK (total_delivery >= 0),
  -- Lo que se cargó.
  monto_pedido numeric(14,0) NOT NULL CHECK (monto_pedido >= 0),
  fk_idmaquina_pos integer REFERENCES maquina_pos(idmaquina_pos),
  monto_pos numeric(14,0) NOT NULL DEFAULT 0 CHECK (monto_pos >= 0),
  efectivo_entregado numeric(14,0) NOT NULL DEFAULT 0 CHECK (efectivo_entregado >= 0),
  resultado numeric(14,0) NOT NULL,
  fk_idgasto integer UNIQUE REFERENCES gasto(idgasto),
  estado varchar(10) NOT NULL DEFAULT 'activo' CHECK (estado IN ('activo', 'anulado')),
  fecha_anulado timestamp, anulado_por text, motivo_anulado text,
  CONSTRAINT pago_delivery_general_rango_valido CHECK (fecha_desde <= fecha_hasta),
  CONSTRAINT pago_delivery_general_resultado_valido CHECK (resultado = monto_pos + efectivo_entregado - monto_pedido),
  CONSTRAINT pago_delivery_general_pos_valido CHECK ((monto_pos > 0) = (fk_idmaquina_pos IS NOT NULL)),
  CONSTRAINT pago_delivery_general_gasto_valido CHECK ((resultado > 0) = (fk_idgasto IS NOT NULL)),
  CONSTRAINT pago_delivery_general_anulacion_valida CHECK (
    (estado = 'anulado' AND fecha_anulado IS NOT NULL AND anulado_por IS NOT NULL AND motivo_anulado IS NOT NULL) OR
    (estado = 'activo' AND fecha_anulado IS NULL AND anulado_por IS NULL AND motivo_anulado IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS pago_delivery_general_fecha_idx ON pago_delivery_general (fecha_creado DESC);
CREATE INDEX IF NOT EXISTS pago_delivery_general_entregador_idx ON pago_delivery_general (fk_identregador_delivery, fecha_creado DESC);

INSERT INTO gasto_tipo (nombre, orden, creado_por)
SELECT 'Pago a delivery', COALESCE((SELECT MAX(orden) FROM gasto_tipo), 0) + 1, 'SISTEMA'
WHERE NOT EXISTS (SELECT 1 FROM gasto_tipo WHERE lower(nombre) = 'pago a delivery');

-- Permiso del formulario: para los roles que ya tienen Pagos a delivery.
INSERT INTO usuario_rol_evento(nombre,descripcion,codigo_evento,creado_por)
SELECT 'Pagos a delivery general','Liquidación en bloque de entregadores (monto pedido, POS y efectivo)','FORM_PAGOS_DELIVERY_GENERAL','SISTEMA'
WHERE NOT EXISTS (SELECT 1 FROM usuario_rol_evento WHERE codigo_evento='FORM_PAGOS_DELIVERY_GENERAL');
INSERT INTO usuario_rol_item(fk_idusuario_rol,fk_idusuario_rol_evento,creado_por)
SELECT DISTINCT i.fk_idusuario_rol,nuevo.idusuario_rol_evento,'SISTEMA'
FROM usuario_rol_item i
JOIN usuario_rol_evento e ON e.idusuario_rol_evento=i.fk_idusuario_rol_evento AND e.codigo_evento='FORM_PAGOS_DELIVERY'
CROSS JOIN (SELECT idusuario_rol_evento FROM usuario_rol_evento WHERE codigo_evento='FORM_PAGOS_DELIVERY_GENERAL') nuevo
WHERE i.activo
  AND NOT EXISTS (SELECT 1 FROM usuario_rol_item x WHERE x.fk_idusuario_rol=i.fk_idusuario_rol AND x.fk_idusuario_rol_evento=nuevo.idusuario_rol_evento);
