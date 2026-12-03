import { writer, renderTicket, money, dateTime, muted, danger } from './ticket-pdf.js';

// Comprobante de Pagos a delivery general (58 u 80 mm): monto pedido, POS, efectivo y lo que resulta, con la firma del entregador.
const isoText = iso => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '—';

function layout(doc, { liquidacion: l, restaurante }, printedAt) {
  const { text, pair, rule, header, signature, end } = writer(doc);
  header(restaurante);
  text('PAGO A DELIVERY GENERAL', { size: 13, bold: true, align: 'center', gap: 1 });
  text(`LIQUIDACIÓN #${l.idpago_delivery_general} · COMPROBANTE NO FISCAL`, { size: 7, align: 'center', color: muted, gap: 6 });
  if (l.estado === 'anulado') text('*** ANULADO ***', { size: 13, bold: true, align: 'center', color: danger, gap: 4 });

  rule();
  pair('Fecha', dateTime(l.fecha_creado));
  pair('Entregador', l.entregador || '—');
  if (l.entregador_telefono) pair('Teléfono', l.entregador_telefono);
  pair('Período', l.fecha_desde === l.fecha_hasta ? isoText(l.fecha_desde) : `${isoText(l.fecha_desde)} al ${isoText(l.fecha_hasta)}`);
  pair('Pedidos en el sistema', String(l.cantidad_pedidos));
  pair('Delivery del período', money(l.total_delivery));

  rule();
  pair('Monto pedido (sin delivery)', money(l.monto_pedido));
  pair(`POS ${l.maquina_pos || ''}`.trim(), money(l.monto_pos));
  pair('Efectivo entregado', money(l.efectivo_entregado));
  rule();
  if (l.resultado > 0) pair('LA CAJA LE PAGA', money(l.resultado), { bold: true });
  else if (l.resultado < 0) pair('EL ENTREGADOR DEBE', money(-l.resultado), { bold: true });
  else pair('RESULTADO', 'No se debe nada', { bold: true });

  rule();
  pair('Registrado por', l.creado_por || '—');
  if (l.estado === 'anulado') {
    pair('Anulado por', l.anulado_por || '—');
    pair('Anulado', dateTime(l.fecha_anulado));
    if (l.motivo_anulado) text(`Motivo: ${l.motivo_anulado}`, { size: 8, color: muted, gap: 3 });
  }
  pair('Impreso', dateTime(printedAt));
  signature(`Conforme · ${l.entregador || ''}`);
  return end();
}

export function renderPagoDeliveryGeneralTicket(data, printedAt = new Date()) {
  return renderTicket(layout, data, `Pago a delivery general #${data.liquidacion.idpago_delivery_general}`, printedAt);
}
