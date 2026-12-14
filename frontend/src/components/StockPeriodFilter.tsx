/**
 * WMS Kiwkiw - Período da aba Meu Estoque (14/12/2026)
 * Todo o período, um ou vários meses, ou De/Até. As escolhas ficam num rascunho
 * até "Aplicar", para marcar vários meses com uma consulta só.
 */

import { useState } from 'react';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import { todayBrasiliaStr } from '../timezone';

/** months: ['2026-09', ...] ordenado. */
export type StockPeriod =
  | { kind: 'all' }
  | { kind: 'months'; months: string[] }
  | { kind: 'range'; from: string; to: string };

const MONTHS = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

const br = (s: string) => `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}`;

function lastDay(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

/** Formato do servidor: 'AAAA-MM-DD:AAAA-MM-DD,...'. undefined = sem período. */
export function periodParam(p: StockPeriod): string | undefined {
  if (p.kind === 'all') return undefined;
  if (p.kind === 'range') return `${p.from}:${p.to}`;
  return p.months.map(m => `${m}-01:${lastDay(m)}`).join(',');
}

export function periodLabel(p: StockPeriod): string {
  if (p.kind === 'all') return 'Todo o período';
  if (p.kind === 'range') return p.from === p.to ? br(p.from) : `${br(p.from)} a ${br(p.to)}`;
  return p.months.map(m => `${MONTHS[Number(m.slice(5)) - 1]}/${m.slice(0, 4)}`).join(', ');
}

/** De quando é o saldo mostrado: o último dia do período, nunca depois de hoje. */
export function periodBalanceDate(p: StockPeriod): string {
  const today = todayBrasiliaStr();
  if (p.kind === 'all') return 'hoje';
  const end = p.kind === 'range' ? p.to : lastDay(p.months[p.months.length - 1]);
  return end >= today ? 'hoje' : br(end);
}

const chip = (active: boolean) =>
  `px-2.5 py-1.5 rounded-lg text-xs font-medium border transition whitespace-nowrap disabled:opacity-35 disabled:cursor-not-allowed ${
    active
      ? 'bg-violet-600 border-violet-500 text-white'
      : 'bg-surface-2 border-line text-t3 hover:text-t1 hover:border-line-strong'}`;

export default function StockPeriodFilter({ value, onChange }: {
  value: StockPeriod;
  onChange: (p: StockPeriod) => void;
}) {
  const today = todayBrasiliaStr();
  const thisMonth = today.slice(0, 7);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'months' | 'range'>('months');
  const [months, setMonths] = useState<string[]>([]);
  const [from, setFrom] = useState(`${thisMonth}-01`);
  const [to, setTo] = useState(today);
  const [year, setYear] = useState(Number(today.slice(0, 4)));

  // Abre sempre com o que está valendo na tela, não com um rascunho abandonado.
  const toggle = () => {
    if (!open) {
      setMonths(value.kind === 'months' ? value.months : []);
      if (value.kind === 'range') { setFrom(value.from); setTo(value.to); }
      if (value.kind !== 'all') setMode(value.kind);
      if (value.kind === 'months') setYear(Number(value.months[value.months.length - 1].slice(0, 4)));
    }
    setOpen(o => !o);
  };

  const commit = (p: StockPeriod) => { onChange(p); setOpen(false); };
  const rangeOk = !!from && !!to && from <= to;
  const canApply = mode === 'months' ? months.length > 0 : rangeOk;
  const apply = () => commit(mode === 'months' ? { kind: 'months', months } : { kind: 'range', from, to });

  const inputCls =
    'border border-line rounded-lg px-2.5 py-1.5 text-xs outline-none focus:ring-2 focus:ring-violet-500 text-t2 bg-surface-2';

  return (
    <div className="bg-surface/60 border border-line-soft rounded-xl">
      <div className="flex items-center gap-2 px-3.5 py-2.5">
        <button onClick={toggle} aria-expanded={open} className="flex items-center gap-2 flex-1 min-w-0 text-left">
          <CalendarDays size={14} className="text-brand flex-shrink-0" />
          <span className="text-[11px] font-semibold text-t4 uppercase tracking-wide">Período</span>
          <span className="text-sm font-semibold text-t1 min-w-0">{periodLabel(value)}</span>
          {open ? <ChevronUp size={14} className="text-t4 flex-shrink-0" /> : <ChevronDown size={14} className="text-t4 flex-shrink-0" />}
        </button>
        {value.kind !== 'all' && (
          <button onClick={() => commit({ kind: 'all' })} className="text-[11px] text-t4 hover:text-bad underline whitespace-nowrap">
            Ver todo o período
          </button>
        )}
      </div>

      {open && (
        <div className="border-t border-line-soft px-3.5 py-3 space-y-3">
          <div className="flex gap-1.5">
            <button className={chip(mode === 'months')} onClick={() => setMode('months')}>Por mês</button>
            <button className={chip(mode === 'range')} onClick={() => setMode('range')}>De / Até</button>
          </div>

          {mode === 'months' ? (
            <div className="space-y-2 max-w-md">
              <div className="flex items-center gap-3">
                <button aria-label="Ano anterior" onClick={() => setYear(y => y - 1)} disabled={year <= 2015}
                  className="p-1 text-t3 hover:text-t1 disabled:opacity-30"><ChevronLeft size={16} /></button>
                <span className="text-sm font-bold text-t1 tabular-nums">{year}</span>
                <button aria-label="Próximo ano" onClick={() => setYear(y => y + 1)} disabled={year >= Number(today.slice(0, 4))}
                  className="p-1 text-t3 hover:text-t1 disabled:opacity-30"><ChevronRight size={16} /></button>
                <span className="text-[11px] text-t4">Pode marcar mais de um</span>
              </div>
              <div className="grid grid-cols-3 sm:grid-cols-4 gap-1.5">
                {MONTHS.map((name, i) => {
                  const id = `${year}-${String(i + 1).padStart(2, '0')}`;
                  const on = months.includes(id);
                  return (
                    <button key={id} className={chip(on)} disabled={id > thisMonth} aria-pressed={on}
                      onClick={() => setMonths(ms => on ? ms.filter(m => m !== id) : [...ms, id].sort())}>
                      {name}
                    </button>
                  );
                })}
              </div>
              {months.length > 0 && (
                <p className="text-[11px] text-t3">Marcado: {periodLabel({ kind: 'months', months })}</p>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs text-t4">De</span>
                <input type="date" aria-label="Data inicial" value={from} onChange={e => setFrom(e.target.value)} className={inputCls} />
                <span className="text-xs text-t4">até</span>
                <input type="date" aria-label="Data final" value={to} onChange={e => setTo(e.target.value)} className={inputCls} />
              </div>
              {!rangeOk && <p className="text-[11px] text-bad">Escolha as duas datas, com a inicial antes da final.</p>}
            </div>
          )}

          <button onClick={apply} disabled={!canApply}
            className="px-4 py-2 rounded-lg text-xs font-semibold text-white bg-violet-600 hover:bg-violet-500 disabled:opacity-40 disabled:cursor-not-allowed transition">
            Aplicar
          </button>
        </div>
      )}
    </div>
  );
}
