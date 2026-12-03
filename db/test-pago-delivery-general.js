import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { pool } from '../src/config/database.js';

// Pagos a delivery general: totales del período, liquidación por entregador (resultado = POS + efectivo − monto pedido),
// pago desde caja solo cuando el resultado es positivo, anulación (vuelve a caja), permisos y que no toca Pagos a delivery.
const schema = `test_pago_delivery_general_${Date.now()}`;
const admin = new pg.Client(pool.options);
await admin.connect();
let server;
try {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  pool.options.options = `-c search_path=${schema}`;
  const setup = await pool.connect();
  try {
    await setup.query('BEGIN');
    await setup.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
    await setup.query(await readFile(new URL('./seed.sql', import.meta.url), 'utf8'));
    await setup.query('COMMIT');
  } finally { setup.release(); }

  const { default: app } = await import('../src/app.js');
  const { signSession } = await import('../src/middleware/auth.js');
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const users = (await pool.query("SELECT u.idusuario, r.rol FROM usuario u JOIN usuario_rol r ON r.idusuario_rol=u.fk_idusuario_rol WHERE r.rol IN ('admin','encargado','mozo')")).rows;
  const auth = Object.fromEntries(users.map(user => [user.rol, `restaurante_token=${signSession({ idusuario: user.idusuario })}`]));
  const call = async (path, { method = 'GET', role = 'admin', body, status = 200, raw = false } = {}) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Cookie: auth[role] }, body: body ? JSON.stringify(body) : undefined });
    if (raw) { assert.equal(response.status, status); return response; }
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  };
  const post = (path, body, opts = {}) => call(path, { method: 'POST', body: { clave: randomUUID(), ...body }, ...opts });

  // --- Datos: dos entregadores, una máquina POS, pedidos delivery (Zona Centro: delivery 1.500), uno anulado
  const ana = (await pool.query("INSERT INTO entregador_delivery(nombre_completo) VALUES('Ana Moto') RETURNING identregador_delivery AS id")).rows[0].id;
  const beto = (await pool.query("INSERT INTO entregador_delivery(nombre_completo) VALUES('Beto Bici') RETURNING identregador_delivery AS id")).rows[0].id;
  const pos = (await pool.query("INSERT INTO maquina_pos(nombre,numero) VALUES('POS Bancard','001') RETURNING idmaquina_pos AS id")).rows[0].id;
  const clientId = (await pool.query("SELECT idcliente FROM cliente WHERE ruc='20123456789'")).rows[0].idcliente;
  const plato = (await pool.query("SELECT idproducto_menu AS id FROM producto_menu WHERE nombre='Plato de la casa'")).rows[0].id;
  await pool.query('UPDATE producto_menu SET stock_actual=100 WHERE idproducto_menu=$1', [plato]);
  const cash = (await pool.query('SELECT idforma_pago FROM forma_pago WHERE es_default')).rows[0].idforma_pago;
  await post('/api/cajas/abrir', { monto_inicial: 100000 });
  const order = async courier => (await post('/api/pedidos', { tipo_entrega: 'DELIVERY', fk_idcliente: clientId, fk_identregador_delivery: courier, monto_descuento: 0, detalles: [{ fk_idproducto_menu: plato, cantidad: 1 }] })).pedido;
  const o1 = await order(ana), o2 = await order(ana), o3 = await order(beto), o4 = await order(ana);
  await post(`/api/pedidos/${o4.idpedido}/anular`, { motivo: 'Prueba', devoluciones: [] });
  const total = Number(o1.monto_total), delivery = Number(o1.monto_delivery);
  assert.equal(delivery, 1500);

  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const path = `/api/pagos-delivery-general?inicio=${today}&fin=${today}`;

  // --- Permisos y validación
  await call(path, { role: 'mozo', status: 403 });
  await call(path, { role: 'encargado' });
  await call(`/api/pagos-delivery-general?inicio=${today}&fin=2000-01-01`, { status: 400 });

  // --- Totales: ventas delivery y solo delivery (el anulado no cuenta); por entregador con el pedido sin delivery
  const before = await call('/api/pagos-delivery?inicio=' + today + '&fin=' + today);
  let data = await call(path);
  assert.deepEqual(data.resumen, { pedidos: 3, ventas: total * 3, delivery: delivery * 3, pedido: (total - delivery) * 3, sin_entregador: 0 });
  const anaRow = data.entregadores.find(e => e.id === ana);
  assert.deepEqual([anaRow.pedidos, anaRow.ventas, anaRow.delivery, anaRow.pedido], [2, total * 2, delivery * 2, (total - delivery) * 2]);
  const options = await call('/api/pagos-delivery-general/opciones');
  assert.ok(options.caja_abierta && options.maquinas_pos.some(m => m.idmaquina_pos === pos) && options.entregadores.some(e => e.id === beto));

  const box = (await call('/api/cajas')).abierta;
  const egresos = async () => Number((await call(`/api/cajas/${box.idcaja_gral}`)).arqueos.find(a => a.fk_idforma_pago === cash).total_egresos);
  const egresosAntes = await egresos();
  const liquidar = (body, opts) => post('/api/pagos-delivery-general/liquidar', { fk_identregador_delivery: ana, inicio: today, fin: today, ...body }, opts);

  // --- Validaciones
  assert.match((await liquidar({ monto_pedido: 80000, monto_pos: 100000 }, { status: 400 })).error, /máquina POS/);
  assert.match((await liquidar({}, { status: 400 })).error, /Cargá el monto/);
  assert.match((await liquidar({ monto_pedido: 80000, monto_pos: 100000, fk_idmaquina_pos: pos, resultado: 1 }, { status: 409 })).error, /no coincide/);

  // --- Caso 1: POS 100.000, pedido 80.000 → la caja le paga 20.000 (gasto "Pago a delivery" en efectivo)
  const { liquidacion: l1 } = await liquidar({ monto_pedido: 80000, monto_pos: 100000, fk_idmaquina_pos: pos, efectivo_entregado: 0, resultado: 20000 });
  assert.deepEqual([l1.resultado, l1.estado, l1.entregador, l1.maquina_pos, l1.cantidad_pedidos, l1.total_delivery], [20000, 'activo', 'Ana Moto', 'POS Bancard', 2, delivery * 2]);
  const gasto = (await pool.query('SELECT g.total_gasto, g.estado, g.fk_idforma_pago, t.nombre FROM gasto g JOIN gasto_tipo t ON t.idgasto_tipo=g.fk_idgasto_tipo WHERE g.idgasto=$1', [l1.fk_idgasto])).rows[0];
  assert.deepEqual([Number(gasto.total_gasto), gasto.estado, gasto.fk_idforma_pago, gasto.nombre], [20000, 'pagado', cash, 'Pago a delivery']);
  assert.equal(await egresos() - egresosAntes, 20000, 'Sale de la caja');

  // --- Caso 2: POS 80.000 → no se debe nada, sin gasto
  const { liquidacion: l2 } = await liquidar({ fk_identregador_delivery: beto, monto_pedido: 80000, monto_pos: 80000, fk_idmaquina_pos: pos });
  assert.deepEqual([l2.resultado, l2.fk_idgasto], [0, null]);
  // --- Caso 3: POS 50.000 + efectivo 30.000 → no se debe nada
  const { liquidacion: l3 } = await liquidar({ monto_pedido: 80000, monto_pos: 50000, fk_idmaquina_pos: pos, efectivo_entregado: 30000 });
  assert.deepEqual([l3.resultado, l3.fk_idgasto], [0, null]);
  // --- Caso 4: falta plata → el entregador debe, no mueve caja
  const { liquidacion: l4 } = await liquidar({ monto_pedido: 80000, efectivo_entregado: 70000 });
  assert.deepEqual([l4.resultado, l4.fk_idgasto, l4.fk_idmaquina_pos], [-10000, null, null]);
  assert.equal(await egresos() - egresosAntes, 20000, 'Solo el caso 1 mueve la caja');

  data = await call(path);
  assert.equal(data.liquidaciones.length, 4);

  // --- El gasto no se anula desde Gastos (quedaría la liquidación activa)
  assert.match((await post(`/api/gastos/${l1.fk_idgasto}/anular`, { motivo: 'x' }, { status: 409 })).error, /Pagos a delivery general/);

  // --- Anular: el gasto vuelve a la caja; no se anula dos veces
  await post(`/api/pagos-delivery-general/${l1.idpago_delivery_general}/anular`, {}, { status: 400 });
  const { liquidacion: anulada } = await post(`/api/pagos-delivery-general/${l1.idpago_delivery_general}/anular`, { motivo: 'Error de carga' });
  assert.equal(anulada.estado, 'anulado');
  assert.equal((await pool.query('SELECT estado FROM gasto WHERE idgasto=$1', [l1.fk_idgasto])).rows[0].estado, 'anulado');
  const reversal = (await pool.query('SELECT tipo_movimiento FROM caja_item WHERE fk_idgasto=$1 AND es_reversion', [l1.fk_idgasto])).rows;
  assert.deepEqual(reversal.map(r => r.tipo_movimiento), ['ingreso'], 'La plata vuelve a la caja');
  await post(`/api/pagos-delivery-general/${l1.idpago_delivery_general}/anular`, { motivo: 'Otra vez' }, { status: 409 });
  await post(`/api/pagos-delivery-general/${l4.idpago_delivery_general}/anular`, { motivo: 'Sin caja' });

  // --- Pagos a delivery actual no cambia (no marca pedidos como pagados)
  const after = await call('/api/pagos-delivery?inicio=' + today + '&fin=' + today);
  assert.deepEqual(after.resumen, before.resumen);
  assert.equal(after.pagos.length, 0);

  // --- Comprobante
  const ticket = await call(`/api/pagos-delivery-general/${l3.idpago_delivery_general}/ticket.pdf`, { raw: true });
  assert.equal(Buffer.from(await ticket.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
  const ticketAnulado = await call(`/api/pagos-delivery-general/${l1.idpago_delivery_general}/ticket.pdf`, { raw: true });
  assert.equal(Buffer.from(await ticketAnulado.arrayBuffer()).subarray(0, 4).toString(), '%PDF');

  console.log('PASS: pagos a delivery general (totales, 4 casos de liquidación, caja solo si le paga, anulación, permisos, no toca Pagos a delivery).');
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
}
