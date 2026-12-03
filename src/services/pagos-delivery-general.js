import { pool } from '../config/database.js';
import { fail, id, textRequired } from './pedidos.js';
import { tipoGastoDelivery } from './pagos-delivery.js';
import { formaEfectivo } from './rendicion-delivery.js';
import { auditar } from './auditoria.js';

// Pagos a delivery general: liquidación en bloque de cada entregador, independiente de Pagos a delivery y de la Rendición
// (no marca pedidos como pagados). El entregador paga a la caja solo los pedidos (sin delivery); el delivery es su ganancia.
// resultado = POS + efectivo entregado − monto pedido.
//   > 0: su ganancia quedó en el POS → la caja se la paga en efectivo (gasto "Pago a delivery" de la caja abierta).
//   = 0: no se debe nada.  < 0: el entregador debe la diferencia (queda registrado, no mueve la caja).
const number = value => Number(value || 0);
const isoText = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const MAX_MONTO = 999999999999;

// Pedidos DELIVERY confirmados y no anulados del período (misma condición que Pagos a delivery, sin exigir delivery > 0).
const pedidosDelPeriodo = `FROM pedido p
  WHERE p.tipo_entrega='DELIVERY' AND p.estado NOT IN ('abierto','cancelado')
    AND p.fecha_confirmado >= $1::date AND p.fecha_confirmado < ($2::date + INTERVAL '1 day')`;

const liquidacionSql = `SELECT g.*, e.nombre_completo AS entregador, e.telefono AS entregador_telefono, m.nombre AS maquina_pos,
    to_char(g.fecha_desde,'YYYY-MM-DD') AS fecha_desde, to_char(g.fecha_hasta,'YYYY-MM-DD') AS fecha_hasta,
    to_char(g.fecha_creado,'YYYY-MM-DD HH24:MI') AS fecha
  FROM pago_delivery_general g
  JOIN entregador_delivery e ON e.identregador_delivery = g.fk_identregador_delivery
  LEFT JOIN maquina_pos m ON m.idmaquina_pos = g.fk_idmaquina_pos`;
const shapeLiquidacion = row => ({ ...row, fecha_creado: row.fecha_creado,
  ...Object.fromEntries(['total_ventas', 'total_delivery', 'monto_pedido', 'monto_pos', 'efectivo_entregado', 'resultado'].map(key => [key, number(row[key])])) });

export async function resumenGeneral(inicio, fin) {
  const [totales, porEntregador, liquidaciones] = await Promise.all([
    pool.query(`SELECT count(*)::int AS pedidos, COALESCE(sum(p.monto_total),0) AS ventas, COALESCE(sum(p.monto_delivery),0) AS delivery,
        count(*) FILTER (WHERE p.fk_identregador_delivery IS NULL)::int AS sin_entregador ${pedidosDelPeriodo}`, [inicio, fin]),
    pool.query(`SELECT p.fk_identregador_delivery AS id, e.nombre_completo AS nombre, count(*)::int AS pedidos,
        COALESCE(sum(p.monto_total),0) AS ventas, COALESCE(sum(p.monto_delivery),0) AS delivery
      ${pedidosDelPeriodo.replace('FROM pedido p', 'FROM pedido p JOIN entregador_delivery e ON e.identregador_delivery = p.fk_identregador_delivery')}
      GROUP BY p.fk_identregador_delivery, e.nombre_completo ORDER BY e.nombre_completo`, [inicio, fin]),
    pool.query(`${liquidacionSql} WHERE g.fecha_creado >= $1::date AND g.fecha_creado < ($2::date + INTERVAL '1 day')
      ORDER BY g.fecha_creado DESC, g.idpago_delivery_general DESC`, [inicio, fin])
  ]);
  const t = totales.rows[0];
  return {
    inicio, fin,
    resumen: { pedidos: t.pedidos, ventas: number(t.ventas), delivery: number(t.delivery), pedido: number(t.ventas) - number(t.delivery), sin_entregador: t.sin_entregador },
    entregadores: porEntregador.rows.map(row => ({ id: row.id, nombre: row.nombre, pedidos: row.pedidos,
      ventas: number(row.ventas), delivery: number(row.delivery), pedido: number(row.ventas) - number(row.delivery) })),
    liquidaciones: liquidaciones.rows.map(shapeLiquidacion)
  };
}

export async function opcionesGeneral() {
  const [entregadores, maquinas, caja] = await Promise.all([
    pool.query('SELECT identregador_delivery AS id, nombre_completo AS nombre FROM entregador_delivery WHERE activo ORDER BY nombre_completo'),
    pool.query('SELECT idmaquina_pos, nombre, numero FROM maquina_pos WHERE activo ORDER BY orden, nombre, idmaquina_pos'),
    pool.query("SELECT 1 FROM caja_gral WHERE estado='abierta'")
  ]);
  return { entregadores: entregadores.rows, maquinas_pos: maquinas.rows, caja_abierta: caja.rowCount > 0 };
}

const monto = (value, label) => {
  const text = String(value ?? '').trim();
  if (text === '') return 0;
  if (!/^\d{1,12}$/.test(text)) fail(`${label}: ingresá un monto entero en guaraníes`);
  const result = Number(text);
  if (result > MAX_MONTO) fail(`${label}: monto demasiado grande`);
  return result;
};

// body: { fk_identregador_delivery, inicio, fin, monto_pedido, fk_idmaquina_pos?, monto_pos, efectivo_entregado, resultado? }
export async function liquidarGeneral(c, body, user) {
  const entregadorId = id(body?.fk_identregador_delivery);
  const { inicio, fin } = body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(inicio || '') || !/^\d{4}-\d{2}-\d{2}$/.test(fin || '') || inicio > fin) fail('Ingresá un rango de fechas válido');
  const courier = (await c.query('SELECT nombre_completo FROM entregador_delivery WHERE identregador_delivery=$1', [entregadorId])).rows[0];
  if (!courier) fail('Entregador no encontrado', 404);
  const montoPedido = monto(body?.monto_pedido, 'Monto pedido');
  const montoPos = monto(body?.monto_pos, 'Monto POS');
  const efectivo = monto(body?.efectivo_entregado, 'Efectivo entregado');
  if (!montoPedido && !montoPos && !efectivo) fail('Cargá el monto pedido, el POS o el efectivo');
  let maquinaId = null;
  if (montoPos > 0) {
    if (body?.fk_idmaquina_pos === undefined || body?.fk_idmaquina_pos === null || body?.fk_idmaquina_pos === '') fail('Seleccioná la máquina POS');
    maquinaId = id(body.fk_idmaquina_pos);
    if (!(await c.query('SELECT 1 FROM maquina_pos WHERE idmaquina_pos=$1 AND activo', [maquinaId])).rowCount) fail('Seleccioná una máquina POS activa');
  }
  const resultado = montoPos + efectivo - montoPedido;
  if (body?.resultado !== undefined && Number(body.resultado) !== resultado) fail('El resultado no coincide con los montos. Volvé a revisar', 409);

  // Lo que mostraba el sistema para ese entregador (queda como referencia en la liquidación).
  const ref = (await c.query(`SELECT count(*)::int AS pedidos, COALESCE(sum(p.monto_total),0) AS ventas, COALESCE(sum(p.monto_delivery),0) AS delivery
    ${pedidosDelPeriodo} AND p.fk_identregador_delivery=$3`, [inicio, fin, entregadorId])).rows[0];

  let gastoId = null;
  if (resultado > 0) {
    if (!(await c.query("SELECT 1 FROM caja_gral WHERE estado='abierta' FOR UPDATE")).rowCount) fail('Abrí una caja antes de pagar al entregador');
    const [tipoId, formaId] = [await tipoGastoDelivery(c), await formaEfectivo(c)];
    const periodo = inicio === fin ? isoText(inicio) : `${isoText(inicio)} al ${isoText(fin)}`;
    const detalle = `Pago a delivery general ${courier.nombre_completo} · ${periodo} (POS ${montoPos} + efectivo ${efectivo} − pedido ${montoPedido})`.slice(0, 500);
    gastoId = (await c.query(`INSERT INTO gasto(fk_idgasto_tipo,fk_idforma_pago,fecha_gasto,descripcion,total_gasto,estado,creado_por)
      VALUES($1,$2,CURRENT_DATE,$3,$4,'pagado',$5) RETURNING idgasto`, [tipoId, formaId, detalle, resultado, user.login])).rows[0].idgasto;
  }
  const { idpago_delivery_general: nuevoId } = (await c.query(`INSERT INTO pago_delivery_general(fk_identregador_delivery,fecha_desde,fecha_hasta,cantidad_pedidos,total_ventas,total_delivery,
      monto_pedido,fk_idmaquina_pos,monto_pos,efectivo_entregado,resultado,fk_idgasto,creado_por)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING idpago_delivery_general`,
  [entregadorId, inicio, fin, ref.pedidos, number(ref.ventas), number(ref.delivery), montoPedido, maquinaId, montoPos, efectivo, resultado, gastoId, user.login])).rows[0];
  await auditar(c, user, { accion: 'PAGO_DELIVERY_GENERAL', entidad: 'pago_delivery_general', id: nuevoId,
    despues: { entregador: courier.nombre_completo, monto_pedido: montoPedido, pos: montoPos, efectivo, resultado, ...(gastoId ? { gasto: gastoId } : {}) } });
  return { liquidacion: await liquidacionGeneral(c, nuevoId) };
}

export async function anularGeneral(c, liquidacionId, body, user) {
  const motivo = textRequired(body?.motivo, 'El motivo');
  if (motivo.length > 500) fail('El motivo admite hasta 500 caracteres');
  const row = (await c.query('SELECT * FROM pago_delivery_general WHERE idpago_delivery_general=$1 FOR UPDATE', [id(liquidacionId)])).rows[0];
  if (!row) fail('Liquidación no encontrada', 404);
  if (row.estado === 'anulado') fail('La liquidación ya fue anulada', 409);
  if (row.fk_idgasto) {
    if (!(await c.query("SELECT 1 FROM caja_gral WHERE estado='abierta' FOR UPDATE")).rowCount) fail('Abrí una caja antes de anular la liquidación');
    // Anular el gasto genera la reversión en la caja abierta (la plata vuelve a caja).
    await c.query("UPDATE gasto SET estado='anulado',fecha_anulado=CURRENT_TIMESTAMP,anulado_por=$1,motivo_anulado=$2 WHERE idgasto=$3 AND estado='pagado'", [user.login, motivo, row.fk_idgasto]);
  }
  await c.query("UPDATE pago_delivery_general SET estado='anulado',fecha_anulado=CURRENT_TIMESTAMP,anulado_por=$1,motivo_anulado=$2 WHERE idpago_delivery_general=$3", [user.login, motivo, row.idpago_delivery_general]);
  await auditar(c, user, { accion: 'PAGO_DELIVERY_GENERAL_ANULADO', entidad: 'pago_delivery_general', id: row.idpago_delivery_general, motivo,
    antes: { estado: 'activo', resultado: number(row.resultado), ...(row.fk_idgasto ? { gasto: row.fk_idgasto } : {}) }, despues: { estado: 'anulado' } });
  return { liquidacion: await liquidacionGeneral(c, row.idpago_delivery_general) };
}

export async function liquidacionGeneral(c, liquidacionId) {
  const row = (await c.query(`${liquidacionSql} WHERE g.idpago_delivery_general=$1`, [id(liquidacionId)])).rows[0];
  if (!row) fail('Liquidación no encontrada', 404);
  return shapeLiquidacion(row);
}
