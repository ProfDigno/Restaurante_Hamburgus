import { Router } from 'express';
import { pool } from '../config/database.js';
import { operation, id } from '../services/pedidos.js';
import { validRange } from '../services/kpi-gastos.js';
import { resumenGeneral, opcionesGeneral, liquidarGeneral, anularGeneral, liquidacionGeneral } from '../services/pagos-delivery-general.js';
import { renderPagoDeliveryGeneralTicket } from '../services/pago-delivery-general-ticket.js';
import { restaurantInfo, sendPdf, ticketRoute } from '../services/ticket-pdf.js';

// Caja y finanzas · Pagos a delivery general: liquidación en bloque por entregador (monto pedido, POS y efectivo).
const router = Router();
const route = fn => async (req, res, next) => { try { res.json(await fn(req)); } catch (error) { if (['P0001', '23514'].includes(error.code)) error.status = 400; next(error); } };

router.get('/opciones', route(() => opcionesGeneral()));
router.get('/', async (req, res, next) => {
  const { inicio, fin } = req.query;
  if (!validRange(inicio, fin)) return res.status(400).json({ error: 'Ingresá un rango de fechas válido' });
  try { res.json(await resumenGeneral(inicio, fin)); } catch (error) { next(error); }
});
router.post('/liquidar', route(req => operation(req, c => liquidarGeneral(c, req.body, req.user))));
router.post('/:id/anular', route(req => operation(req, c => anularGeneral(c, req.params.id, req.body, req.user))));
ticketRoute(router, '/:id/ticket.pdf', async (req, res, next) => {
  try {
    const liquidacion = await liquidacionGeneral(pool, id(req.params.id));
    await sendPdf(res, await renderPagoDeliveryGeneralTicket({ liquidacion, restaurante: await restaurantInfo(pool) }), `pago-delivery-general-${liquidacion.idpago_delivery_general}.pdf`);
  } catch (error) { next(error); }
});
export default router;
