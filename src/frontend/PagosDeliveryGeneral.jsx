import { useEffect, useMemo, useState } from 'react';
import TopbarSlot from './TopbarSlot.jsx';
import { api, mutate } from './pedidos-api.js';
import { formatInteger, formatMoney } from './formatters.js';
import FormaPagoBotones from './FormaPagoBotones.jsx';
import MoneyInput from './MoneyInput.jsx';
import TicketLink from './TicketLink.jsx';
import { PrinterIcon } from './ActionIcons.jsx';
import { useOperationFeedback } from './OperationFeedback.jsx';
import './pedidos.css';
import './kpi-pedidos.css';
import './kpi-gastos.css';
import './pagos-delivery.css';
import './pagos-delivery-general.css';

// Caja y finanzas · Pagos a delivery general: liquidación en bloque de cada entregador (independiente de Pagos a delivery).
// El entregador paga a la caja solo los pedidos (sin delivery); el delivery es su ganancia.
// Resultado = POS + efectivo entregado − monto pedido: si es positivo, su ganancia quedó en el POS y la caja se la paga.
const dateOnly = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const initialRange = () => { const hoy = dateOnly(new Date()); return { inicio: hoy, fin: hoy }; };
const dayText = iso => iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}` : '—';
const ticketUrl = id => `/api/pagos-delivery-general/${id}/ticket.pdf`;
const emptyForm = { entregador: '', monto_pedido: '', maquina: '', monto_pos: '', efectivo: '' };
const amount = value => Number(value || 0);
const moneyValue = value => value === '' || value === null || value === undefined ? '' : String(value);
const resultText = r => r > 0 ? `La caja le paga ${formatMoney(r)}` : r < 0 ? `El entregador debe ${formatMoney(-r)}` : 'No se debe nada';

export default function PagosDeliveryGeneral() {
  const feedback = useOperationFeedback();
  const [range, setRange] = useState(initialRange), [applied, setApplied] = useState(initialRange);
  const [data, setData] = useState(null), [options, setOptions] = useState({ entregadores: [], maquinas_pos: [], caja_abierta: true });
  const [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [form, setForm] = useState(emptyForm);
  const [cancel, setCancel] = useState(null), [reason, setReason] = useState('');

  const loadOptions = async () => { const opts = await api('/api/pagos-delivery-general/opciones'); setOptions(opts); return opts; };
  const load = async (filters = applied) => {
    setLoading(true);
    try { setData(await api(`/api/pagos-delivery-general?${new URLSearchParams(filters)}`)); setError(''); } catch (e) { setError(e.message); } finally { setLoading(false); }
  };
  useEffect(() => { loadOptions().catch(e => setError(e.message)); }, []);
  useEffect(() => { load(applied); }, [applied]);
  const submit = event => { event.preventDefault(); if (!range.inicio || !range.fin || range.inicio > range.fin) return setError('Ingresá un rango de fechas válido'); setForm(emptyForm); setApplied({ ...range }); };

  // Entregadores para elegir: los activos más los que tienen pedidos en el período, con sus totales.
  const couriers = useMemo(() => {
    const byId = new Map(options.entregadores.map(e => [e.id, { id: e.id, nombre: e.nombre, pedidos: 0, ventas: 0, delivery: 0, pedido: 0 }]));
    for (const e of data?.entregadores || []) byId.set(e.id, e);
    return [...byId.values()].sort((a, b) => b.pedidos - a.pedidos || a.nombre.localeCompare(b.nombre));
  }, [options, data]);
  const liquidados = useMemo(() => new Set((data?.liquidaciones || []).filter(l => l.estado === 'activo').map(l => l.fk_identregador_delivery)), [data]);
  const selected = couriers.find(e => String(e.id) === form.entregador) || null;

  const resultado = amount(form.monto_pos) + amount(form.efectivo) - amount(form.monto_pedido);
  const faltaMaquina = amount(form.monto_pos) > 0 && !form.maquina;
  const vacio = !amount(form.monto_pedido) && !amount(form.monto_pos) && !amount(form.efectivo);
  const faltaCaja = resultado > 0 && !options.caja_abierta;
  const canSave = !busy && selected && !vacio && !faltaMaquina && !faltaCaja;

  const pickCourier = value => {
    const courier = couriers.find(e => String(e.id) === value);
    // Sugerido: sus pedidos del período sin el delivery (editable).
    setForm(current => ({ ...current, entregador: value, monto_pedido: courier && courier.pedido ? String(courier.pedido) : '',
      maquina: current.maquina || (options.maquinas_pos.length === 1 ? String(options.maquinas_pos[0].idmaquina_pos) : '') }));
  };

  const run = async (message, fn) => {
    if (busy) return;
    const feedbackId = feedback.begin(message);
    setBusy(true); setError('');
    try {
      const [done, extra] = await fn();
      await Promise.all([load(), loadOptions()]);
      feedback.succeed(feedbackId, done, extra);
    } catch (e) { setError(e.message); feedback.fail(feedbackId, e.message); } finally { setBusy(false); }
  };

  const save = event => {
    event.preventDefault();
    if (!canSave) return;
    run('Guardando la liquidación…', async () => {
      const { liquidacion: l } = await mutate('/api/pagos-delivery-general/liquidar', {
        fk_identregador_delivery: form.entregador, inicio: applied.inicio, fin: applied.fin,
        monto_pedido: amount(form.monto_pedido), monto_pos: amount(form.monto_pos), efectivo_entregado: amount(form.efectivo),
        ...(amount(form.monto_pos) > 0 ? { fk_idmaquina_pos: form.maquina } : {}), resultado
      });
      setForm(current => ({ ...emptyForm, maquina: current.maquina }));
      const caja = l.resultado > 0 ? ', descontado de la caja' : '';
      return [`Liquidación #${l.idpago_delivery_general} · ${l.entregador}: ${resultText(l.resultado)}${caja}. ¿Imprimir el comprobante para que firme?`,
        { printUrl: ticketUrl(l.idpago_delivery_general), timeoutMs: 10000 }];
    });
  };
  const annul = event => {
    event.preventDefault();
    run('Anulando la liquidación…', async () => {
      await mutate(`/api/pagos-delivery-general/${cancel.idpago_delivery_general}/anular`, { motivo: reason });
      const vuelve = cancel.resultado > 0;
      setCancel(null); setReason('');
      return [vuelve ? 'Liquidación anulada: la plata volvió a la caja.' : 'Liquidación anulada.', {}];
    });
  };

  const s = data?.resumen;
  const activas = (data?.liquidaciones || []).filter(l => l.estado === 'activo');
  const sum = key => activas.reduce((acc, l) => acc + l[key], 0);
  const totalPagado = activas.reduce((acc, l) => acc + Math.max(0, l.resultado), 0);
  const totalDebe = activas.reduce((acc, l) => acc + Math.max(0, -l.resultado), 0);

  return <div className="kpi-page delivery-pay-page delivery-general-page">
    <TopbarSlot><form className="kpi-filters" onSubmit={submit}>
      <label>Desde<input type="date" required value={range.inicio} onChange={e => setRange({ ...range, inicio: e.target.value })} /></label>
      <label>Hasta<input type="date" required value={range.fin} onChange={e => setRange({ ...range, fin: e.target.value })} /></label>
      <button className="primary" disabled={loading}>Aplicar</button>
    </form></TopbarSlot>
    {error && !cancel && <div className="alert error" role="alert">{error}</div>}
    {!options.caja_abierta && <div className="alert delivery-warning" role="status">No hay una caja abierta: para pagarle a un entregador (o anular un pago) abrila en Caja general.</div>}
    {loading && !data && <div className="empty-state"><div className="loader" />Cargando…</div>}
    {data && <>
      <div className="kpi-summary expense-kpi-summary">
        <div><span>Total ventas delivery</span><strong>{formatMoney(s.ventas)}</strong><small>{formatInteger(s.pedidos)} pedidos del {dayText(applied.inicio)} al {dayText(applied.fin)}</small></div>
        <div><span>Total solo delivery</span><strong>{formatMoney(s.delivery)}</strong><small>Ganancia de los entregadores</small></div>
        <div><span>Pedidos sin delivery</span><strong>{formatMoney(s.pedido)}</strong><small>Lo que corresponde a la caja</small></div>
        <div className={s.sin_entregador ? 'delivery-due' : ''}><span>Sin entregador</span><strong>{formatInteger(s.sin_entregador)}</strong><small>pedidos sin asignar</small></div>
      </div>

      <article className="kpi-panel delivery-general-form-panel">
        <div className="kpi-panel-heading"><div><h3>Liquidar entregador</h3><p>El entregador paga solo los pedidos (sin delivery); lo que le queda es su ganancia. Si cobró de más por POS, la caja le paga la diferencia en efectivo.</p></div></div>
        <form className="delivery-general-form" onSubmit={save}>
          <div className="delivery-general-field">
            <span className="field-label">Entregador</span>
            {!couriers.length ? <p className="muted">No hay entregadores activos.</p>
              : <FormaPagoBotones forms={couriers.map(e => ({ idforma_pago: e.id, nombre: `${e.nombre}${liquidados.has(e.id) ? ' ✓' : ''}` }))} disabled={busy} value={form.entregador} onChange={pickCourier} />}
            {selected && <p className="delivery-general-courier">
              <span>{formatInteger(selected.pedidos)} pedidos</span>
              <span>Ventas <strong>{formatMoney(selected.ventas)}</strong></span>
              <span>Delivery <strong>{formatMoney(selected.delivery)}</strong></span>
              <span>Pedidos sin delivery <strong>{formatMoney(selected.pedido)}</strong></span>
            </p>}
            {selected && liquidados.has(selected.id) && <p className="form-hint danger">Este entregador ya tiene una liquidación activa en el período.</p>}
          </div>

          <div className="delivery-general-amounts">
            <label>Monto pedido (sin delivery)<MoneyInput min={0} value={form.monto_pedido} disabled={busy || !selected} onValueChange={value => setForm({ ...form, monto_pedido: moneyValue(value) })} aria-label="Monto pedido sin delivery" /></label>
            <label>Monto POS<MoneyInput min={0} value={form.monto_pos} disabled={busy || !selected} onValueChange={value => setForm({ ...form, monto_pos: moneyValue(value) })} aria-label="Monto cobrado por POS" /></label>
            <label>Efectivo que entrega a la caja<MoneyInput min={0} value={form.efectivo} disabled={busy || !selected} onValueChange={value => setForm({ ...form, efectivo: moneyValue(value) })} aria-label="Efectivo entregado" /></label>
          </div>
          {amount(form.monto_pos) > 0 && <div className="delivery-general-field">
            <span className="field-label">Máquina POS</span>
            {!options.maquinas_pos.length ? <div className="alert error">No hay máquinas POS activas: cargalas en Caja y finanzas · Máquinas POS.</div>
              : <FormaPagoBotones forms={options.maquinas_pos.map(m => ({ idforma_pago: m.idmaquina_pos, nombre: m.nombre }))} disabled={busy} value={form.maquina} onChange={value => setForm({ ...form, maquina: value })} />}
          </div>}

          <div className="rendicion-summary delivery-general-summary">
            <span>POS <strong>{formatMoney(amount(form.monto_pos))}</strong></span>
            <span>Efectivo <strong>+ {formatMoney(amount(form.efectivo))}</strong></span>
            <span>Monto pedido <strong>− {formatMoney(amount(form.monto_pedido))}</strong></span>
            <span className={`rendicion-neto${resultado > 0 ? ' is-pay' : resultado < 0 ? ' is-owes' : ''}`}>{resultado > 0 ? 'La caja le paga al entregador' : resultado < 0 ? 'El entregador debe' : 'No se debe nada'} <strong>{formatMoney(Math.abs(resultado))}</strong></span>
          </div>
          {faltaMaquina && <p className="form-hint danger">Elegí la máquina POS.</p>}
          {faltaCaja && <p className="form-hint danger">Abrí una caja para poder pagarle al entregador.</p>}
          <div className="modal-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => setForm(current => ({ ...emptyForm, maquina: current.maquina }))}>Limpiar</button>
            <button className="primary" disabled={!canSave}>{busy ? 'Guardando…' : 'Agregar liquidación'}</button>
          </div>
        </form>
      </article>

      <article className="kpi-panel">
        <div className="kpi-panel-heading"><div><h3>Liquidaciones del período ({activas.length})</h3><p>Una por entregador. Si la caja le pagó, salió como gasto "Pago a delivery"; al anular, vuelve a la caja.</p></div></div>
        <div className="catalog-table-wrap delivery-table-wrap"><table className="catalog-table"><thead><tr><th>Liquidación</th><th>Entregador</th><th className="numeric-cell">Monto pedido</th><th className="numeric-cell">POS</th><th className="numeric-cell">Efectivo</th><th className="numeric-cell">Resultado</th><th>Estado</th><th>Acciones</th></tr></thead>
          <tbody>{!data.liquidaciones.length ? <tr><td colSpan="8" className="table-empty">Sin liquidaciones en el período</td></tr> : data.liquidaciones.map(l => <tr key={l.idpago_delivery_general} className={l.estado === 'anulado' ? 'inactive-row' : ''}>
            <td><strong>#{l.idpago_delivery_general}</strong><small>{dayText(l.fecha)} {l.fecha.slice(11)} · {l.creado_por}</small></td>
            <td>{l.entregador}<small>{formatInteger(l.cantidad_pedidos)} pedidos · delivery {formatMoney(l.total_delivery)}</small></td>
            <td className="numeric-cell">{formatMoney(l.monto_pedido)}</td>
            <td className="numeric-cell">{formatMoney(l.monto_pos)}{l.maquina_pos && <small>{l.maquina_pos}</small>}</td>
            <td className="numeric-cell">{formatMoney(l.efectivo_entregado)}</td>
            <td className="numeric-cell"><strong className={l.resultado > 0 ? 'delivery-due-text' : l.resultado < 0 ? 'delivery-general-owes' : ''}>{formatMoney(Math.abs(l.resultado))}</strong><small>{l.resultado > 0 ? 'Le pagó la caja' : l.resultado < 0 ? 'Debe el entregador' : 'Sin diferencia'}</small></td>
            <td>{l.estado === 'anulado' ? 'Anulado' : 'Activo'}{l.motivo_anulado && <small>Motivo: {l.motivo_anulado}</small>}</td>
            <td><div className="order-list-actions"><TicketLink className="edit-button ticket-link order-action-icon" href={ticketUrl(l.idpago_delivery_general)} aria-label={`Imprimir comprobante de la liquidación #${l.idpago_delivery_general}`} title="Imprimir comprobante"><PrinterIcon /></TicketLink>{l.estado !== 'anulado' && <button className="edit-button" disabled={busy || (l.resultado > 0 && !options.caja_abierta)} onClick={() => { setError(''); setReason(''); setCancel(l); }}>Anular</button>}</div></td>
          </tr>)}</tbody>
          {activas.length > 0 && <tfoot><tr className="delivery-general-total">
            <td colSpan="2"><strong>Total activas</strong></td>
            <td className="numeric-cell"><strong>{formatMoney(sum('monto_pedido'))}</strong></td>
            <td className="numeric-cell"><strong>{formatMoney(sum('monto_pos'))}</strong></td>
            <td className="numeric-cell"><strong>{formatMoney(sum('efectivo_entregado'))}</strong></td>
            <td className="numeric-cell"><strong>{formatMoney(totalPagado)}</strong><small>pagado por la caja{totalDebe ? ` · deben ${formatMoney(totalDebe)}` : ''}</small></td>
            <td colSpan="2" />
          </tr></tfoot>}
        </table></div>
      </article>
      <p className="kpi-footnote">Este apartado es independiente de "Pagos a delivery": no marca pedidos como pagados ni cambia la Rendición del turno.</p>
    </>}

    {cancel && <div className="modal-backdrop"><div className="modal" role="dialog" aria-modal="true" aria-label="Anular liquidación"><div className="modal-head"><h2>Anular liquidación #{cancel.idpago_delivery_general}</h2><button className="modal-close" disabled={busy} onClick={() => setCancel(null)}>×</button></div>
      <form className="modal-form" onSubmit={annul}><p className="muted">{cancel.entregador} · {resultText(cancel.resultado)}.{cancel.resultado > 0 ? ' La plata vuelve a la caja abierta.' : ''}</p>
        <label>Motivo<textarea required autoFocus maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
        {error && <div className="alert error" role="alert">{error}</div>}
        <div className="modal-actions"><button type="button" className="secondary" disabled={busy} onClick={() => setCancel(null)}>Cancelar</button><button className="primary danger" disabled={busy}>{busy ? 'Anulando…' : 'Anular liquidación'}</button></div>
      </form></div></div>}
  </div>;
}
