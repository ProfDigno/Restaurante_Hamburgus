// Resumen de la caja abierta por usuario (el que creó el pedido): cobrado en la caja por forma de pago
// y lo que todavía falta cobrar. Un pago de cuenta (mesa cobrada entera, sin pedido) y el saldo de una
// cuenta abierta se reparten entre sus pedidos en proporción a su total.
// Descuentos: los de los pedidos de las cuentas de la caja (cuentasDescuentoSql, mismo criterio que el ticket de
// cierre); el descuento de una cuenta entera se reparte entre sus pedidos como los cobros.

// Cuentas cuyos descuentos corresponden a la caja $1: las cobradas en ella y las que nunca tuvieron cobros (cortesía
// del 100 %, total 0) con pedidos creados mientras la caja estuvo abierta. Una cuenta con saldo no puede quedar sin
// cobrar al cierre, así que cada descuento se cuenta en una sola caja.
export const cuentasDescuentoSql = `
  SELECT pg.fk_idcuenta AS id FROM caja_item i JOIN pago pg ON pg.idpago=i.fk_idpago WHERE i.fk_idcaja_gral=$1
  UNION
  SELECT p.fk_idcuenta FROM pedido p JOIN caja_gral cg ON cg.idcaja_gral=$1
  WHERE p.estado<>'cancelado' AND p.fecha_creado>=cg.fecha_apertura AND (cg.fecha_cierre IS NULL OR p.fecha_creado<cg.fecha_cierre)
    AND NOT EXISTS (SELECT 1 FROM pago pg WHERE pg.fk_idcuenta=p.fk_idcuenta)`;

// Reparte `amount` entre `orders` ([{idpedido, usuario, monto_total}]) proporcional al total; el resto
// del redondeo va al último, así la suma cierra exacta.
function split(amount, orders) {
  if (!orders.length) return [];
  const base = orders.reduce((s, o) => s + Number(o.monto_total), 0);
  let left = amount;
  return orders.map((o, i) => {
    const part = i === orders.length - 1 ? left : base > 0 ? Math.round(amount * Number(o.monto_total) / base) : Math.round(amount / orders.length);
    left -= part;
    return { ...o, monto: part };
  });
}

export async function resumenPorUsuario(client, cajaId) {
  const [movs, pendientes, cuentasPedidos, descuentosPedido, descuentosCuenta] = await Promise.all([
    client.query(`
      SELECT f.idforma_pago, f.nombre AS forma, f.orden, pg.fk_idpedido, pg.fk_idcuenta,
        CASE WHEN i.tipo_movimiento='ingreso' THEN i.monto_pago ELSE -i.monto_pago END AS monto
      FROM caja_item i JOIN pago pg ON pg.idpago=i.fk_idpago JOIN forma_pago f ON f.idforma_pago=i.fk_idforma_pago
      WHERE i.fk_idcaja_gral=$1 AND i.fk_idpago IS NOT NULL`, [cajaId]),
    client.query(`
      SELECT c.idcuenta, c.total - cobrado_neto_cuenta(c.idcuenta) AS saldo
      FROM cuenta c
      WHERE c.estado='abierta' AND EXISTS (SELECT 1 FROM pedido p WHERE p.fk_idcuenta=c.idcuenta AND p.estado<>'cancelado')
        AND c.total - cobrado_neto_cuenta(c.idcuenta) > 0`),
    client.query(`
      SELECT p.idpedido, p.fk_idcuenta, p.monto_total, p.monto_delivery, p.creado_por AS usuario
      FROM pedido p WHERE p.estado<>'cancelado' AND p.fk_idcuenta IN (
        SELECT pg.fk_idcuenta FROM caja_item i JOIN pago pg ON pg.idpago=i.fk_idpago WHERE i.fk_idcaja_gral=$1
        UNION SELECT c.idcuenta FROM cuenta c WHERE c.estado='abierta')
      ORDER BY p.idpedido`, [cajaId]),
    client.query(`
      SELECT p.idpedido, p.fk_idcuenta, p.monto_total, p.monto_descuento, p.creado_por AS usuario
      FROM pedido p WHERE p.estado<>'cancelado' AND p.fk_idcuenta IN (${cuentasDescuentoSql}) ORDER BY p.idpedido`, [cajaId]),
    client.query(`
      SELECT c.idcuenta, c.monto_descuento FROM cuenta c WHERE c.monto_descuento > 0 AND c.idcuenta IN (${cuentasDescuentoSql})`, [cajaId])
  ]);

  const byAccount = new Map(), byOrder = new Map();
  for (const o of cuentasPedidos.rows) {
    byOrder.set(o.idpedido, o);
    if (!byAccount.has(o.fk_idcuenta)) byAccount.set(o.fk_idcuenta, []);
    byAccount.get(o.fk_idcuenta).push(o);
  }
  const rows = new Map(), formas = new Map();
  const row = login => {
    if (!rows.has(login)) rows.set(login, { usuario: login, formas: {}, delivery_formas: {}, total_cobrado: 0, delivery: 0, pedidos: new Set(), pendiente: 0, pedidos_pendientes: new Set(), descuento: 0, pedidos_descuento: new Set() });
    return rows.get(login);
  };

  for (const m of movs.rows) {
    const monto = Number(m.monto);
    if (!monto) continue;
    formas.set(m.forma, Number(m.orden));
    const order = m.fk_idpedido ? byOrder.get(m.fk_idpedido) : null;
    const parts = order ? [{ ...order, monto }] : split(monto, byAccount.get(m.fk_idcuenta) || []);
    if (!parts.length) parts.push({ idpedido: null, usuario: 'SIN PEDIDO', monto });
    for (const p of parts) {
      const r = row(p.usuario);
      r.formas[m.forma] = (r.formas[m.forma] || 0) + p.monto;
      r.total_cobrado += p.monto;
      // Parte del cobro que corresponde al delivery del pedido (proporcional a su total).
      const total = Number(p.monto_total || 0), delivery = Number(p.monto_delivery || 0);
      const parteDelivery = total > 0 && delivery > 0 ? Math.round(p.monto * Math.min(delivery, total) / total) : 0;
      if (parteDelivery) {
        r.delivery_formas[m.forma] = (r.delivery_formas[m.forma] || 0) + parteDelivery;
        r.delivery += parteDelivery;
      }
      if (p.idpedido) r.pedidos.add(p.idpedido);
    }
  }
  const pedidosDescuento = new Map();
  for (const o of descuentosPedido.rows) {
    if (!pedidosDescuento.has(o.fk_idcuenta)) pedidosDescuento.set(o.fk_idcuenta, []);
    pedidosDescuento.get(o.fk_idcuenta).push(o);
    const monto = Number(o.monto_descuento || 0);
    if (!monto) continue;
    const r = row(o.usuario);
    r.descuento += monto;
    r.pedidos_descuento.add(o.idpedido);
  }
  for (const c of descuentosCuenta.rows) {
    for (const p of split(Number(c.monto_descuento), pedidosDescuento.get(c.idcuenta) || [])) {
      if (!p.monto) continue;
      const r = row(p.usuario);
      r.descuento += p.monto;
      r.pedidos_descuento.add(p.idpedido);
    }
  }
  for (const a of pendientes.rows) {
    for (const p of split(Number(a.saldo), byAccount.get(a.idcuenta) || [])) {
      if (!p.monto) continue;
      const r = row(p.usuario);
      r.pendiente += p.monto;
      r.pedidos_pendientes.add(p.idpedido);
    }
  }

  const logins = [...rows.keys()];
  const names = new Map((await client.query('SELECT login, nombre FROM usuario WHERE login = ANY($1)', [logins])).rows.map(u => [u.login, u.nombre]));
  const formasOrden = [...formas].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([nombre]) => nombre);
  const filas = [...rows.values()].map(r => ({ usuario: r.usuario, nombre: names.get(r.usuario) || r.usuario, formas: r.formas, total_cobrado: r.total_cobrado,
    delivery_formas: r.delivery_formas, delivery: r.delivery,
    pedidos: r.pedidos.size, pendiente: r.pendiente, pedidos_pendientes: r.pedidos_pendientes.size,
    descuento: r.descuento, pedidos_descuento: r.pedidos_descuento.size }))
    .sort((a, b) => b.total_cobrado - a.total_cobrado || b.pendiente - a.pendiente || a.nombre.localeCompare(b.nombre));
  const totales = { formas: {}, delivery_formas: {}, total_cobrado: 0, delivery: 0, pedidos: 0, pendiente: 0, pedidos_pendientes: 0, descuento: 0, pedidos_descuento: 0 };
  for (const f of filas) {
    for (const [k, v] of Object.entries(f.formas)) totales.formas[k] = (totales.formas[k] || 0) + v;
    for (const [k, v] of Object.entries(f.delivery_formas)) totales.delivery_formas[k] = (totales.delivery_formas[k] || 0) + v;
    totales.total_cobrado += f.total_cobrado; totales.delivery += f.delivery; totales.pedidos += f.pedidos; totales.pendiente += f.pendiente; totales.pedidos_pendientes += f.pedidos_pendientes;
    totales.descuento += f.descuento; totales.pedidos_descuento += f.pedidos_descuento;
  }
  return { formas: formasOrden, filas, totales };
}
