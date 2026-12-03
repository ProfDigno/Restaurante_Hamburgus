import { forwardRef } from 'react';
import { useOperationFeedback } from './OperationFeedback.jsx';
import { destinoTickets, esperarTerminal, imprimirEnAgente, imprimirPedidoEnAgente, nombreDocumento, pedidoDelTicket, puedeImprimirDirecto, terminalActual, urlConTerminal, useTerminal } from './terminal.js';

// Botón/enlace de ticket: si esta PC tiene el agente de impresión, manda el ticket directo
// a la impresora asignada (o, sin asignar, a la predeterminada del agente o de Windows); si no, abre el PDF en otra pestaña (con el papel de esta PC).
// El ticket de pedido lleva detrás la comanda, si está activada: con agente como otro trabajo (corta entre los dos),
// en el navegador como segunda página.
// Acepta ref para poder dejarle el foco (por ejemplo, IMPRIMIR por defecto en el aviso de pedido cobrado).
const TicketLink = forwardRef(function TicketLink({ href, onClick, children, ...props }, ref) {
  const feedback = useOperationFeedback();
  useTerminal(); // vuelve a dibujar el enlace cuando aparece el agente
  const pedidoId = pedidoDelTicket(href);
  const url = urlConTerminal(pedidoId ? `${href}?impresion=1` : href);

  const click = async event => {
    onClick?.(event);
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey) return;
    // Búsqueda del agente sin terminar: se espera (hasta 2 s) y recién ahí se decide entre impresora y PDF.
    if (!terminalActual().listo) {
      event.preventDefault();
      await esperarTerminal();
      if (!puedeImprimirDirecto()) { window.open(url, '_blank', 'noopener'); return; }
    } else if (!puedeImprimirDirecto()) return;
    event.preventDefault();
    const impresora = destinoTickets();
    const id = feedback.begin(`Enviando a ${impresora}…`);
    const envio = pedidoId ? imprimirPedidoEnAgente(pedidoId) : imprimirEnAgente(href, nombreDocumento(href));
    envio
      .then(enviados => feedback.succeed(id, enviados.length > 1 ? `Pedido y comanda enviados a ${impresora}.` : `Ticket enviado a ${impresora}.`))
      .catch(cause => {
        // Ya salió el pedido: se ofrece imprimir solo lo que falta, para no repetirlo.
        if (cause.enviados) feedback.fail(id, `El pedido ya se envió, pero la comanda no: ${cause.message}`, { printUrl: cause.pendiente.url, printLabel: 'IMPRIMIR SOLO COMANDA' });
        else feedback.fail(id, `${cause.message} Podés abrir el PDF con Ctrl+clic en Imprimir.`);
      });
  };

  return <a ref={ref} href={url} target="_blank" rel="noopener noreferrer" onClick={click} {...props}>{children}</a>;
});

export default TicketLink;
