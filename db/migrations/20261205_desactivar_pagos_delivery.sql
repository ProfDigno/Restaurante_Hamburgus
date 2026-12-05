-- Se desactiva el formulario "Pagos a delivery" (pago por pedido y rendición): se trabaja solo con "Pagos a delivery general".
-- Antes, los roles que tenían "Pagos a delivery" reciben "Pagos a delivery general" para no perder el acceso a los pagos.
-- El permiso queda inactivo (no se borran asignaciones ni datos: pagos, rendiciones y sus gastos quedan como historial).
INSERT INTO usuario_rol_item(fk_idusuario_rol,fk_idusuario_rol_evento,creado_por)
SELECT i.fk_idusuario_rol,g.idusuario_rol_evento,'SISTEMA'
FROM usuario_rol_item i
JOIN usuario_rol_evento e ON e.idusuario_rol_evento=i.fk_idusuario_rol_evento AND e.codigo_evento='FORM_PAGOS_DELIVERY'
JOIN usuario_rol_evento g ON g.codigo_evento='FORM_PAGOS_DELIVERY_GENERAL'
WHERE i.activo
  AND NOT EXISTS (SELECT 1 FROM usuario_rol_item x WHERE x.fk_idusuario_rol=i.fk_idusuario_rol AND x.fk_idusuario_rol_evento=g.idusuario_rol_evento);
UPDATE usuario_rol_evento SET activo=false WHERE codigo_evento='FORM_PAGOS_DELIVERY';
