'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ArrowLeft, Gauge, Truck, Users, HardHat, Container, AlertTriangle } from 'lucide-react';
import { DateRangePicker, QuickDateFilters } from '@/components/reports/DateRangePicker';
import { SummaryCards } from '@/components/reports/SummaryCards';
import { ExportButtons } from '@/components/reports/ExportButtons';
import { BarChartCard, PieChartCard } from '@/components/reports/ReportCharts';
import { formatearFechaCorta, semanaLocal } from '@/lib/fecha';

const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

const fmtM3 = (v: number) => Number(v || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 'YYYY-MM-DD' -> 'lun 07/12', sin pasar por UTC. */
function etiquetaDia(iso: string) {
  const [y, m, d] = iso.split('-').map(Number);
  const fecha = new Date(y, m - 1, d);
  return `${DIAS[fecha.getDay()]} ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`;
}

type Columna = { titulo: string; alinear?: 'left' | 'right' };

/**
 * Tabla de un desglose: las primeras columnas describen la fila (cliente,
 * chofer, unidad...) y las últimas son siempre viajes, M³ y % del período.
 */
function TablaDesglose({
  titulo, subtitulo, icono, columnas, filas, totalViajes, totalM3,
}: {
  titulo: string;
  subtitulo?: string;
  icono: React.ReactNode;
  columnas: Columna[];
  filas: { celdas: React.ReactNode[]; viajes: number; totalM3: number; porcentaje: number; aviso?: React.ReactNode }[];
  totalViajes: number;
  totalM3: number;
}) {
  return (
    <div className="superficie overflow-hidden flex flex-col">
      <div className="p-4 border-b border-slate-100 flex items-center gap-2">
        {icono}
        <div>
          <h3 className="text-sm font-bold text-slate-900">{titulo}</h3>
          {subtitulo && <p className="text-xs text-slate-400 mt-0.5">{subtitulo}</p>}
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-slate-50">
              {columnas.map((c, i) => (
                <th key={i} className={`px-4 py-3 font-semibold text-slate-600 ${c.alinear === 'right' ? 'text-right' : 'text-left'}`}>{c.titulo}</th>
              ))}
              <th className="px-4 py-3 text-right font-semibold text-slate-600">Viajes</th>
              <th className="px-4 py-3 text-right font-semibold text-slate-600">M³</th>
              <th className="px-4 py-3 text-right font-semibold text-slate-600">%</th>
            </tr>
          </thead>
          <tbody>
            {filas.length === 0 ? (
              <tr><td colSpan={columnas.length + 3} className="px-4 py-8 text-center text-slate-400">Sin despachos en el período seleccionado</td></tr>
            ) : filas.map((f, i) => (
              <tr key={i} className="border-t border-slate-100 fila-interactiva">
                {f.celdas.map((celda, j) => (
                  <td key={j} className={`px-4 py-3 ${j === 0 ? 'font-medium text-slate-900' : 'text-slate-500'} ${columnas[j]?.alinear === 'right' ? 'text-right' : ''}`}>
                    {celda}
                    {j === 0 && f.aviso}
                  </td>
                ))}
                <td className="px-4 py-3 text-right text-slate-700 tabular-nums">{f.viajes}</td>
                <td className="px-4 py-3 text-right font-bold text-slate-900 tabular-nums">{fmtM3(f.totalM3)}</td>
                <td className="px-4 py-3 text-right">
                  <div className="flex items-center justify-end gap-2">
                    <div className="w-14 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                      <div className="h-full bg-blue-500 rounded-full" style={{ width: `${Math.min(100, f.porcentaje)}%` }} />
                    </div>
                    <span className="text-slate-600 tabular-nums w-11 text-right">{f.porcentaje.toFixed(1)}%</span>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
          {filas.length > 0 && (
            <tfoot>
              <tr className="border-t-2 border-slate-200 bg-slate-50">
                <td colSpan={columnas.length} className="px-4 py-3 text-xs font-bold text-slate-500 uppercase">Total</td>
                <td className="px-4 py-3 text-right font-bold text-slate-900 tabular-nums">{totalViajes}</td>
                <td className="px-4 py-3 text-right font-bold text-slate-900 tabular-nums">{fmtM3(totalM3)}</td>
                <td className="px-4 py-3 text-right text-slate-500 tabular-nums">100%</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}

const SinVincular = () => (
  <span className="ml-2 text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">sin vincular</span>
);

export default function ReporteDespachoPage() {
  const backHref = usePathname().replace(/\/despacho\/?$/, '');

  // Arranca en la semana en curso (lunes a domingo), que es lo que se mira
  // normalmente; el período se cambia con el selector o los atajos.
  const [from, setFrom] = useState(() => semanaLocal(0).desde);
  const [to, setTo] = useState(() => semanaLocal(0).hasta);
  const [res, setRes] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let vigente = true;
    const cargar = async () => {
      setLoading(true);
      setError(false);
      const params = new URLSearchParams({ type: 'despacho' });
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      try {
        const r = await fetch(`/api/reportes?${params}`);
        const d = await r.json();
        if (!vigente) return;
        if (d.success) setRes(d);
        else { setRes(null); setError(true); }
      } catch (e) {
        console.error(e);
        if (vigente) { setRes(null); setError(true); }
      }
      if (vigente) setLoading(false);
    };
    cargar();
    // Si se cambia el período antes de que llegue la respuesta anterior, esa
    // respuesta vieja no pisa a la nueva.
    return () => { vigente = false; };
  }, [from, to]);

  const cambiarPeriodo = (f: string, t: string) => { setFrom(f); setTo(t); };

  const periodo = from && to
    ? `${formatearFechaCorta(from)} al ${formatearFechaCorta(to)}`
    : from ? `Desde ${formatearFechaCorta(from)}`
    : to ? `Hasta ${formatearFechaCorta(to)}`
    : 'Todo el histórico';

  const summary = res?.summary;
  const porDia: any[] = res?.porDia || [];
  const porProducto: any[] = res?.porProducto || [];
  const porCliente: any[] = res?.porCliente || [];
  const porChofer: any[] = res?.porChofer || [];
  const porUnidad: any[] = res?.porUnidad || [];

  const m3PorDia: Record<string, number> = {};
  porDia.forEach(r => { m3PorDia[etiquetaDia(r.dia)] = r.totalM3; });

  const nombreUnidad = (u: any) => u.numeroUnidad ? `Unidad #${u.numeroUnidad}` : 'Sin unidad asignada';

  // Una sola hoja con las cinco secciones una debajo de la otra.
  const fila = (seccion: string, detalle: string, r: any) =>
    [seccion, detalle, r.viajes, fmtM3(r.totalM3), r.porcentaje !== undefined ? `${r.porcentaje.toFixed(1)}%` : ''];
  const excelData = {
    title: `Reporte de despacho ${periodo}`,
    columns: ['Sección', 'Detalle', 'Viajes', 'M³', '% del período'],
    data: summary ? [
      ['Total', periodo, summary.totalViajes, fmtM3(summary.totalM3), '100%'],
      ...porDia.map(r => ['Por día', etiquetaDia(r.dia), r.viajes, fmtM3(r.totalM3), '']),
      ...porProducto.map(r => fila('Resistencia / producto', `${r.resistencia} · ${r.pulgada}`, r)),
      ...porCliente.map(r => fila('Cliente', r.cliente, r)),
      ...porChofer.map(r => fila('Chofer', r.chofer, r)),
      ...porUnidad.map(r => fila('Unidad', `${nombreUnidad(r)}${r.placa ? ` (${r.placa})` : ''}`, r)),
    ] : [],
  };

  return (
    <div className="aparecer space-y-6">
      <div className="flex items-center gap-3">
        <Link href={backHref} className="accion p-2 hover:bg-slate-100 rounded-lg transition">
          <ArrowLeft size={20} className="text-slate-600" />
        </Link>
        <div className="p-2.5 bg-emerald-50 rounded-xl"><Gauge className="w-5 h-5 text-emerald-600" /></div>
        <div>
          <h1 className="text-xl font-bold text-slate-900">Reporte de Despacho</h1>
          <p className="text-xs text-slate-500">M³ despachados por resistencia, cliente, chofer y unidad · {periodo}</p>
        </div>
      </div>

      <div className="flex flex-col lg:flex-row lg:items-center gap-3">
        <DateRangePicker from={from} to={to} onChange={cambiarPeriodo} />
        <QuickDateFilters onChange={cambiarPeriodo} />
        <div className="lg:ml-auto">
          <ExportButtons excelData={excelData} />
        </div>
      </div>

      {loading ? (
        <div className="superficie p-12 text-center text-slate-400">Cargando reporte...</div>
      ) : error || !summary ? (
        <div className="superficie p-12 text-center text-slate-400">No se pudo cargar el reporte</div>
      ) : (
        <>
          <SummaryCards cards={[
            { label: 'M³ despachados', value: fmtM3(summary.totalM3), icon: <Gauge size={18} className="text-emerald-600" />, color: 'bg-emerald-50' },
            { label: 'Viajes', value: summary.totalViajes, icon: <Truck size={18} className="text-blue-600" />, color: 'bg-blue-50' },
            { label: 'Promedio M³/viaje', value: fmtM3(summary.promedioM3), icon: <Gauge size={18} className="text-slate-600" />, color: 'bg-slate-50' },
            { label: 'Clientes', value: summary.clientes, icon: <Users size={18} className="text-purple-600" />, color: 'bg-purple-50' },
          ]} />

          {summary.totalViajes === 0 ? (
            <div className="flex items-start gap-3 bg-slate-50 border border-slate-200 rounded-xl p-4">
              <AlertTriangle size={18} className="text-slate-400 shrink-0 mt-0.5" />
              <p className="text-sm text-slate-600">
                No hay guías de despacho vigentes en el período ({periodo}). Probá con otro.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <BarChartCard title="M³ por día" data={m3PorDia} />
              <PieChartCard title="M³ por resistencia" data={summary.m3PorResistencia} />
            </div>
          )}

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            <TablaDesglose
              titulo="Por resistencia / producto"
              icono={<Gauge size={16} className="text-emerald-600" />}
              columnas={[{ titulo: 'Resistencia' }, { titulo: 'Pulgada' }]}
              filas={porProducto.map(r => ({ ...r, celdas: [r.resistencia, r.pulgada] }))}
              totalViajes={summary.totalViajes}
              totalM3={summary.totalM3}
            />
            <TablaDesglose
              titulo="Por cliente"
              icono={<Users size={16} className="text-purple-600" />}
              columnas={[{ titulo: 'Cliente' }]}
              filas={porCliente.map(r => ({
                ...r,
                celdas: [<>{r.cliente}<div className="text-[11px] text-slate-400 font-normal">{r.rif || '—'}</div></>],
              }))}
              totalViajes={summary.totalViajes}
              totalM3={summary.totalM3}
            />
            <TablaDesglose
              titulo="Por chofer"
              icono={<HardHat size={16} className="text-amber-600" />}
              columnas={[{ titulo: 'Chofer' }, { titulo: 'Cédula' }]}
              filas={porChofer.map(r => ({
                ...r,
                celdas: [r.chofer, r.cedula || '—'],
                aviso: r.choferId === null ? <SinVincular /> : undefined,
              }))}
              totalViajes={summary.totalViajes}
              totalM3={summary.totalM3}
            />
            <TablaDesglose
              titulo="Por unidad"
              subtitulo="M³ y número de viajes de cada camión"
              icono={<Container size={16} className="text-blue-600" />}
              columnas={[{ titulo: 'Unidad' }, { titulo: 'Placa' }]}
              filas={porUnidad.map(r => ({
                ...r,
                celdas: [nombreUnidad(r), <span className="font-mono text-xs text-blue-600">{r.placa || '—'}</span>],
              }))}
              totalViajes={summary.totalViajes}
              totalM3={summary.totalM3}
            />
          </div>
        </>
      )}
    </div>
  );
}
