import React, { useState, useEffect } from 'react';
import { Users, MessageSquare, BarChart3, Phone, XCircle, Zap, AlertTriangle, Activity, Download, FileJson } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, PieChart, Pie, Cell } from 'recharts';
import { ConversationSession } from '../services/conversationService';

interface AnalyticsDashboardProps {
  sessions: ConversationSession[];
  googleAnalyticsVisits?: string;
  /** Fired when the user clicks the "Ver Conversación" hyperlink — opens that client's full chat history. */
  onOpenConversation?: (session: ConversationSession) => void;
}

const BOG_TODAY = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const bogotaDayKey = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
};

const AnalyticsDashboard: React.FC<AnalyticsDashboardProps> = ({ sessions, googleAnalyticsVisits, onOpenConversation }) => {
  const [timeFilter, setTimeFilter] = useState<'all' | 'today' | 'week' | 'month'>('all');
  const [selectedMonth, setSelectedMonth] = useState<string>('all');
  const [selectedDay, setSelectedDay] = useState<string>('all');
  // El registro pintaba ~4.700 filas de golpe (la pestaña se congelaba y no se podía hacer clic).
  const [rowLimit, setRowLimit] = useState<number>(300);
  const [_liveTime, setLiveTime] = useState(new Date());

  // Reloj de la pestaña: refresca los contadores "en vivo" cada 30 s.
  useEffect(() => {
    const t = setInterval(() => setLiveTime(new Date()), 30000);
    return () => clearInterval(t);
  }, []);

  // ── UN SOLO RANGO PARA TODO ───────────────────────────────────────────────
  // Bug reportado ("los filtros no funcionan"): las tarjetas se pedían al servidor solo con
  // `timeFilter`, así que elegir Noviembre o un día no movía nada. Ahora el rango sale de los TRES
  // filtros y alimenta tarjetas, embudo, GA4 y la tabla por igual. Días en hora Bogotá.
  const range = React.useMemo(() => {
    const today = BOG_TODAY();
    const shift = (n: number) =>
      new Date(Date.now() - n * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
    if (selectedMonth !== 'all') {
      const year = Number(today.slice(0, 4));
      const m = parseInt(selectedMonth, 10); // 0-11
      const mm = String(m + 1).padStart(2, '0');
      const first = `${year}-${mm}-01`;
      const lastDay = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
      if (selectedDay !== 'all') {
        const d = `${year}-${mm}-${String(parseInt(selectedDay, 10)).padStart(2, '0')}`;
        return { from: d, to: d };
      }
      let to = `${year}-${mm}-${String(lastDay).padStart(2, '0')}`;
      if (to > today) to = today; // mes en curso: hasta hoy
      return { from: first, to };
    }
    if (selectedDay !== 'all') {
      const d = `${today.slice(0, 7)}-${String(parseInt(selectedDay, 10)).padStart(2, '0')}`;
      return { from: d, to: d };
    }
    if (timeFilter === 'today') return { from: today, to: today };
    if (timeFilter === 'week') return { from: shift(6), to: today };
    if (timeFilter === 'month') return { from: shift(29), to: today };
    return { from: '', to: '' }; // 'all' = histórico completo
  }, [timeFilter, selectedMonth, selectedDay]);

  // ── Embudo real + KPIs (Mission Control) ──────────────────────────────────
  // Se consulta al servidor (/api/analytics) para usar EXACTAMENTE el mismo motor que el informe
  // diario (api/_analytics-core.js). Refresco automático cada 60 s y al volver a la pestaña.
  const [funnelData, setFunnelData] = useState<any>(null);
  const [apiError, setApiError] = useState('');
  const [lastLoadedAt, setLastLoadedAt] = useState('');
  useEffect(() => {
    let alive = true;
    // Al cambiar de período, no dejar en pantalla las cifras del período anterior:
    // si la recarga falla o tarda, se ve "cargando..." en vez de un % congelado.
    setFunnelData(null);
    const load = () => {
      const qs = range.from ? `?from=${range.from}&to=${range.to}` : '';
      fetch(`/api/analytics${qs}`)
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d) => {
          if (!alive) return;
          setFunnelData(d);
          setApiError('');
          setLastLoadedAt(new Date().toLocaleTimeString('es-CO', { timeZone: 'America/Bogota' }));
        })
        .catch((e) => { if (alive) setApiError(String(e?.message || e)); });
    };
    load();
    const t = setInterval(load, 60000);
    const onFocus = () => load();
    if (typeof window !== 'undefined') window.addEventListener('focus', onFocus);
    return () => {
      alive = false;
      clearInterval(t);
      if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus);
    };
  }, [range.from, range.to, selectedMonth, timeFilter, selectedDay]);

  // ── Lista de sesiones SERVER-SIDE (tabla + contadores) ────────────────────
  // La suscripción Firestore del navegador traía 4.700 docs tarde/incompletos y con createdAt como
  // Timestamp: con un filtro activo la tabla quedaba en "0 de 0". /api/sessions usa la misma
  // lectura del servidor que los KPIs, con los mismos días Bogotá y el mismo filtro de pruebas.
  const [serverSessions, setServerSessions] = useState<ConversationSession[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => {
      const qs = `?limit=500${range.from ? `&from=${range.from}&to=${range.to}` : ''}`;
      fetch(`/api/sessions${qs}`)
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d) => { if (alive && Array.isArray(d.sessions)) setServerSessions(d.sessions); })
        .catch(() => { /* si falla se usa la lista local como respaldo */ });
    };
    load();
    const t = setInterval(load, 60000);
    return () => { alive = false; clearInterval(t); };
  }, [range.from, range.to, selectedMonth, timeFilter, selectedDay]);

  // La tabla y los contadores usan la lista del servidor; respaldo: la del navegador.
  const listSessions: ConversationSession[] = serverSessions ?? sessions;

  const exportToCSV = () => {
    const headers = [
      'Session ID', 'Created At', 'Last Updated', 'Brand', 'Language', 
      'Status', 'Source', 'Message Count', 'Customer Name', 'Customer Phone', 
      'Customer Email', 'Intent Category', 'Sentiment Score', 'Topics'
    ];

    const rows = filteredSessions.map(s => [
      s.id,
      s.createdAt,
      s.lastUpdated,
      s.brandId,
      s.language,
      s.status,
      s.source,
      s.analytics?.messageCount || 0,
      s.customerName || s.extractedData?.name || '',
      s.customerPhone || s.extractedData?.phone || '',
      s.customerEmail || s.extractedData?.email || '',
      s.intentCategory || '',
      s.sentimentScore || 0,
      (s.topics || []).join('; ')
    ]);

    const csvContent = [
      headers.join(','),
      ...rows.map(e => e.map(val => `"${String(val).replace(/"/g, '""')}"`).join(','))
    ].join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `unitec_chat_analytics_${timeFilter}_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const exportToJSON = () => {
    const jsonString = `data:text/json;charset=utf-8,${encodeURIComponent(
      JSON.stringify(filteredSessions, null, 2)
    )}`;
    const link = document.createElement('a');
    link.setAttribute('href', jsonString);
    link.setAttribute('download', `unitec_chat_transcripts_${timeFilter}_${Date.now()}.json`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const now = new Date();

  // "Hoy" y "en vivo" desde el SERVIDOR (una sola lectura) con respaldo local.
  const todayKey = BOG_TODAY();
  const todayKpis = funnelData?.todayKpis || null;
  const todaySessions = listSessions.filter(s => bogotaDayKey(s.createdAt) === todayKey);
  const activeNow = Number.isFinite(Number(funnelData?.activeNow)) ? Number(funnelData.activeNow) : listSessions.filter(s => s.status === 'active' || s.status === 'human_assigned').length;
  const todayTotal = todayKpis ? Number(todayKpis.total || 0) : todaySessions.length;
  const pendingInterventionsToday = todayKpis ? Number(todayKpis.humanAssisted || 0)
    : todaySessions.filter(s => s.status === 'human_requested' || s.status === 'human_assigned').length;
  const avgMsgsToday = todayKpis
    ? String(todayKpis.avgUserMessages ?? '0')
    : (todaySessions.length > 0
      ? (todaySessions.reduce((sum, s) => sum + (s.analytics?.messageCount || 0), 0) / todaySessions.length).toFixed(1)
      : '0');
  const unitecToday = todayKpis ? Number(todayKpis.byBrand?.unitec || 0) : todaySessions.filter(s => s.brandId === 'unitec').length;
  const buildingToday = todayKpis ? Number(todayKpis.byBrand?.building || 0) : todaySessions.filter(s => s.brandId === 'building').length;

  const bogotaHour = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? -1
      : parseInt(d.toLocaleTimeString('en-US', { hour: '2-digit', hour12: false, timeZone: 'America/Bogota' }), 10);
  };

  // Hourly ingestion for today
  const todayHourlyData = Array.from({ length: 24 }, (_, h) => ({
    hour: `${h.toString().padStart(2, '0')}h`,
    count: todaySessions.filter(s => bogotaHour(s.createdAt) === h).length,
  }));

  const [gaData, setGaData] = useState<{ configured: boolean; sessions?: number; totalUsers?: number; error?: string; missing?: string[]; empty?: boolean; propertyId?: string; serviceAccountEmail?: string } | null>(null);
  useEffect(() => {
    if (!range.from) { setGaData({ configured: false, error: 'sin_rango' }); return; }
    let alive = true;
    fetch(`/api/ga-visits?from=${range.from}&to=${range.to}`)
      .then((r) => r.json())
      .then((d) => { if (alive) setGaData(d); })
      .catch((e) => { if (alive) setGaData({ configured: false, error: String(e?.message || e) }); });
    return () => { alive = false; };
  }, [range.from, range.to, selectedMonth, timeFilter, selectedDay]);

  const MONTHS_SPANISH = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
  ];

  // La tabla usa EL MISMO rango que las tarjetas (antes filtraba por el mes local del navegador,
  // así que la lista y los KPIs podían mostrar períodos distintos).
  const filteredSessions = listSessions.filter(s => {
    if (!range.from) return true;
    const key = bogotaDayKey(s.createdAt);
    return key !== '' && key >= range.from && key <= range.to;
  });

  const totalSessions = filteredSessions.length;
  const humanRequested = filteredSessions.filter(s => s.status === 'human_requested').length;
  const humanAssigned = filteredSessions.filter(s => s.status === 'human_assigned').length;
  const startedChatSessions = filteredSessions.filter(s => (s.analytics?.userMessageCount || 0) > 0).length;
  const noChatSessions = filteredSessions.filter(s => (s.analytics?.messageCount || 0) === 0).length;
  // El saludo automático del bot cuenta como messageCount pero NO es interacción del usuario.
  const greetingOnlySessions = filteredSessions.filter(s =>
    (s.analytics?.messageCount || 0) > 0 && (s.analytics?.userMessageCount || 0) === 0).length;
  const conversionRate = totalSessions > 0
    ? ((startedChatSessions / totalSessions) * 100).toFixed(1)
    : '0.0';

  // Visitas reales de GA4 para el PERÍODO seleccionado (sí responde al filtro).
  // `googleAnalyticsVisits` (config/main) es un acumulado manual: se muestra solo como referencia
  // y NUNCA se usa como denominador de la conversión del período.
  const gaConfigured = !!gaData?.configured && Number.isFinite(Number(gaData?.sessions));
  const gaVisits = gaConfigured ? Number(gaData?.sessions) : null;
  const gaManual = (() => {
    const p = parseInt(String(googleAnalyticsVisits || ''), 10);
    return Number.isFinite(p) && p > 0 ? p : null;
  })();

  // Average Handling Time (AHT) — el cálculo anterior dividía `duration` (que en estas sesiones
  // viene en unidades inconsistentes) y pintaba "384m 32s / 12817.8% del estándar", un número sin
  // significado. Se retiró del panel; el KPI que lo reemplaza (Conversación real) sale del embudo.

  // Sales Contact & Quotation quantification
  // Antes esto contaba `status === 'completed'` (201 sesiones archivadas) como "contacto", así que
  // la tarjeta decía 194 mientras el servidor reportaba 34 teléfonos capturados. Ahora la tabla y
  // la tarjeta usan la MISMA evidencia: dato de contacto real o cotización pedida.
  const salesContactSessions = filteredSessions.filter(s =>
    Boolean(s.customerPhone || s.extractedData?.phone || s.customerEmail || s.extractedData?.email) ||
    s.intentCategory === 'cotizacion' ||
    s.topics?.includes('cotizacion')
  );
  const salesContactCount = salesContactSessions.length;

  // Hourly distribution for historical sessions
  const hourlyData = Array.from({ length: 24 }, (_, h) => {
    const hourStr = `${h.toString().padStart(2, '0')}:00`;
    const count = filteredSessions.filter(s => new Date(s.createdAt).getHours() === h).length;
    return { hour: hourStr, count };
  });

  // Brand distribution
  const brandDistribution = filteredSessions.reduce((acc, s) => {
    const brand = s.brandId || 'building';
    acc[brand] = (acc[brand] || 0) + 1;
    return acc;
  }, { unitec: 0, building: 0 } as Record<string, number>);

  // Sentiment analysis count
  const sentimentData = filteredSessions.reduce((acc, s) => {
    const score = s.sentimentScore || 0;
    if (score > 0.3) acc.positive++;
    else if (score < -0.3) acc.negative++;
    else acc.neutral++;
    return acc;
  }, { positive: 0, neutral: 0, negative: 0 });

  // Source distribution
  const sourceDistribution = filteredSessions.reduce((acc, s) => {
    const src = s.source || 'web';
    acc[src] = (acc[src] || 0) + 1;
    return acc;
  }, { web: 0, phone: 0, whatsapp: 0 } as Record<string, number>);

  // Top Topics
  const topTopics = filteredSessions.reduce((acc: Record<string, number>, s) => {
    (s.topics || []).forEach((topic: string) => {
      acc[topic] = (acc[topic] || 0) + 1;
    });
    return acc;
  }, {});
  const sortedTopics = Object.entries(topTopics).sort(([, a], [, b]) => b - a).slice(0, 8);

  // Intent distribution
  const intentDistribution = filteredSessions.reduce((acc, s) => {
    let intent = s.intentCategory || 'Desconocido';
    if (intent === 'unknown') intent = 'Desconocido';
    acc[intent] = (acc[intent] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  // ── KPIs del servidor: MISMA fuente que el embudo y el informe diario ──
  // Antes estas tarjetas se recalculaban en el navegador con otra definición (y otra lista de
  // sesiones de prueba), así que en la MISMA pantalla convivían 4,6% vs 4,94%, 194 contactos vs
  // 34 y 5.157 vs 4.741 sesiones. Ahora panel = informe = embudo.
  const kpi = funnelData?.kpis || null;
  const kpiNum = (k: string, fallback: number) => {
    const v = kpi ? Number(kpi[k]) : NaN;
    return Number.isFinite(v) ? v : fallback;
  };
  const kpiTotal = kpiNum('total', totalSessions);
  const kpiRealInteractions = kpiNum('realInteractions', startedChatSessions);
  const kpiInteractionRate = kpi ? Number(kpi.realInteractionRate || 0) : Number(conversionRate);
  const kpiContacts = kpiNum('contactsCaptured', salesContactCount);
  const kpiHuman = kpiNum('humanAssisted', humanRequested + humanAssigned);
  const kpiNoMessage = kpiNum('noMessage', noChatSessions);
  const kpiGreetingOnly = kpiNum('greetingOnly', greetingOnlySessions);
  const kpiRealConversations = kpi ? Number(funnelData?.funnel?.realConversations || 0) : 0;
  const kpiTestsExcluded = kpi ? Number(kpi.testsExcluded || 0) : 0;
  // Conversión del período = chats reales del período / visitas GA4 del MISMO período.
  const gaConversionRate = gaVisits ? ((kpiRealInteractions / gaVisits) * 100).toFixed(2) : '—';

  return (
    <div className="space-y-6 pb-20">
      {/* Estado de la fuente + rango efectivo (para que se vea QUÉ período se está mirando) */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
          Período: {range.from ? `${range.from} → ${range.to}` : 'histórico completo'} (hora Bogotá)
        </p>
        <p className="text-[10px] text-slate-400">
          {apiError
            ? <span className="text-red-500 font-bold">Sin datos del servidor: {apiError}</span>
            : lastLoadedAt ? `Servidor actualizado ${lastLoadedAt}` : 'Cargando…'}
        </p>
      </div>
      {apiError && (
        <div className="bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl px-4 py-2">
          No se pudo leer /api/analytics ({apiError}). Los KPIs de abajo pueden estar desactualizados.
        </div>
      )}
      {/* TODAY LIVE PANEL */}
      <div className="bg-gradient-to-br from-slate-900 to-slate-800 rounded-2xl p-6 text-white shadow-xl relative overflow-hidden">
        <div className="absolute inset-0 opacity-10" style={{ backgroundImage: 'radial-gradient(circle at 20% 50%, #22c55e 0%, transparent 50%), radial-gradient(circle at 80% 20%, #3b82f6 0%, transparent 40%)' }} />
        <div className="relative z-10">
          <div className="flex items-center justify-between mb-5">
            <div className="flex items-center gap-3">
              <div className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              <span className="text-[11px] font-black uppercase tracking-[0.2em] text-slate-300">Actividad de hoy</span>
              <span className="px-2 py-0.5 bg-red-500 rounded-full text-[9px] font-black uppercase tracking-wider text-white animate-pulse">En vivo</span>
            </div>
            <span className="text-[10px] text-slate-400">{now.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' })} · Actualizado cada 30s</span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="bg-white/10 rounded-xl p-4 backdrop-blur-sm border border-white/10">
              <div className="flex items-center gap-2 mb-1">
                <Activity size={12} className="text-emerald-400" />
                <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider">Activos Ahora (Interactuando)</span>
              </div>
              <p className="text-3xl font-black text-emerald-400">{activeNow}</p>
              <p className="text-[9px] text-slate-400 mt-1">Clientes en línea en vivo</p>
            </div>
            <div className="bg-white/10 rounded-xl p-4 backdrop-blur-sm border border-white/10">
              <div className="flex items-center gap-2 mb-1">
                <MessageSquare size={12} className="text-blue-400" />
                <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider">Ingresaron hoy</span>
              </div>
              <p className="text-3xl font-black text-blue-400">{todayTotal}</p>
              <p className="text-[9px] text-slate-400 mt-1">Total visitas del día</p>
            </div>
            <div className="bg-white/10 rounded-xl p-4 backdrop-blur-sm border border-white/10">
              <div className="flex items-center gap-2 mb-1">
                <AlertTriangle size={12} className="text-amber-400" />
                <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider">Intervenciones hoy</span>
              </div>
              <p className="text-3xl font-black text-amber-400">{pendingInterventionsToday}</p>
            </div>
            <div className="bg-white/10 rounded-xl p-4 backdrop-blur-sm border border-white/10">
              <div className="flex items-center gap-2 mb-1">
                <Zap size={12} className="text-purple-400" />
                <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider">Prom. msgs/chat</span>
              </div>
              <p className="text-3xl font-black text-purple-400">{avgMsgsToday}</p>
            </div>
          </div>
          {/* Brand split */}
          <div className="mt-4 grid grid-cols-2 gap-3">
            <div className="bg-white/5 rounded-xl p-3 flex items-center justify-between border border-white/10">
              <div className="flex items-center gap-2">
                <div className="w-2 h-2 rounded-full bg-sky-400" />
                <span className="text-[10px] font-bold text-slate-300">UNITEC hoy</span>
              </div>
              <span className="text-lg font-black text-sky-400">{unitecToday}</span>
            </div>
            <div className="bg-white/5 rounded-xl p-3 flex items-center justify-between border border-white/10">
              <div className="flex items-center gap-2">
                <div className="w-2 h-2 rounded-full bg-emerald-400" />
                <span className="text-[10px] font-bold text-slate-300">Building hoy</span>
              </div>
              <span className="text-lg font-black text-emerald-400">{buildingToday}</span>
            </div>
          </div>
        </div>
      </div>

      {/* TODAY HOURLY INGESTION */}
      <div className="bg-white p-6 rounded-2xl border border-slate-200">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-bold text-slate-800">Ingesta por hora · Hoy</h3>
          <span className="flex items-center gap-1.5 text-[10px] font-bold text-emerald-600 bg-emerald-50 px-2 py-1 rounded-full">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />EN VIVO
          </span>
        </div>
        <div className="h-44">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={todayHourlyData} barSize={14}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
              <XAxis dataKey="hour" tick={{ fontSize: 9 }} interval={3} />
              <YAxis tick={{ fontSize: 9 }} allowDecimals={false} />
              <Tooltip formatter={(v) => [v, 'Chats']} labelStyle={{ fontSize: 11 }} />
              <Bar dataKey="count" fill="#22c55e" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Time, Month, Day filter and export options for historical */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 p-4 bg-slate-50 rounded-2xl border border-slate-100">
        <div>
          <h2 className="font-bold text-slate-800 text-sm uppercase tracking-wider">Histórico de Análisis</h2>
          <p className="text-xs text-slate-500 mt-0.5">Filtre por período, mes o día y exporte los datos.</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {/* Período Rápido */}
          <div className="flex gap-1 bg-slate-200/60 rounded-xl p-1">
            {(['today', 'week', 'month', 'all'] as const).map(f => (
              <button
                key={f}
                onClick={() => setTimeFilter(f)}
                className={`px-3 py-1.5 text-[10px] font-bold uppercase rounded-lg transition-all ${timeFilter === f ? 'bg-white text-brand-600 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
              >
                {f === 'today' ? 'Hoy' : f === 'week' ? '7 días' : f === 'month' ? '30 días' : 'Todo'}
              </button>
            ))}
          </div>

          {/* Filtro por Mes */}
          <select
            value={selectedMonth}
            onChange={(e) => setSelectedMonth(e.target.value)}
            className="px-3 py-1.5 bg-white border border-slate-200 rounded-xl text-[11px] font-bold text-slate-700 focus:outline-none focus:ring-2 focus:ring-brand-500"
          >
            <option value="all">Todos los Meses</option>
            {MONTHS_SPANISH.map((m, idx) => (
              <option key={idx} value={String(idx)}>{m}</option>
            ))}
          </select>

          {/* Filtro por Día */}
          <select
            value={selectedDay}
            onChange={(e) => setSelectedDay(e.target.value)}
            className="px-3 py-1.5 bg-white border border-slate-200 rounded-xl text-[11px] font-bold text-slate-700 focus:outline-none focus:ring-2 focus:ring-brand-500"
          >
            <option value="all">Todos los Días</option>
            {Array.from({ length: 31 }, (_, i) => i + 1).map(d => (
              <option key={d} value={String(d)}>Día {d}</option>
            ))}
          </select>

          <div className="flex gap-2">
            <button 
              onClick={exportToCSV}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-emerald-600 text-white rounded-xl text-[10px] font-bold uppercase shadow-md hover:bg-emerald-700 transition-colors"
            >
              <Download size={12} />
              Exportar CSV
            </button>
            <button 
              onClick={exportToJSON}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-blue-600 text-white rounded-xl text-[10px] font-bold uppercase shadow-md hover:bg-blue-700 transition-colors"
            >
              <FileJson size={12} />
              Exportar Transcripts
            </button>
          </div>
        </div>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-4">
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center gap-2 mb-2">
            <div className="p-2 bg-sky-50 rounded-lg"><Activity size={14} className="text-sky-600" /></div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Visitas Web (GA4)</span>
          </div>
          <p className="text-2xl font-black text-slate-800">
            {gaVisits !== null
              ? gaVisits.toLocaleString('es')
              : (gaManual !== null ? gaManual.toLocaleString('es') : '—')}
          </p>
          {gaVisits !== null ? (
            gaData?.empty ? (
              <p className="text-[10px] text-amber-600 font-bold mt-1">
                propiedad GA4 {gaData?.propertyId || ''} sin datos · dar acceso al sitio real
              </p>
            ) : (
              <p className="text-[10px] text-sky-600 font-bold mt-1">{gaConversionRate}% conv. del período (GA4)</p>
            )
          ) : gaManual !== null ? (
            <p className="text-[10px] text-amber-600 font-bold mt-1">acumulado manual · no responde al filtro (GA4 sin conectar)</p>
          ) : (
            <p className="text-[10px] text-amber-600 font-bold mt-1">
              {gaData?.error === 'sin_rango' ? 'Elige un período (Hoy / 7 días / 30 días / Mes)' : 'GA4 sin conectar'}
            </p>
          )}
          {gaVisits !== null && gaData?.empty && gaData?.serviceAccountEmail && (
            <p className="text-[9px] text-slate-400 mt-1 break-all">Lector en GA4 para: {gaData.serviceAccountEmail}</p>
          )}
          {gaVisits === null && gaData?.error !== 'sin_rango' && (
            <p className="text-[9px] text-slate-400 mt-1">Para que cambie con el filtro: conectar GA4 (falta {(gaData?.missing && gaData.missing.length ? gaData.missing.join(' + ') : 'GA4_PROPERTY_ID')})</p>
          )}
        </div>
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center gap-2 mb-2">
            <div className="p-2 bg-brand-50 rounded-lg"><Users size={14} className="text-brand-600" /></div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Total Sesiones</span>
          </div>
          <p className="text-2xl font-black text-slate-800">{kpiTotal.toLocaleString('es')}</p>
          <p className="text-[10px] text-slate-500 font-bold mt-1">Sin pruebas · {kpiTestsExcluded} excluidas</p>
        </div>
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center gap-2 mb-2">
            <div className="p-2 bg-emerald-50 rounded-lg"><BarChart3 size={14} className="text-emerald-600" /></div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Interacción Real</span>
          </div>
          <p className="text-2xl font-black text-slate-800">{kpiInteractionRate}%</p>
          <p className="text-[10px] text-emerald-600 font-bold mt-1">{kpiRealInteractions} usuarios escribieron</p>
        </div>
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center gap-2 mb-2">
            <div className="p-2 bg-purple-50 rounded-lg"><Zap size={14} className="text-purple-600" /></div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Conversación Real</span>
          </div>
          <p className="text-2xl font-black text-slate-800">{kpiRealConversations}</p>
          <p className="text-[10px] text-purple-600 font-bold mt-1">Preguntaron y recibieron respuesta</p>
        </div>
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center gap-2 mb-2">
            <div className="p-2 bg-blue-50 rounded-lg"><MessageSquare size={14} className="text-blue-600" /></div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Contactos Capturados</span>
          </div>
          <p className="text-2xl font-black text-slate-800">{kpiContacts}</p>
          <p className="text-[10px] text-blue-600 font-bold mt-1">Dejaron teléfono · no son ventas cerradas</p>
        </div>
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center gap-2 mb-2">
            <div className="p-2 bg-orange-50 rounded-lg"><Phone size={14} className="text-orange-600" /></div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Asistencia Humana</span>
          </div>
          <p className="text-2xl font-black text-slate-800">{kpiHuman}</p>
        </div>
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center gap-2 mb-2">
            <div className="p-2 bg-red-50 rounded-lg"><XCircle size={14} className="text-red-500" /></div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Sin Interacción</span>
          </div>
          <p className="text-2xl font-black text-slate-800">{kpiNoMessage}</p>
        </div>
        <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex items-center gap-2 mb-2">
            <div className="p-2 bg-slate-100 rounded-lg"><MessageSquare size={14} className="text-slate-500" /></div>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Solo Saludo (bot)</span>
          </div>
          <p className="text-2xl font-black text-slate-800">{kpiGreetingOnly}</p>
          <p className="text-[10px] text-slate-500 font-bold mt-1">Abrieron y no escribieron</p>
        </div>
      </div>
      <p className="text-[10px] text-slate-400 -mt-3">
        Cifras del mismo motor que el embudo y el informe diario (<code>/api/analytics</code>) · {kpi ? 'servidor' : 'cargando…'}
      </p>

      {/* ── Embudo real: mismas cifras que el informe diario (api/_analytics-core.js) ── */}
      {funnelData?.funnel?.steps && (
        <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
            <h3 className="font-bold text-slate-800">Embudo del chatbot</h3>
            <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
              {funnelData.range?.from ? `${funnelData.range.from} → ${funnelData.range.to}` : 'todo el período'} ·
              pruebas excluidas: {funnelData.funnel.testsExcluded}
            </span>
          </div>
          <p className="text-xs text-slate-500 mb-4">
            Cada sesión se cuenta en la etapa más lejana que alcanzó. Misma fuente que el informe diario y el Excel adjunto.
          </p>
          <div className="h-72 mb-4">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={funnelData.funnel.steps.map((st: any) => ({
                  name: st.step === 'engaged' ? 'Conversación real' : String(st.label).replace(/^\d+\.\s*/, ''),
                  sesiones: st.reached,
                  pct: st.pctOfTotal,
                }))}
                layout="vertical"
                margin={{ left: 8, right: 32, top: 4, bottom: 4 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis type="number" tick={{ fontSize: 11 }} allowDecimals={false} />
                <YAxis type="category" dataKey="name" width={200} tick={{ fontSize: 10 }} />
                <Tooltip formatter={(v: any) => [`${v} sesiones`, 'Llegan']} />
                <Bar dataKey="sesiones" fill="#0f766e" radius={[0, 6, 6, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              { label: 'Iniciaron conversación', value: funnelData.funnel.wroteSomething, hint: 'Escribieron al menos un mensaje' },
              { label: 'Interacción parcial', value: funnelData.funnel.partialOnboarding, hint: 'Avanzaron y se fueron a mitad del flujo' },
              { label: 'Onboarding completo', value: funnelData.funnel.completedOnboarding, hint: 'Nombre + perfil entregados' },
              { label: 'Conversación real', value: funnelData.funnel.realConversations, hint: 'Preguntaron y recibieron respuesta' },
            ].map((k) => (
              <div key={k.label} className="p-3 rounded-xl border border-slate-200 bg-slate-50">
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">{k.label}</p>
                <p className="text-xl font-black text-slate-800">{k.value ?? 0}</p>
                <p className="text-[10px] text-slate-500">{k.hint}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Historical Hourly Chart */}
      {timeFilter !== 'today' && (
        <div className="bg-white p-6 rounded-2xl border border-slate-200">
          <h3 className="font-bold text-slate-800 mb-4">Distribución por Hora</h3>
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={hourlyData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="hour" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                <Tooltip />
                <Bar dataKey="count" fill="#3b82f6" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {/* Brand & Conversion */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white p-6 rounded-2xl border border-slate-200">
          <h3 className="font-bold text-slate-800 mb-4">Por Marca</h3>
          <div className="space-y-3">
            {[
              { label: 'UNITEC USA Design', value: brandDistribution.unitec, color: 'bg-sky-500', bg: 'bg-sky-50' },
              { label: 'Building Innovation', value: brandDistribution.building, color: 'bg-emerald-500', bg: 'bg-emerald-50' },
            ].map(b => (
              <div key={b.label} className={`flex items-center justify-between p-3 ${b.bg} rounded-xl`}>
                <div className="flex items-center gap-2">
                  <div className={`w-2 h-2 rounded-full ${b.color}`} />
                  <span className="text-sm font-medium text-slate-700">{b.label}</span>
                </div>
                <span className="font-black text-slate-800">{b.value}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white p-6 rounded-2xl border border-slate-200">
          <h3 className="font-bold text-slate-800 mb-4">Conversión</h3>
          <div className="h-48">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={[
                    { name: 'Iniciaron Chat', value: kpiRealInteractions },
                    { name: 'Sin Chatear', value: kpiNoMessage },
                  ]}
                  cx="50%" cy="50%" innerRadius={50} outerRadius={70} paddingAngle={5} dataKey="value"
                >
                  <Cell fill="#3b82f6" />
                  <Cell fill="#64748b" />
                </Pie>
                <Tooltip />
              </PieChart>
            </ResponsiveContainer>
          </div>
          <div className="flex justify-center gap-4 mt-1">
            <div className="flex items-center gap-2"><div className="w-3 h-3 rounded-full bg-[#3b82f6]" /><span className="text-xs text-slate-600">Chat ({kpiRealInteractions})</span></div>
            <div className="flex items-center gap-2"><div className="w-3 h-3 rounded-full bg-[#64748b]" /><span className="text-xs text-slate-600">Sin Chatear ({kpiNoMessage})</span></div>
          </div>
        </div>
      </div>

      {/* Sentiment & Source */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white p-6 rounded-2xl border border-slate-200">
          <h3 className="font-bold text-slate-800 mb-4">Análisis de Sentimiento</h3>
          <div className="space-y-3">
            <div className="flex items-center justify-between p-3 bg-emerald-50 rounded-xl"><span className="text-sm font-medium text-emerald-700">Positivo</span><span className="font-bold text-emerald-700">{sentimentData.positive}</span></div>
            <div className="flex items-center justify-between p-3 bg-slate-50 rounded-xl"><span className="text-sm font-medium text-slate-700">Neutral</span><span className="font-bold text-slate-700">{sentimentData.neutral}</span></div>
            <div className="flex items-center justify-between p-3 bg-red-50 rounded-xl"><span className="text-sm font-medium text-red-700">Negativo</span><span className="font-bold text-red-700">{sentimentData.negative}</span></div>
          </div>
        </div>
        <div className="bg-white p-6 rounded-2xl border border-slate-200">
          <h3 className="font-bold text-slate-800 mb-4">Fuente de Tráfico</h3>
          <div className="space-y-3">
            <div className="flex items-center justify-between p-3 bg-blue-50 rounded-xl"><span className="text-sm font-medium text-blue-700 flex items-center gap-2"><BarChart3 size={14} /> Web</span><span className="font-bold text-blue-700">{sourceDistribution.web}</span></div>
            <div className="flex items-center justify-between p-3 bg-orange-50 rounded-xl"><span className="text-sm font-medium text-orange-700 flex items-center gap-2"><Phone size={14} /> Teléfono</span><span className="font-bold text-orange-700">{sourceDistribution.phone}</span></div>
            <div className="flex items-center justify-between p-3 bg-green-50 rounded-xl"><span className="text-sm font-medium text-green-700 flex items-center gap-2"><MessageSquare size={14} /> WhatsApp</span><span className="font-bold text-green-700">{sourceDistribution.whatsapp}</span></div>
          </div>
        </div>
      </div>

      {/* Top Topics */}
      <div className="bg-white p-6 rounded-2xl border border-slate-200">
        <h3 className="font-bold text-slate-800 mb-4">Temas más Frecuentes</h3>
        {sortedTopics.length === 0 ? (
          <p className="text-sm text-slate-400">Sin datos de temas aún</p>
        ) : (
          <div className="space-y-2">
            {sortedTopics.map(([topic, count]: [string, number], index: number) => (
              <div key={topic} className="flex items-center gap-3">
                <span className="text-xs font-bold text-slate-400 w-6">{index + 1}</span>
                <div className="flex-1 bg-slate-100 rounded-full h-6 relative overflow-hidden">
                  <div className="bg-brand-500 h-full rounded-full transition-all" style={{ width: `${(count / (sortedTopics[0][1] || 1)) * 100}%` }} />
                  <span className="absolute inset-0 flex items-center px-3 text-xs font-medium text-slate-700">{topic}</span>
                </div>
                <span className="text-xs font-bold text-slate-600 w-8 text-right">{count}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Tipificación de interacciones URGENTES (seguimiento comercial — requisito del cliente) */}
      {funnelData?.dispositions && (funnelData.dispositions.typed > 0 || funnelData.dispositions.pending24h > 0) && (
        <div className="bg-white p-6 rounded-2xl border border-slate-200">
          <div className="flex items-start justify-between gap-3 mb-4">
            <div>
              <h3 className="font-bold text-slate-800">Tipificación de interacciones urgentes</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Resultado que el asesor registró en cada transferencia marcada como urgente.
              </p>
            </div>
            <div className="flex gap-2 shrink-0">
              <span className="px-3 py-1 bg-emerald-50 text-emerald-700 rounded-full text-xs font-bold">
                Conversión {funnelData.dispositions.conversionRate}%
              </span>
              {funnelData.dispositions.pending24h > 0 && (
                <span className="px-3 py-1 bg-amber-50 text-amber-700 rounded-full text-xs font-bold">
                  {funnelData.dispositions.pending24h} sin tipificar &gt;24 h
                </span>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            {Object.entries(funnelData.dispositions.counts || {})
              .sort((a: any, b: any) => b[1] - a[1])
              .map(([code, count]: any) => (
                <div key={code} className="p-3 bg-slate-50 rounded-xl">
                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">{code.replace(/_/g, ' ')}</p>
                  <p className="text-lg font-bold text-slate-800">{count}</p>
                </div>
              ))}
          </div>
          <p className="text-[11px] text-slate-400 mt-3">
            {funnelData.dispositions.typed} tipificadas · {funnelData.dispositions.legacy} cerradas antes de la regla (sin tipificar)
          </p>
        </div>
      )}

      {/* Etiquetas operativas (filtración y reporte) */}
      {funnelData?.tags && funnelData.tags.tagged > 0 && (
        <div className="bg-white p-6 rounded-2xl border border-slate-200">
          <div className="flex items-start justify-between gap-3 mb-4">
            <div>
              <h3 className="font-bold text-slate-800">Etiquetas de conversación</h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Clasificación que puso el equipo en el Monitor (Sales, Support, Complaint…).
              </p>
            </div>
            <span className="px-3 py-1 bg-slate-100 text-slate-700 rounded-full text-xs font-bold shrink-0">
              {funnelData.tags.tagged} de {funnelData.tags.total} etiquetadas
            </span>
          </div>
          <div className="space-y-2">
            {Object.entries(funnelData.tags.counts || {})
              .sort((a: any, b: any) => b[1] - a[1])
              .map(([tag, count]: any) => {
                const pct = funnelData.tags.total ? Math.round((count / funnelData.tags.total) * 100) : 0;
                return (
                  <div key={tag} className="flex items-center gap-3">
                    <span className="w-24 text-[11px] font-bold text-slate-500 capitalize">{tag}</span>
                    <div className="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden">
                      <div className="h-full bg-brand-500 rounded-full" style={{ width: `${pct}%` }} />
                    </div>
                    <span className="w-14 text-right text-xs font-bold text-slate-700">{count}</span>
                  </div>
                );
              })}
          </div>
          <p className="text-[11px] text-slate-400 mt-3">
            También puedes filtrar el Monitor por etiqueta; las etiquetas por mensaje se ven en cada burbuja.
          </p>
        </div>
      )}

      {/* Intent Distribution */}
      {Object.keys(intentDistribution).length > 0 && (
        <div className="bg-white p-6 rounded-2xl border border-slate-200">
          <h3 className="font-bold text-slate-800 mb-4">Distribución de Intenciones</h3>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
            {Object.entries(intentDistribution).map(([intent, count]) => (
              <div key={intent} className="p-3 bg-slate-50 rounded-xl">
                <p className="text-xs font-bold text-slate-400 uppercase tracking-wider">{intent}</p>
                <p className="text-lg font-bold text-slate-800">{count}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Cotizaciones y Ventas Leads List */}
      <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-6">
          <div>
            <h3 className="font-bold text-slate-800 text-base">Detalle de Cotizaciones y Contactos Comerciales</h3>
            <p className="text-xs text-slate-500 mt-0.5">Clientes que solicitaron cotización o dejaron sus datos de contacto comercial en el chat.</p>
          </div>
          <span className="self-start sm:self-center px-3 py-1 bg-brand-50 text-brand-700 text-xs font-black rounded-full uppercase tracking-wider">
            {salesContactSessions.length} Contactos
          </span>
        </div>
        
        {salesContactSessions.length === 0 ? (
          <div className="text-center py-10 text-slate-400 text-sm">No hay contactos comerciales registrados en este periodo.</div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-100">
            <table className="w-full text-sm text-left">
              <thead className="text-xs text-slate-500 uppercase bg-slate-50">
                <tr>
                  <th className="px-4 py-3">Fecha</th>
                  <th className="px-4 py-3">Cliente</th>
                  <th className="px-4 py-3">Contacto</th>
                  <th className="px-4 py-3">Tipo de Proyecto</th>
                  <th className="px-4 py-3">Presupuesto / Tiempo</th>
                  <th className="px-4 py-3">Marca</th>
                  <th className="px-4 py-3 text-right">Acciones</th>
                </tr>
              </thead>
              <tbody>
                {salesContactSessions.map((s) => {
                  const ext = s.extractedData || {};
                  const name = s.customerName || ext.name || 'Anónimo';
                  const phone = s.customerPhone || ext.phone || 'N/A';
                  const email = s.customerEmail || ext.email || 'N/A';
                  const projectType = ext.projectType || ext.profession || 'Consulta General';
                  const budget = ext.budget || 'No especificado';
                  const timeline = ext.timeline || 'N/A';
                  
                  return (
                    <tr key={s.id} className="border-b border-slate-100 hover:bg-slate-50 transition-colors">
                      <td className="px-4 py-3 text-xs text-slate-500">{new Date(s.createdAt).toLocaleDateString('es')}</td>
                      <td className="px-4 py-3">
                        <div className="font-bold text-slate-800 text-xs">{name}</div>
                        {ext.profession && <div className="text-[10px] text-slate-400 mt-0.5">{ext.profession}</div>}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600 space-y-0.5">
                        <div className="flex items-center gap-1"><span>📞</span> <span className="font-medium">{phone}</span></div>
                        {email !== 'N/A' && <div className="flex items-center gap-1 text-[10px] text-slate-400"><span>📧</span> <span>{email}</span></div>}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-700 font-semibold">{projectType}</td>
                      <td className="px-4 py-3 text-xs">
                        <div className="text-brand-600 font-bold">{budget}</div>
                        {timeline !== 'N/A' && <div className="text-[10px] text-slate-400 mt-0.5">⏳ {timeline}</div>}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <span className={`px-2 py-0.5 rounded-full text-[9px] font-black uppercase ${s.brandId === 'unitec' ? 'bg-sky-100 text-sky-700' : 'bg-emerald-100 text-emerald-700'}`}>
                          {s.brandId === 'unitec' ? 'UNITEC' : 'Building'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="flex flex-col items-end gap-1.5">
                          <button
                            onClick={() => {
                              const details = `Lead de Cotización:\n----------------------\nNombre: ${name}\nTeléfono: ${phone}\nEmail: ${email}\nTipo: ${projectType}\nPresupuesto: ${budget}\nTiempo: ${timeline}\nMarca: ${s.brandId === 'unitec' ? 'UNITEC' : 'Building Innovation'}`;
                              navigator.clipboard.writeText(details);
                              alert('Detalles de contacto copiados al portapapeles.');
                            }}
                            className="px-3 py-1 bg-slate-100 hover:bg-brand-50 hover:text-brand-600 rounded-lg text-[10px] font-bold text-slate-600 transition-all active:scale-95"
                          >
                            Copiar Ficha
                          </button>
                          <button
                            type="button"
                            onClick={() => onOpenConversation && onOpenConversation(s)}
                            title="Ir al historial de la conversación de este cliente"
                            className="inline-flex items-center gap-1 px-3 py-1 rounded-lg text-[10px] font-bold text-brand-600 bg-brand-50 hover:bg-brand-100 hover:text-brand-800 underline underline-offset-2 transition-all active:scale-95"
                          >
                            💬 Ver Conversación
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Transaction Log */}
      <div className="bg-white p-6 rounded-2xl border border-slate-200">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <h3 className="font-bold text-slate-800">Registro de Sesiones</h3>
          <span className="text-[10px] text-slate-400">
            Mostrando {Math.min(rowLimit, filteredSessions.length)} de {filteredSessions.length} · clic en la fila para abrir el chat
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="text-xs text-slate-500 uppercase bg-slate-50">
              <tr>
                <th className="px-4 py-3">Fecha</th>
                <th className="px-4 py-3">ID Sesión</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3">Marca</th>
                <th className="px-4 py-3">Fuente</th>
                <th className="px-4 py-3">Mensajes</th>
                <th className="px-4 py-3 text-right">Abrir</th>
              </tr>
            </thead>
            <tbody>
              {filteredSessions.slice(0, rowLimit).map((s) => (
                <tr
                  key={s.id}
                  onClick={() => onOpenConversation && onOpenConversation(s)}
                  className="border-b border-slate-100 hover:bg-brand-50/50 cursor-pointer transition-colors"
                  title="Abrir esta conversación"
                >
                  <td className="px-4 py-3 text-xs">{new Date(s.createdAt).toLocaleString('es')}</td>
                  <td className="px-4 py-3 text-brand-600 font-medium text-xs">{s.id ? s.id.slice(-10) : '—'}</td>
                  <td className="px-4 py-3">
                    <span className={`px-2 py-1 rounded-full text-[10px] uppercase font-bold ${
                      s.status === 'active' ? 'bg-emerald-100 text-emerald-700' :
                      s.status === 'completed' ? 'bg-slate-100 text-slate-600' :
                      s.status === 'human_requested' ? 'bg-amber-100 text-amber-700' :
                      s.status === 'human_assigned' ? 'bg-blue-100 text-blue-700' :
                      'bg-red-100 text-red-700'
                    }`}>
                      {s.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs">{s.brandId}</td>
                  <td className="px-4 py-3 text-xs">{s.source}</td>
                  <td className="px-4 py-3 text-xs font-bold">{s.analytics?.messageCount || s.messages?.length || 0}</td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); onOpenConversation && onOpenConversation(s); }}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-bold text-brand-600 bg-brand-50 hover:bg-brand-100 transition-all"
                    >
                      💬 Ver
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {filteredSessions.length > rowLimit && (
          <div className="pt-3 text-center">
            <button
              onClick={() => setRowLimit((n) => n + 300)}
              className="px-3 py-1.5 rounded-lg bg-slate-100 text-slate-600 text-[10px] font-bold uppercase hover:bg-slate-200"
            >
              Mostrar 300 más ({filteredSessions.length - rowLimit} restantes)
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

export default AnalyticsDashboard;





