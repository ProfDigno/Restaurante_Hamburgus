import { useEffect, useState } from 'react';
import { api } from './pedidos-api.js';

// Terminal = la PC donde se usa el sistema. La detecta el agente de impresión instalado en esa PC
// (http://127.0.0.1:9123), que informa el nombre de Windows y sus impresoras; el servidor devuelve
// la impresora, el papel (58/80 mm) y los saltos asignados a esa PC.
export const AGENTE_URL = 'http://127.0.0.1:9123';

let estado = { listo: false, agente: null, terminal: null };
let detectando = null;
let reintento = null;
// Si el agente no respondía (todavía no arrancó, se cerró un momento), se vuelve a buscar cada 15 s
// y al volver a la pestaña, sin tener que recargar la página.
const REINTENTO_MS = 15000;
const reintentarSinAgente = () => { if (estado.listo && !estado.agente) detectarTerminal(true); };
if (typeof window !== 'undefined') window.addEventListener('focus', reintentarSinAgente);
const oyentes = new Set();
const avisar = () => oyentes.forEach(fn => fn(estado));

async function consultarAgente() {
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), 2000);
  try {
    const r = await fetch(`${AGENTE_URL}/estado`, { signal: control.signal });
    const data = await r.json();
    return r.ok && data.agente === 'restaurante-web' ? data : null;
  } catch { return null; } finally { clearTimeout(timer); }
}

export function detectarTerminal(forzar = false) {
  if (detectando && !forzar) return detectando;
  detectando = (async () => {
    const agente = await consultarAgente();
    let terminal = null;
    if (agente) {
      terminal = await api('/api/terminales/registrar', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ equipo: agente.equipo, impresoras: agente.impresoras, version: agente.version }) }).catch(() => null);
    }
    estado = { listo: true, agente, terminal };
    avisar();
    clearTimeout(reintento);
    if (!agente) reintento = setTimeout(reintentarSinAgente, REINTENTO_MS);
    return estado;
  })();
  return detectando;
}

export function useTerminal() {
  const [valor, setValor] = useState(estado);
  useEffect(() => {
    oyentes.add(setValor);
    if (!detectando) detectarTerminal();
    return () => oyentes.delete(setValor);
  }, []);
  return valor;
}

export const terminalActual = () => estado;

// Espera a que termine la búsqueda del agente (la arranca si nadie la había pedido en esta ventana).
export async function esperarTerminal() {
  if (!estado.listo) await detectarTerminal();
  return estado;
}

// Agrega ?terminal=ID para que el servidor arme el ticket con el papel de esta PC.
export function urlConTerminal(url) {
  const id = estado.terminal?.activo ? estado.terminal.idterminal : null;
  if (!id) return url;
  return `${url}${url.includes('?') ? '&' : '?'}terminal=${id}`;
}

// La impresión directa corre si el agente responde y la terminal no está desactivada (igual que la prueba de impresión).
// Sin impresora asignada en Terminales, el agente usa la suya por defecto o la predeterminada de Windows,
// salvo que esa sea una impresora "a archivo": ahí se abre el PDF en el navegador, como antes.
export const puedeImprimirDirecto = () => Boolean(estado.agente && estado.terminal?.activo !== false && !destinoEsArchivo());

// Impresora de tickets asignada a esta PC en Terminales ('' si no tiene: decide el agente).
export const impresoraTickets = () => (estado.terminal?.activo && estado.terminal?.nombre_impresora) || '';

// Nombre de la impresora a la que llega el ticket, para los avisos.
export function destinoTickets() {
  return impresoraTickets() || estado.agente?.impresoraPorDefecto || estado.agente?.predeterminadaWindows || 'la impresora predeterminada';
}

// La impresora que se usaría sin asignación es la predeterminada de Windows y es una impresora "a archivo" (PDF/XPS/OneNote):
// el ticket terminaría como archivo y no en papel.
export function destinoEsArchivo() {
  if (impresoraTickets() || estado.agente?.impresoraPorDefecto) return false;
  return /pdf|xps|onenote|fax/i.test(estado.agente?.predeterminadaWindows || '');
}

async function bajarPdf(url) {
  const pdf = await fetch(urlConTerminal(url));
  if (!pdf.ok) {
    let mensaje = 'No se pudo generar el ticket';
    try { mensaje = (await pdf.json()).error || mensaje; } catch { /* respuesta sin JSON */ }
    throw new Error(mensaje);
  }
  return pdf.blob();
}

async function encolarEnAgente(pdf, documento, impresora) {
  const params = new URLSearchParams({ documento: documento || 'Ticket' });
  if (impresora) params.set('impresora', impresora);
  let r;
  try {
    r = await fetch(`${AGENTE_URL}/imprimir?${params}`, { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdf });
  } catch {
    throw new Error('El agente de impresión de esta PC no responde. Revisá que esté abierto (ícono junto al reloj).');
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'El agente no pudo recibir el ticket');
  return data;
}

// Baja el PDF del servidor y lo deja en la cola del agente. Devuelve el trabajo creado.
export async function imprimirEnAgente(url, documento, impresora = impresoraTickets()) {
  return encolarEnAgente(await bajarPdf(url), documento, impresora);
}

// Número de pedido si la URL es la de su ticket; null para los demás tickets.
export const pedidoDelTicket = url => /^\/api\/pedidos\/(\d+)\/ticket\.pdf$/.exec(url)?.[1] ?? null;

// Pedido y comanda: un trabajo por ticket, en orden, para que la impresora corte entre los dos.
// Se bajan todos antes de mandar el primero. Devuelve los documentos enviados; si falla uno del medio,
// el error dice cuáles salieron (enviados) y cuál falta (pendiente).
export async function imprimirPedidoEnAgente(id, impresora = impresoraTickets()) {
  const ticket = `/api/pedidos/${id}/ticket.pdf`;
  let documentos = [{ url: ticket, nombre: nombreDocumento(ticket) }];
  const respuesta = await fetch(urlConTerminal(`/api/pedidos/${id}/impresion`));
  // Un servidor sin reiniciar no tiene esta ruta y responde la página: se imprime solo el pedido.
  if (respuesta.headers.get('content-type')?.includes('application/json')) {
    const data = await respuesta.json();
    if (!respuesta.ok) throw new Error(data.error || 'No se pudo preparar la impresión');
    documentos = data.documentos;
  }
  const pdfs = await Promise.all(documentos.map(documento => bajarPdf(documento.url)));
  for (let i = 0; i < documentos.length; i += 1) {
    try {
      await encolarEnAgente(pdfs[i], documentos[i].nombre, impresora);
    } catch (cause) {
      if (i > 0) Object.assign(cause, { enviados: documentos.slice(0, i), pendiente: documentos[i] });
      throw cause;
    }
  }
  return documentos;
}

// Nombre legible del documento a partir de la URL del ticket ("/api/pedidos/5/ticket.pdf" → "Pedido #5").
export function nombreDocumento(url) {
  const tipos = { pedidos: 'Pedido', cajas: 'Cierre de caja', gastos: 'Gasto', compras: 'Compra', vales: 'Vale', 'pagos-delivery': 'Pago a delivery', 'pagos-delivery-general': 'Pago a delivery general' };
  const m = /\/api\/([^/]+)\/(?:(?:historial|cuentas)\/)?(\d+)\//.exec(url);
  if (!m) return 'Ticket';
  if (url.includes('/comanda.pdf')) return `Comanda #${m[2]}`;
  return m[1] === 'mesas' ? `Cuenta de mesa #${m[2]}` : `${tipos[m[1]] || 'Ticket'} #${m[2]}`;
}

// Factura pre-impresa: va a la impresora de factura de esta PC (la segunda impresora de Terminales).
export const impresoraFactura = () => (estado.agente && estado.terminal?.activo && estado.terminal?.impresora_factura) || null;

// Manda la hoja con el triplicado a la impresora de factura; sin agente o sin impresora asignada abre el PDF.
// Devuelve el nombre de la impresora usada, o null si se abrió en el navegador.
export async function imprimirFactura(idfactura, documento = `Factura #${idfactura}`) {
  const url = `/api/facturas/${idfactura}/preimpresa.pdf`;
  const impresora = impresoraFactura();
  if (!impresora) {
    window.open(url, '_blank', 'noopener');
    return null;
  }
  await encolarEnAgente(await bajarPdf(url), documento, impresora);
  return impresora;
}
