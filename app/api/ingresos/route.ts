import { NextResponse } from 'next/server';
import { query, transaccion } from '@/lib/db';
import {
  ensureTablaComprobantes, prepararComprobantes, guardarComprobantes,
  metaComprobantes, ComprobanteInvalido,
} from '@/lib/comprobantes';
import { emitSocketEvent } from '@/lib/socket-server';
import { registrarLog, getUsuarioFromRequest, getClientIp } from '@/lib/audit-log';
import { requireAuth } from '@/lib/auth-guard';

// La moneda del pago no se guardaba: el formulario la usaba para calcular
// precioBs/precioDivisa y la descartaba. Sin ese dato no se puede saber en qué
// moneda pagar la comisión del vendedor. Ver sql/migracion_moneda_ingresos.sql.

// Lectura: admin y gerencia. Alta: solo admin, que es donde se registran;
// gerencia los consulta desde su pagina de solo lectura.
//
// Restringido a admin, gerencia: este endpoint expone montos cobrados, comisiones de vendedores y referencias bancarias.
//
// Antes era requireAuth() sin roles, o sea cualquier usuario logueado.
// Eso dejaba a un dosificador o a Seguridad Vial leerlo escribiendo la
// URL, aunque no tuvieran el link en su menú. La lista de roles sale de
// qué páginas lo llaman de verdad, no de suponer quién debería.
async function ensureColumns() {
  try { await query(`ALTER TABLE ingresos ADD COLUMN moneda ENUM('BS','USD') NOT NULL DEFAULT 'BS'`); } catch {}
  // Si el cobro es de concreto Premezclado o de Prealca. Es la misma división
  // que ya tienen las guías de despacho (guia_despacho.tipo), pero los
  // ingresos no están atados a una guía -- se cargan por banco y referencia --
  // así que lo elige quien registra el ingreso.
  //
  // Admite NULL a propósito: los ingresos cargados antes de esta columna no
  // tienen con qué completarse, y adivinarles un tipo sería inventar plata en
  // una categoría. En los reportes salen como "—".
  // Ver sql/migracion_tipo_ingreso.sql.
  try { await query(`ALTER TABLE ingresos ADD COLUMN tipo ENUM('PREMEZCLADO','PREALCA') NULL`); } catch {}
  // Qué producto se cobró. Antes solo se guardaba el texto de la resistencia
  // ("280 kgf/cm²"), que no alcanza para saber la pulgada: hay varios
  // productos con la misma resistencia y distinto asentamiento.
  // Ver sql/migracion_producto_ingresos.sql.
  try { await query(`ALTER TABLE ingresos ADD COLUMN producto_id INT NULL`); } catch {}
}

/**
 * El producto elegido en el formulario. La resistencia se toma de la ficha del
 * producto y no del texto que manda el cliente, para que las dos no puedan
 * quedar desparejas. Sin producto (cobros que no son de concreto, o ingresos
 * viejos que nadie volvió a clasificar) se conserva la resistencia en texto.
 */
async function resolverProducto(body: any): Promise<{ productoId: number | null; resistencia: string | null }> {
  const productoId = Number(body.producto_id);
  if (Number.isInteger(productoId) && productoId > 0) {
    const filas: any = await query('SELECT id, resistencia FROM productos WHERE id = ?', [productoId]);
    if (filas.length > 0) return { productoId, resistencia: filas[0].resistencia };
  }
  const texto = typeof body.resistencia === 'string' ? body.resistencia.trim() : '';
  return { productoId: null, resistencia: texto || null };
}

// Comparaciones de texto tolerantes: la resistencia está cargada con y sin
// espacios ("280 kgf/cm²FIBRA"), el RIF con y sin guiones, y el nombre del
// cliente con y sin acentos ("VELÁZQUEZ" / "VELAZQUEZ") o puntos ("C.A." /
// "CA"). Los acentos se quitan descomponiendo la letra (NFD) y borrando la
// marca; la Ñ queda como N en los dos lados, así que igual coincide.
const sinAcentos = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
const normalizarTexto = (v: unknown) => sinAcentos(v).replace(/\s+/g, '');
const normalizarNombre = (v: unknown) => sinAcentos(v).replace(/[^A-Z0-9]/g, '');
const normalizarRif = (v: unknown) => sinAcentos(v).replace(/[^A-Z0-9]/g, '');

type ProductoDeducido = { id: number; origen: 'guardado' | 'resistencia' | 'guias' };

/**
 * Qué producto corresponde a cada ingreso, para mostrar la pulgada.
 *
 * Los ingresos cargados antes de producto_id solo guardan el texto de la
 * resistencia, y hay varios productos con la misma resistencia y distinta
 * pulgada. Para esos se busca, en orden:
 *
 *   1. El producto guardado en el ingreso, si lo tiene.
 *   2. El único producto con esa resistencia, si hay uno solo.
 *   3. Las guías de despacho del mismo cliente: si todas las que tienen esa
 *      resistencia son de un mismo producto, es ese. Si el cliente llevó dos
 *      pulgadas distintas no se elige ninguna: queda para que lo elija quien
 *      edite el ingreso.
 *
 * Solo se usa para mostrar y para proponer el producto al editar; no se
 * escribe nada en la base hasta que alguien guarde el ingreso.
 */
async function deducirProductos() {
  const productos: any = await query('SELECT id, resistencia, pulgada FROM productos');
  const pulgadaPorId = new Map<number, string>();
  const resistenciaPorId = new Map<number, string>();
  const idsPorResistencia = new Map<string, number[]>();
  productos.forEach((p: any) => {
    const id = Number(p.id);
    pulgadaPorId.set(id, p.pulgada);
    resistenciaPorId.set(id, normalizarTexto(p.resistencia));
    const clave = normalizarTexto(p.resistencia);
    idsPorResistencia.set(clave, [...(idsPorResistencia.get(clave) || []), id]);
  });

  // Productos despachados a cada cliente, por RIF y por nombre (los ingresos
  // guardan los dos como texto, no el id del cliente). Se une solo por ids,
  // sin comparar textos en SQL.
  const guias: any = await query(
    `SELECT c.rif, c.nombre, gd.producto_id AS productoId
     FROM guia_despacho gd
     JOIN clientes c ON gd.cliente_id = c.id
     WHERE gd.producto_id IS NOT NULL AND COALESCE(gd.anulada, 0) = 0
     GROUP BY c.rif, c.nombre, gd.producto_id`
  );
  const porRif = new Map<string, Set<number>>();
  const porNombre = new Map<string, Set<number>>();
  const agregar = (mapa: Map<string, Set<number>>, clave: string, id: number) => {
    if (!clave) return;
    if (!mapa.has(clave)) mapa.set(clave, new Set());
    mapa.get(clave)!.add(id);
  };
  guias.forEach((g: any) => {
    const id = Number(g.productoId);
    const resistencia = resistenciaPorId.get(id);
    if (!resistencia) return;
    const rif = normalizarRif(g.rif);
    if (rif) agregar(porRif, `${rif}|${resistencia}`, id);
    agregar(porNombre, `${normalizarNombre(g.nombre)}|${resistencia}`, id);
  });

  const unico = (ids?: Set<number> | number[]) => {
    const lista = ids ? [...ids] : [];
    return lista.length === 1 ? lista[0] : null;
  };

  const productoDe = (r: any): ProductoDeducido | null => {
    const guardado = Number(r.producto_id);
    if (guardado && pulgadaPorId.has(guardado)) return { id: guardado, origen: 'guardado' };

    const resistencia = normalizarTexto(r.resistencia);
    if (!resistencia) return null;

    const porTexto = unico(idsPorResistencia.get(resistencia));
    if (porTexto) return { id: porTexto, origen: 'resistencia' };

    // Por RIF primero; el nombre solo si el RIF no aparece en ninguna guía.
    const rif = normalizarRif(r.rif);
    const delCliente = (rif && porRif.get(`${rif}|${resistencia}`))
      || porNombre.get(`${normalizarNombre(r.nombreCliente)}|${resistencia}`);
    const porGuias = unico(delCliente);
    return porGuias ? { id: porGuias, origen: 'guias' } : null;
  };

  return { productoDe, pulgadaPorId };
}

/** Normaliza el tipo que llega del formulario; cualquier otra cosa es NULL. */
function tipoIngreso(valor: unknown): 'PREMEZCLADO' | 'PREALCA' | null {
  const texto = typeof valor === 'string' ? valor.trim().toUpperCase() : '';
  return texto === 'PREMEZCLADO' || texto === 'PREALCA' ? texto : null;
}

export async function GET() {
  const auth = await requireAuth(['admin', 'gerencia']);
  if (auth.response) return auth.response;

  try {
    await ensureColumns();
    await ensureTablaComprobantes();
    const resultados: any = await query(`SELECT * FROM ingresos ORDER BY id DESC`);

    const { productoDe, pulgadaPorId } = await deducirProductos();
    // Solo los metadatos de los comprobantes (id, nombre, tipo), no el archivo:
    // la lista se mantiene liviana y el archivo se pide a /api/comprobantes.
    const meta = await metaComprobantes('ingreso', resultados.map((r: any) => r.id));
    const data = resultados.map((r: any) => {
      const producto = productoDe(r);
      return {
        ...r,
        pulgada: producto ? pulgadaPorId.get(producto.id) ?? null : null,
        // Producto que corresponde al ingreso aunque no esté guardado, para
        // que el formulario de edición lo traiga elegido.
        producto_sugerido: producto?.id ?? null,
        // 'guardado' | 'resistencia' | 'guias': de dónde salió el producto.
        producto_origen: producto?.origen ?? null,
        comprobantes: meta[r.id] || [],
      };
    });
    return NextResponse.json({ success: true, data });
  } catch (error: any) {
    console.error("Error al obtener los ingresos:", error);
    return NextResponse.json({ success: false, error: "Error interno al cargar los datos desde MySQL." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const auth = await requireAuth(['admin']);
  if (auth.response) return auth.response;

  try {
    await ensureColumns();
    const body = await request.json();
    const { banco, nombreCliente, rif, vendedor, comision_porcentaje, comision_monto, descripcion, m3, tasaCambio, aplicaIva, tipoDocumento, referencia } = body;
    const { productoId, resistencia } = await resolverProducto(body);
    // Obligatorio para los ingresos nuevos: sin esto el reporte por tipo no
    // sirve, y un valor por defecto significaría clasificar plata sin que
    // nadie lo haya decidido. Los ingresos viejos quedan en NULL porque ya
    // estaban cargados, no porque se permita omitirlo.
    const tipo = tipoIngreso(body.tipo);
    if (!tipo) {
      return NextResponse.json(
        { success: false, error: 'Debe indicar si el ingreso es de Premezclado o de Prealca.' },
        { status: 400 },
      );
    }

    // En qué moneda entró la plata. Importa para la comisión del vendedor,
    // que se paga en la moneda del pago. Si no llega, se asume bolívares:
    // es lo que el formulario trae seleccionado por defecto.
    const moneda = body.moneda === 'USD' ? 'USD' : 'BS';

    // precioBs (cuánto entró realmente al banco) y tasaCambio son hechos que
    // trae quien registra el ingreso: no hay forma de que el servidor los
    // "sepa" de antemano. Lo que el servidor SÍ recalcula es todo lo que se
    // deriva de esos dos por aritmética pura (montoIva, precioDivisa), en vez
    // de confiar en los valores que mandaba el cliente: antes se podía enviar
    // un precioBs y un montoIva sin ninguna relación entre sí.
    const precioBs = parseFloat(body.precioBs);
    const tasaCambioNum = parseFloat(tasaCambio);
    if (!Number.isFinite(precioBs) || precioBs < 0) {
      return NextResponse.json({ success: false, error: 'precioBs inválido.' }, { status: 400 });
    }
    if (!Number.isFinite(tasaCambioNum) || tasaCambioNum <= 0) {
      return NextResponse.json({ success: false, error: 'tasaCambio inválida.' }, { status: 400 });
    }
    const aplicaIvaSql = aplicaIva ? 1 : 0;
    const montoIva = aplicaIva ? precioBs * 0.16 : 0;
    const precioDivisa = (precioBs + montoIva) / tasaCambioNum;

    // Los comprobantes se validan antes de insertar nada: si un archivo no
    // sirve, se rechaza el alta entera en vez de guardar un ingreso sin prueba.
    const comprobantes = prepararComprobantes(body.comprobantes);
    await ensureTablaComprobantes();

    const sql = `INSERT INTO ingresos (banco, nombreCliente, rif, vendedor, comision_porcentaje, comision_monto, descripcion, m3, resistencia, producto_id, precioBs, precioDivisa, tasaCambio, aplicaIva, montoIva, tipoDocumento, referencia, moneda, tipo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const values = [banco, nombreCliente, rif, vendedor, comision_porcentaje || null, comision_monto || null, descripcion || null, m3 ? parseFloat(m3) : null, resistencia, productoId, precioBs, precioDivisa, tasaCambioNum, aplicaIvaSql, montoIva || null, tipoDocumento, referencia, moneda, tipo];
    // Ingreso y comprobantes en una sola transacción: o quedan los dos o
    // ninguno. Antes el comprobante se descartaba siempre.
    const ingresoId = await transaccion(async (conn) => {
      const [resultado]: any = await conn.execute(sql, values);
      await guardarComprobantes(conn, 'ingreso', resultado.insertId, comprobantes);
      return resultado.insertId as number;
    });
    emitSocketEvent('ingresos:created');

    const usuario = await getUsuarioFromRequest();
    await registrarLog({
      ...usuario, accion: 'crear', modulo: 'Ingresos', entidad_id: ingresoId,
      descripcion: `Registró ingreso: ${nombreCliente} - Bs. ${precioBs}`,
      datos_nuevos: { banco, nombreCliente, rif, precioBs, precioDivisa, tipoDocumento, referencia, tipo },
      ip_address: getClientIp(request),
    });

    return NextResponse.json({ success: true, mensaje: "Ingreso guardado exitosamente en la base de datos." });
  } catch (error: any) {
    if (error instanceof ComprobanteInvalido) {
      return NextResponse.json({ success: false, error: error.message }, { status: 400 });
    }
    console.error("Error al insertar en MySQL:", error);
    if (error.code === 'ER_DUP_ENTRY') return NextResponse.json({ success: false, error: "Esta referencia bancaria ya fue registrada anteriormente." }, { status: 400 });
    return NextResponse.json({ success: false, error: "Error interno al guardar en la base de datos." }, { status: 500 });
  }
}

// Editar un ingreso ya registrado. Lo pueden hacer admin y gerencia, que son
// los dos roles que ven esta pantalla: un ingreso mal tipeado (banco, monto,
// cliente, tipo) antes solo se podía arreglar en la base.
//
// Lo que NO se puede: cambiar la plata sin dejar rastro. Cada edición queda en
// auditoría con los valores anteriores y los nuevos.
//
// Los comprobantes ya cargados no se borran desde acá; si se adjuntan nuevos,
// se agregan a los que ya tenía.
export async function PUT(request: Request) {
  const auth = await requireAuth(['admin', 'gerencia']);
  if (auth.response) return auth.response;

  try {
    await ensureColumns();
    await ensureTablaComprobantes();
    const body = await request.json();

    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json({ success: false, error: 'Ingreso inválido.' }, { status: 400 });
    }

    const anteriores: any = await query('SELECT * FROM ingresos WHERE id = ?', [id]);
    if (anteriores.length === 0) {
      return NextResponse.json({ success: false, error: 'El ingreso no existe.' }, { status: 404 });
    }
    const anterior = anteriores[0];

    const { banco, nombreCliente, rif, vendedor, comision_porcentaje, comision_monto, descripcion, m3, tasaCambio, aplicaIva, tipoDocumento, referencia } = body;
    const { productoId, resistencia } = await resolverProducto(body);

    const tipo = tipoIngreso(body.tipo);
    if (!tipo) {
      return NextResponse.json(
        { success: false, error: 'Debe indicar si el ingreso es de Premezclado o de Prealca.' },
        { status: 400 },
      );
    }

    const moneda = body.moneda === 'USD' ? 'USD' : 'BS';

    // Mismo criterio que al crear: precioBs y tasaCambio los trae quien edita,
    // y el IVA y el monto en divisa se recalculan acá y no se confían al
    // cliente.
    const precioBs = parseFloat(body.precioBs);
    const tasaCambioNum = parseFloat(tasaCambio);
    if (!Number.isFinite(precioBs) || precioBs < 0) {
      return NextResponse.json({ success: false, error: 'precioBs inválido.' }, { status: 400 });
    }
    if (!Number.isFinite(tasaCambioNum) || tasaCambioNum <= 0) {
      return NextResponse.json({ success: false, error: 'tasaCambio inválida.' }, { status: 400 });
    }
    const aplicaIvaSql = aplicaIva ? 1 : 0;
    const montoIva = aplicaIva ? precioBs * 0.16 : 0;
    const precioDivisa = (precioBs + montoIva) / tasaCambioNum;

    const comprobantes = prepararComprobantes(body.comprobantes);

    const sql = `UPDATE ingresos SET banco = ?, nombreCliente = ?, rif = ?, vendedor = ?, comision_porcentaje = ?, comision_monto = ?, descripcion = ?, m3 = ?, resistencia = ?, producto_id = ?, precioBs = ?, precioDivisa = ?, tasaCambio = ?, aplicaIva = ?, montoIva = ?, tipoDocumento = ?, referencia = ?, moneda = ?, tipo = ? WHERE id = ?`;
    const values = [banco, nombreCliente, rif, vendedor, comision_porcentaje || null, comision_monto || null, descripcion || null, m3 ? parseFloat(m3) : null, resistencia, productoId, precioBs, precioDivisa, tasaCambioNum, aplicaIvaSql, montoIva || null, tipoDocumento, referencia, moneda, tipo, id];

    await transaccion(async (conn) => {
      await conn.execute(sql, values);
      // Los comprobantes nuevos se suman a los que ya tenía.
      await guardarComprobantes(conn, 'ingreso', id, comprobantes);
    });
    emitSocketEvent('ingresos:updated');

    const usuario = await getUsuarioFromRequest();
    await registrarLog({
      ...usuario, accion: 'editar', modulo: 'Ingresos', entidad_id: id,
      descripcion: `Editó el ingreso #${id}: ${nombreCliente} - Bs. ${precioBs}`,
      datos_anteriores: {
        banco: anterior.banco, nombreCliente: anterior.nombreCliente, rif: anterior.rif,
        vendedor: anterior.vendedor, precioBs: anterior.precioBs, precioDivisa: anterior.precioDivisa,
        tasaCambio: anterior.tasaCambio, aplicaIva: anterior.aplicaIva, montoIva: anterior.montoIva,
        tipoDocumento: anterior.tipoDocumento, referencia: anterior.referencia,
        moneda: anterior.moneda, tipo: anterior.tipo, m3: anterior.m3,
        resistencia: anterior.resistencia, producto_id: anterior.producto_id ?? null,
      },
      datos_nuevos: {
        banco, nombreCliente, rif, vendedor, precioBs, precioDivisa, tasaCambio: tasaCambioNum,
        aplicaIva: aplicaIvaSql, montoIva, tipoDocumento, referencia, moneda, tipo,
        m3: m3 ? parseFloat(m3) : null, resistencia, producto_id: productoId,
      },
      ip_address: getClientIp(request),
    });

    return NextResponse.json({ success: true, mensaje: 'Ingreso actualizado.' });
  } catch (error: any) {
    if (error instanceof ComprobanteInvalido) {
      return NextResponse.json({ success: false, error: error.message }, { status: 400 });
    }
    console.error('Error al actualizar el ingreso:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return NextResponse.json({ success: false, error: 'Esta referencia bancaria ya fue registrada en otro ingreso.' }, { status: 400 });
    }
    return NextResponse.json({ success: false, error: 'Error interno al actualizar el ingreso.' }, { status: 500 });
  }
}
