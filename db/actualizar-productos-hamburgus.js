import 'dotenv/config';
import pg from 'pg';

// Reemplaza el catálogo de productos del sistema nuevo por el de un backup del sistema anterior
// (SisDaoSamu3, p. ej. bdhamburgusB_2026-11-27.backup restaurado como bdhamburgus_origen_b), junto con
// la lista de ingredientes (AGREGAR/QUITAR) y la de insumos de cada producto.
//
// - producto_menu queda igual al origen, con sus mismos ID.
// - Los pedidos ya cargados no se pierden: cada detalle se reasigna al producto del origen de igual
//   nombre + categoría + unidad (+ precio, si hay varios). Si alguno no tiene par, no se aplica nada.
// - Ingredientes e insumos se reutilizan por nombre (o por ID si solo cambió el nombre); los que faltan se crean.
// - Categorías y grupos se toman por ID; las unidades por nombre (se crean las que falten).
//
//   node db/actualizar-productos-hamburgus.js            simulación: informa y no escribe
//   node db/actualizar-productos-hamburgus.js --apply    aplica todo en una transacción (todo o nada)

const args = process.argv.slice(2);
for (const a of args) if (a !== '--apply' && !a.startsWith('--source=')) throw new Error(`Opción desconocida: ${a}`);
const apply = args.includes('--apply');
const SOURCE_DB = (args.find(a => a.startsWith('--source=')) || '').split('=')[1] || process.env.HAMBURGUS_SOURCE_DB || 'bdhamburgus_origen_b';
const TARGET_DB = process.env.DB_NAME || 'bdrestaurante_hamburgus';
const ACTOR = 'ACTUALIZACION_PRODUCTOS';
// Insumo del origen → insumo ya cargado en el sistema nuevo con otro nombre.
const INSUMO_ALIAS = new Map([['carne', 'carne 180gm']]);
const base = { host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432), user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || '' };

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const clean = v => String(v ?? '').trim().replace(/\s+/g, ' ');
const key = v => clean(v).toLowerCase();
const num = v => Number(v || 0);
const clip = (v, n) => clean(v).slice(0, n);
const isSinDato = v => key(v) === 'sin-dato';

async function readSource() {
  const c = new pg.Client({ ...base, database: SOURCE_DB, application_name: 'actualizar_productos_origen' });
  await c.connect();
  await c.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const q = async sql => (await c.query(sql)).rows;
  try {
    return {
      productos: await q(`SELECT p.*, u.nombre unidad_nombre FROM producto p JOIN producto_unidad u ON u.idproducto_unidad = p.fk_idproducto_unidad ORDER BY p.idproducto`),
      categorias: await q('SELECT idproducto_categoria id, nombre FROM producto_categoria'),
      grupos: await q('SELECT idproducto_grupo id, nombre FROM producto_grupo'),
      ingredientes: await q('SELECT idproducto_ingrediente id, nombre, precio_venta FROM producto_ingrediente ORDER BY 1'),
      vinculosIng: await q('SELECT fk_idproducto producto, fk_idproducto_ingrediente ingrediente FROM item_producto_ingrediente ORDER BY iditem_producto_ingrediente'),
      insumos: await q('SELECT idinsumo_producto id, nombre, precio, stock, activar FROM insumo_producto ORDER BY 1'),
      vinculosIns: await q('SELECT fk_idproducto producto, fk_idinsumo_producto insumo, cantidad FROM insumo_item_producto ORDER BY idinsumo_item_producto')
    };
  } finally { await c.query('ROLLBACK'); await c.end(); }
}

async function main() {
  console.log(`Origen: ${SOURCE_DB} (solo lectura) · Destino: ${TARGET_DB} · ${apply ? 'APLICAR' : 'simulación'}`);
  const src = await readSource();
  const c = new pg.Client({ ...base, database: TARGET_DB, application_name: 'actualizar_productos_destino' });
  await c.connect();
  const q = async (sql, p) => (await c.query(sql, p)).rows;
  const informe = {};
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(20261127)');

    // ---- catálogos
    const cats = new Map((await q('SELECT idcategoria_menu id, nombre FROM categoria_menu')).map(r => [r.id, r.nombre]));
    const grus = new Map((await q('SELECT idgrupo_menu id, nombre FROM grupo_menu')).map(r => [r.id, r.nombre]));
    for (const r of src.categorias) assert(cats.has(r.id) && key(cats.get(r.id)) === key(r.nombre), `Categoría ${r.id} "${r.nombre}" no coincide con el sistema nuevo`);
    for (const r of src.grupos) assert(grus.has(r.id) && key(grus.get(r.id)) === key(r.nombre), `Grupo ${r.id} "${r.nombre}" no coincide con el sistema nuevo`);
    const unidades = new Map((await q('SELECT idunidad_menu id, nombre FROM unidad_menu')).map(r => [key(r.nombre), r.id]));
    const unidadesNuevas = [...new Set(src.productos.map(p => clean(p.unidad_nombre)))].filter(n => !unidades.has(key(n)));
    for (const nombre of unidadesNuevas) {
      const r = await q(`INSERT INTO unidad_menu (nombre, orden, activo, creado_por) VALUES ($1, (SELECT COALESCE(max(orden), 0) + 1 FROM unidad_menu), true, $2) RETURNING idunidad_menu id`, [clip(nombre, 80), ACTOR]);
      unidades.set(key(nombre), r[0].id);
    }
    informe.unidades_creadas = unidadesNuevas;

    // ---- productos del origen (mismas reglas que la importación inicial)
    const productos = src.productos.map(p => {
      const pv = Math.max(0, Math.round(num(p.precio_venta))), pc = Math.round(num(p.precio_compra));
      return { idproducto_menu: p.idproducto, fk_idcategoria_menu: p.fk_idproducto_categoria, fk_idunidad_menu: unidades.get(key(p.unidad_nombre)), fk_idgrupo_menu: p.fk_idproducto_grupo,
        nombre: clip(p.nombre, 120) || `Producto ${p.idproducto}`, precio_venta: pv, precio_compra: pc > 0 && pc < pv ? pc : 0,
        orden: Math.max(0, Math.min(32767, num(p.orden))), stock_actual: Math.max(0, Math.round(num(p.stock))), activo: p.activar !== false,
        es_cocina: p.cocina !== false, es_vender: p.vender !== false, es_comprar: p.comprar === true };
    });

    // ---- reasignación de los detalles de pedido al producto equivalente del origen
    const pkey = p => `${key(p.nombre)}|${p.fk_idcategoria_menu}|${p.fk_idunidad_menu}`;
    const porClave = new Map(), porClavePrecio = new Map();
    for (const p of productos) {
      for (const [m, k] of [[porClave, pkey(p)], [porClavePrecio, `${pkey(p)}|${p.precio_venta}`]]) { if (!m.has(k)) m.set(k, []); m.get(k).push(p); }
    }
    const usados = await q(`SELECT p.idproducto_menu id, p.nombre, p.fk_idcategoria_menu, p.fk_idunidad_menu, p.precio_venta::int, p.activo, count(d.*)::int detalles
      FROM producto_menu p JOIN detalle_pedido d ON d.fk_idproducto_menu = p.idproducto_menu GROUP BY p.idproducto_menu ORDER BY 1`);
    const mapa = [], sinPar = [];
    for (const u of usados) {
      const conPrecio = porClavePrecio.get(`${pkey(u)}|${u.precio_venta}`) || [];
      let cands = conPrecio.length ? conPrecio : porClave.get(pkey(u)) || [];
      if (cands.length > 1) cands = cands.filter(p => p.activo === u.activo).length === 1 ? cands.filter(p => p.activo === u.activo) : cands;
      if (cands.length !== 1) { sinPar.push(`#${u.id} ${u.nombre} (${cands.length} candidatos)`); continue; }
      mapa.push({ de: u.id, a: cands[0].idproducto_menu, nombre: u.nombre, detalles: u.detalles });
    }
    assert(!sinPar.length, `Productos con pedidos sin par único en el origen: ${sinPar.join(', ')}`);
    for (const t of ['detalle_compra_producto', 'movimiento_stock_producto', 'receta']) {
      const n = (await q(`SELECT count(*)::int n FROM ${t}`))[0].n;
      assert(n === 0, `${t} tiene ${n} filas que apuntan a productos; este script no las reasigna`);
    }
    informe.detalles_reasignados = mapa.reduce((s, m) => s + m.detalles, 0);
    informe.productos_con_pedidos = mapa.length;
    informe.ids_que_cambian = mapa.filter(m => m.de !== m.a).map(m => `${m.nombre}: ${m.de}→${m.a}`);

    // ---- ingredientes: por nombre; si no, por ID cuando ese ID local tiene un nombre que el origen no usa (renombrado)
    const ingLocal = await q('SELECT idingrediente id, nombre FROM ingrediente');
    const ingPorNombre = new Map(ingLocal.map(r => [key(r.nombre), r.id]));
    const ingPorId = new Map(ingLocal.map(r => [r.id, r.nombre]));
    const nombresOrigen = new Set(src.ingredientes.map(r => key(r.nombre)));
    const unidadUN = (await q(`SELECT idunidad_medida id FROM unidad_medida ORDER BY (upper(codigo)='UN') DESC, idunidad_medida LIMIT 1`))[0]?.id;
    assert(unidadUN, 'No hay unidades de medida');
    const ingMap = new Map(); informe.ingredientes_creados = []; informe.ingredientes_por_id = [];
    for (const r of src.ingredientes) {
      if (isSinDato(r.nombre) || !clean(r.nombre)) continue;
      let id = ingPorNombre.get(key(r.nombre));
      if (!id && ingPorId.has(r.id) && !nombresOrigen.has(key(ingPorId.get(r.id)))) { id = r.id; informe.ingredientes_por_id.push(`${r.nombre} → ${ingPorId.get(r.id)}`); }
      if (!id) {
        id = (await q(`INSERT INTO ingrediente (creado_por, nombre, fk_idunidad_medida, precio_compra, precio_venta, activo) VALUES ($1,$2,$3,0,$4,true) RETURNING idingrediente id`,
          [ACTOR, clip(r.nombre, 120), unidadUN, Math.max(0, Math.round(num(r.precio_venta)))]))[0].id;
        ingPorNombre.set(key(r.nombre), id); informe.ingredientes_creados.push(clean(r.nombre));
      }
      ingMap.set(r.id, id);
    }

    // ---- insumos: por nombre o alias; los que faltan se crean
    const insPorNombre = new Map((await q('SELECT idinsumo id, nombre FROM insumo')).map(r => [key(r.nombre), r.id]));
    const insMap = new Map(); informe.insumos_creados = []; informe.insumos_alias = [];
    for (const r of src.insumos) {
      if (isSinDato(r.nombre) || !clean(r.nombre)) continue;
      let id = insPorNombre.get(key(r.nombre));
      const alias = INSUMO_ALIAS.get(key(r.nombre));
      if (!id && alias && insPorNombre.has(alias)) { id = insPorNombre.get(alias); informe.insumos_alias.push(`${clean(r.nombre)} → ${alias.toUpperCase()}`); }
      if (!id) {
        id = (await q(`INSERT INTO insumo (creado_por, nombre, fk_idunidad_medida, stock_actual, precio_compra, activo) VALUES ($1,$2,$3,$4,$5,$6) RETURNING idinsumo id`,
          [ACTOR, clip(r.nombre, 120), unidadUN, Math.max(0, Math.round(num(r.stock))), Math.max(0, Math.round(num(r.precio))), r.activar !== false]))[0].id;
        insPorNombre.set(key(r.nombre), id); informe.insumos_creados.push(clean(r.nombre));
      }
      insMap.set(r.id, id);
    }

    // ---- vínculos producto → ingrediente / insumo
    const idsProd = new Set(productos.map(p => p.idproducto_menu));
    const vIng = new Map(), vIns = new Map(); const descartados = { ingredientes: 0, insumos: 0 };
    for (const v of src.vinculosIng) {
      const ing = ingMap.get(v.ingrediente);
      if (!ing || !idsProd.has(v.producto)) { descartados.ingredientes++; continue; }
      vIng.set(`${v.producto}|${ing}`, { p: v.producto, i: ing });
    }
    for (const v of src.vinculosIns) {
      const ins = insMap.get(v.insumo), cant = Number(v.cantidad);
      if (!ins || !idsProd.has(v.producto) || !(cant > 0)) { descartados.insumos++; continue; }
      const k = `${v.producto}|${ins}`;
      vIns.set(k, { p: v.producto, i: ins, cant: (vIns.get(k)?.cant || 0) + cant });
    }
    informe.vinculos_descartados = descartados;

    // ---- escritura (sin disparadores; la integridad se verifica abajo)
    const antes = (await q(`SELECT (SELECT count(*) FROM producto_menu)::int productos, (SELECT count(*) FROM producto_menu_ingrediente)::int ingredientes, (SELECT count(*) FROM producto_menu_insumo)::int insumos`))[0];
    await c.query('SET LOCAL session_replication_role = replica');
    await c.query('DELETE FROM producto_menu_ingrediente');
    await c.query('DELETE FROM producto_menu_insumo');
    await c.query('DELETE FROM producto_menu');
    const cols = Object.keys(productos[0]);
    for (const p of productos) await c.query(`INSERT INTO producto_menu (${cols.join(',')}, creado_por) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}, $${cols.length + 1})`, [...cols.map(k => p[k]), ACTOR]);
    if (mapa.length) {
      await c.query(`UPDATE detalle_pedido d SET fk_idproducto_menu = m.a FROM (SELECT unnest($1::int[]) de, unnest($2::int[]) a) m WHERE d.fk_idproducto_menu = m.de`,
        [mapa.map(m => m.de), mapa.map(m => m.a)]);
    }
    for (const v of vIng.values()) await c.query('INSERT INTO producto_menu_ingrediente (fk_idproducto_menu, fk_idingrediente, cantidad, creado_por) VALUES ($1,$2,1,$3)', [v.p, v.i, ACTOR]);
    for (const v of vIns.values()) await c.query('INSERT INTO producto_menu_insumo (fk_idproducto_menu, fk_idinsumo, cantidad, creado_por) VALUES ($1,$2,$3,$4)', [v.p, v.i, v.cant, ACTOR]);
    await c.query('SET LOCAL session_replication_role = origin');
    for (const [t, col, seq] of [['producto_menu', 'idproducto_menu', 'producto_menu_id_seq'], ['ingrediente', 'idingrediente', 'ingrediente_id_seq'], ['insumo', 'idinsumo', 'insumo_id_seq'], ['unidad_menu', 'idunidad_menu', 'unidad_menu_id_seq']]) {
      await c.query(`SELECT setval('${seq}', COALESCE((SELECT max(${col}) FROM ${t}), 0) + 1, false)`);
    }

    // ---- verificación
    const problemas = [];
    for (const [hijo, col, padre, pcol] of [['detalle_pedido', 'fk_idproducto_menu', 'producto_menu', 'idproducto_menu'], ['producto_menu_ingrediente', 'fk_idproducto_menu', 'producto_menu', 'idproducto_menu'],
      ['producto_menu_insumo', 'fk_idproducto_menu', 'producto_menu', 'idproducto_menu'], ['producto_menu', 'fk_idcategoria_menu', 'categoria_menu', 'idcategoria_menu'],
      ['producto_menu', 'fk_idunidad_menu', 'unidad_menu', 'idunidad_menu'], ['producto_menu', 'fk_idgrupo_menu', 'grupo_menu', 'idgrupo_menu']]) {
      const n = (await q(`SELECT count(*)::int n FROM ${hijo} x WHERE NOT EXISTS (SELECT 1 FROM ${padre} p WHERE p.${pcol} = x.${col})`))[0].n;
      if (n) problemas.push(`${hijo}.${col}: ${n} sin referencia`);
    }
    const despues = (await q(`SELECT (SELECT count(*) FROM producto_menu)::int productos, (SELECT count(*) FROM producto_menu_ingrediente)::int ingredientes, (SELECT count(*) FROM producto_menu_insumo)::int insumos`))[0];
    if (despues.productos !== productos.length) problemas.push(`productos: esperado ${productos.length}, quedó ${despues.productos}`);
    if (despues.ingredientes !== vIng.size) problemas.push(`vínculos de ingredientes: esperado ${vIng.size}, quedó ${despues.ingredientes}`);
    if (despues.insumos !== vIns.size) problemas.push(`vínculos de insumos: esperado ${vIns.size}, quedó ${despues.insumos}`);
    // Cada detalle reasignado debe seguir con el mismo nombre de producto.
    for (const m of mapa) {
      const p = productos.find(x => x.idproducto_menu === m.a);
      if (key(p.nombre) !== key(m.nombre)) problemas.push(`detalle reasignado a otro nombre: ${m.nombre} → ${p.nombre}`);
    }
    informe.antes = antes; informe.despues = despues;
    console.log(JSON.stringify(informe, null, 2));
    if (problemas.length) throw new Error(`Verificación fallida:\n - ${problemas.join('\n - ')}`);
    if (apply) { await c.query('COMMIT'); console.log('Actualización confirmada y verificada.'); }
    else { await c.query('ROLLBACK'); console.log('Simulación: no se modificó nada. Usá --apply para aplicar.'); }
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { await c.end(); }
}

main().catch(error => { console.error('Actualización cancelada:', error.message); process.exitCode = 1; });
