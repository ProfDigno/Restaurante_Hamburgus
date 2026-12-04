-- Permiso del rol "Caja: abrir": sin él, la pantalla de apertura muestra un aviso y la API rechaza abrir la caja
-- o editar el saldo inicial de la caja abierta.
-- Al instalarlo se asigna a admin/administrador, a los roles que administran Permisos y a los que ya tienen el
-- formulario Caja general (para no cortar la operación); a los demás se les marca a mano en Roles → Permisos.
INSERT INTO usuario_rol_evento(nombre,descripcion,codigo_evento,creado_por)
SELECT 'Caja: abrir','Permite abrir la caja y editar el saldo inicial de la caja abierta. Sin este permiso se muestra un aviso.','FORM_CAJA_ABRIR','SISTEMA'
WHERE NOT EXISTS (SELECT 1 FROM usuario_rol_evento WHERE codigo_evento='FORM_CAJA_ABRIR');
INSERT INTO usuario_rol_item(fk_idusuario_rol,fk_idusuario_rol_evento,creado_por)
SELECT r.idusuario_rol,e.idusuario_rol_evento,'SISTEMA'
FROM usuario_rol r JOIN usuario_rol_evento e ON e.codigo_evento='FORM_CAJA_ABRIR'
WHERE (lower(btrim(r.rol)) IN ('admin','administrador') OR EXISTS (SELECT 1 FROM usuario_rol_item pi JOIN usuario_rol_evento pe ON pe.idusuario_rol_evento=pi.fk_idusuario_rol_evento
    WHERE pi.fk_idusuario_rol=r.idusuario_rol AND pi.activo AND pe.codigo_evento IN ('FORM_PERMISOS','FORM_CAJA')))
  AND NOT EXISTS (SELECT 1 FROM usuario_rol_item i WHERE i.fk_idusuario_rol=r.idusuario_rol AND i.fk_idusuario_rol_evento=e.idusuario_rol_evento);
