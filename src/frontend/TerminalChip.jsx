import { AGENTE_URL, destinoTickets, impresoraTickets, puedeImprimirDirecto, useTerminal } from './terminal.js';

// Indicador en el encabezado: en qué PC se está usando el sistema y a qué impresora salen los tickets.
export default function TerminalChip() {
  const { listo, agente, terminal } = useTerminal();
  if (!listo) return null;
  if (!agente) return <span className="terminal-chip is-off" title="Sin agente de impresión: los tickets se abren en el navegador">🖨 Navegador</span>;
  const asignada = impresoraTickets();
  const directo = puedeImprimirDirecto();
  const destino = directo ? (asignada || `${destinoTickets()} (predeterminada)`) : null;
  const motivo = terminal?.activo === false ? 'terminal desactivada: los tickets se abren en el navegador'
    : 'sin impresora asignada y la predeterminada de Windows es a archivo: los tickets se abren en el navegador';
  const titulo = `PC ${agente.equipo}${destino ? ` · imprime en ${destino}${asignada ? ` (${terminal.tamano_ticket} mm)` : ' · asignala en Configuración → Impresora'}` : ` · ${motivo}`}${agente.cola?.errores ? ` · ${agente.cola.errores} tickets con error en la cola` : ''}`;
  return <a className={`terminal-chip${asignada ? '' : ' is-warn'}`} href={`${AGENTE_URL}/`} target="_blank" rel="noopener noreferrer" title={titulo}>
    🖨 {terminal?.nombre || agente.equipo}{destino ? ` · ${destino}` : ' · Navegador'}
  </a>;
}
