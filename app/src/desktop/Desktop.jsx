// The desktop layout: Photoshop's arrangement with a quieter look. Menus on top, the current
// tool's settings under them, a tool rail on the left, panels on the right, transport below.
// Menus, panels and the tank's right-click menu are all drawn from features.js.
import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Code, Copy, FastForward, PanelLeftClose, PanelLeftOpen, PanelRight, PanelRightClose, PanelRightOpen, Pause, Play, Printer, Redo2, Share2, Trash2, Undo2, X } from 'lucide-react';
import { FREEZE_INFO_KEY, FreezeIcon, GROUPS, INFO, NEEDS, SPEEDS, iconFor, toolDef } from '../ui/controls.js';
import { ACTIONS, FIXED, MENU_ORDER, SECTIONS } from '../ui/features.js';
import { Button, IconButton, InfoTip, Swatches, cx } from '../ui/widgets.jsx';
import { CreatureChat, ExamplesList, FoldedSettings, FreezeBanner, InkDrop, ScriptBody, TankArea, ToolHint, ToolSettings } from '../ui/parts.jsx';
import { SECTION_ICONS, SectionBody, ViscositySlider, applies, sectionsFor } from '../ui/sections.jsx';
import { CommandPalette, ContextMenu, Notice, useCommands, useShortcuts } from '../ui/commands.jsx';
import { CreditsDialog } from '../ui/credits.jsx';
import { PatternsDialog } from '../ui/patterns.jsx';
import { OnAirBanner, OnAirControl } from '../ui/OnAir.jsx';

export function ViewSwitch({ view, onChange }) {
  return (
    <div role="radiogroup" aria-label="View" className="flex rounded-md bg-ink-800 p-0.5 text-xs">
      {['simple', 'advanced'].map((v) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={view === v}
          onClick={() => onChange(v)}
          className={cx(
            'rounded px-2.5 py-1 capitalize transition-colors focus-visible:outline-2 focus-visible:outline-gilt',
            view === v ? 'bg-ink-600 text-ink-100' : 'text-ink-400 hover:text-ink-100',
          )}
        >
          {v}
        </button>
      ))}
    </div>
  );
}

function useDismiss(open, close) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const out = (e) => { if (!ref.current?.contains(e.target)) close(); };
    const key = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('pointerdown', out);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', out); document.removeEventListener('keydown', key); };
  }, [open, close]);
  return ref;
}

export function MenuBar({ tank, commands, panelsOpen, onPanels }) {
  const { state } = tank;
  const [open, setOpen] = useState(null);
  const ref = useDismiss(open !== null, () => setOpen(null));
  const menus = MENU_ORDER.map((m) => ({ label: m, items: ACTIONS.filter((a) => a.menu === m && commands.available(a)) }));
  return (
    <header className="flex h-10 shrink-0 items-center gap-1 border-b border-ink-700 bg-ink-900 px-2">
      <span className="mr-3 flex items-center gap-1.5 pl-1 text-sm font-semibold tracking-tight">
        <InkDrop size={18} /> Marbler
      </span>
      <nav ref={ref} aria-label="Menus" className="flex">
        {menus.map((m, i) => (
          <div key={m.label} className="relative">
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={open === i}
              onClick={() => setOpen(open === i ? null : i)}
              onPointerEnter={() => open !== null && setOpen(i)}
              className={cx('rounded px-2.5 py-1 text-xs', open === i ? 'bg-ink-700 text-ink-100' : 'text-ink-300 hover:text-ink-100')}
            >
              {m.label}
            </button>
            {open === i && (
              <div role="menu" className="absolute left-0 top-8 z-50 min-w-56 rounded-lg border border-ink-600 bg-ink-850 py-1 shadow-2xl">
                {m.items.map((a) => (
                  <button
                    key={a.id} type="button" role="menuitem"
                    onClick={() => { setOpen(null); commands.run(a.id); }}
                    className="flex w-full items-center gap-6 px-3 py-1.5 text-left text-xs text-ink-100 hover:bg-ink-700"
                  >
                    {a.menuLabel ?? a.label}
                    {a.shortcut && <span className="ml-auto font-mono text-ink-400">{a.shortcut}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
        <div className="relative">
          <button
            type="button" aria-haspopup="menu" aria-expanded={open === 'examples'}
            onClick={() => setOpen(open === 'examples' ? null : 'examples')}
            onPointerEnter={() => open !== null && setOpen('examples')}
            className={cx('rounded px-2.5 py-1 text-xs', open === 'examples' ? 'bg-ink-700 text-ink-100' : 'text-ink-300 hover:text-ink-100')}
          >
            Examples
          </button>
          {open === 'examples' && (
            <div role="menu" aria-label="Examples" className="scroll-thin absolute left-0 top-8 z-50 max-h-[calc(100dvh-3.5rem)] w-72 overflow-y-auto overscroll-contain rounded-lg border border-ink-600 bg-ink-850 p-1 shadow-2xl">
              <ExamplesList current={state.example} onPick={(name) => { setOpen(null); tank.dispatch({ type: 'example', name }); }} />
            </div>
          )}
        </div>
      </nav>
      <span className="mx-2 h-5 w-px bg-ink-700" />
      <IconButton size="sm" label="Undo (⌘Z)" onClick={() => commands.run('undo')} disabled={state.historyAt === 0}><Undo2 size={15} /></IconButton>
      <IconButton size="sm" label="Redo (⇧⌘Z)" onClick={() => commands.run('redo')} disabled={state.historyAt === state.history.length}><Redo2 size={15} /></IconButton>
      <span className="flex-1" />
      <OnAirControl remote={tank.remote} />
      <button
        type="button" onClick={() => commands.run('commandPalette')}
        className="mr-2 flex h-7 items-center gap-6 rounded-md border border-ink-700 px-2 text-xs text-ink-400 hover:text-ink-100"
      >
        Find a command <span className="font-mono">⌘K</span>
      </button>
      <IconButton size="sm" label={panelsOpen ? 'Hide the panels' : 'Show the panels'} active={panelsOpen} onClick={onPanels} className="mr-1"><PanelRight size={15} /></IconButton>
      {state.view === 'advanced' && (
        <Button onClick={() => commands.run('toggleScript')} className={state.drawer ? 'border-gilt' : ''}>
          <Code size={13} /> Script
        </Button>
      )}
      <ViewSwitch view={state.view} onChange={(view) => commands.run(view === 'simple' ? 'viewSimple' : 'viewAdvanced')} />
    </header>
  );
}

// A row that scrolls sideways when its settings don't fit, and says so: a fade and an arrow at
// whichever edge has more, which scrolls that way when pressed (#30: at 1440 px a full Full rake
// bar hid its Direction buttons behind a scrollbar too thin to notice).
function ScrollRow({ children, className, innerClassName, deps = [] }) {
  const box = useRef(null);
  const [more, setMore] = useState({ left: false, right: false });
  const check = () => {
    const b = box.current;
    if (!b) return;
    const left = b.scrollLeft > 2, right = b.scrollLeft + b.clientWidth < b.scrollWidth - 2;
    setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
  };
  useEffect(() => {
    check();
    const ro = new ResizeObserver(check);
    if (box.current) { ro.observe(box.current); if (box.current.firstElementChild) ro.observe(box.current.firstElementChild); }
    return () => ro.disconnect();
  }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  const nudge = (dir) => box.current?.scrollBy({ left: dir * box.current.clientWidth * 0.8, behavior: 'smooth' });
  const edge = (side) => (
    <button
      type="button" aria-label={side === 'right' ? 'More settings to the right' : 'More settings to the left'}
      onClick={() => nudge(side === 'right' ? 1 : -1)}
      className={cx('absolute inset-y-0 z-10 flex w-8 items-center justify-center text-ink-200 hover:text-ink-50',
        side === 'right' ? 'right-0 bg-gradient-to-l' : 'left-0 bg-gradient-to-r', 'from-ink-900 via-ink-900/80 to-transparent')}
    >
      {side === 'right' ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
    </button>
  );
  return (
    <div className={cx('relative', className)}>
      <div ref={box} onScroll={check} className={cx('scroll-thin h-full overflow-x-auto', innerClassName)}>{children}</div>
      {more.left && edge('left')}
      {more.right && edge('right')}
    </div>
  );
}

// The current tool's settings. Two rows tall, so the tank doesn't jump when the tool changes; the
// chevron folds them to one line of icons and values, every setting still live, giving the tank the
// room (kept for the session). The
// tool's name is at the left with its button underneath, the one place to look to make a
// whole-tank tool go.
const FOLD_KEY = 'marbler.optionsFolded';
export function OptionsBar({ tank }) {
  const { state, palette, dispatch, applyTool } = tank;
  const def = toolDef(state.tool);
  const Icon = iconFor(state.tool);
  const [folded, setFolded] = useState(() => sessionStorage.getItem(FOLD_KEY) === '1');
  const fold = (on) => { setFolded(on); sessionStorage.setItem(FOLD_KEY, on ? '1' : '0'); };
  const chevron = (
    <IconButton size="sm" label={folded ? 'Show the tool settings' : 'Fold the tool settings to one line'} onClick={() => fold(!folded)} className="shrink-0 self-start">
      {folded ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
    </IconButton>
  );
  if (folded) {
    return (
      <div className="flex h-12 shrink-0 items-center gap-4 border-b border-ink-700 bg-ink-900/70 px-4">
        <span className="flex w-32 shrink-0 items-center gap-2 text-sm font-medium"><Icon size={16} className="shrink-0 text-gilt" /> <span className="truncate">{def.label}</span></span>
        {def.whole && <Button primary onClick={applyTool} className="shrink-0"><Play size={12} /> {def.label}</Button>}
        {def.color && (
          <div className="shrink-0"><Swatches palette={palette} ink={state.ink} custom={state.inkNow?.rgb} onPick={(ink) => dispatch({ type: 'set', patch: { ink } })} /></div>
        )}
        <ScrollRow className="min-w-0 flex-1" deps={[state.tool, state.view]}><FoldedSettings tank={tank} /></ScrollRow>
        <div className="ml-auto flex items-center">{chevron}</div>
      </div>
    );
  }
  return (
    <div className="flex h-[128px] shrink-0 items-start gap-5 border-b border-ink-700 bg-ink-900/70 px-4 py-2">
      <div className="flex w-32 shrink-0 flex-col gap-3 pt-1">
        <span className="flex items-center gap-2 text-sm font-medium"><Icon size={16} className="shrink-0 text-gilt" /> <span className="truncate">{def.label}</span></span>
        {def.whole && <Button primary onClick={applyTool} className="self-start"><Play size={12} /> {def.label}</Button>}
      </div>
      {def.color && (
        <div className="shrink-0 pt-1"><Swatches palette={palette} ink={state.ink} custom={state.inkNow?.rgb} onPick={(ink) => dispatch({ type: 'set', patch: { ink } })} /></div>
      )}
      <ScrollRow className="h-full min-w-0 flex-1" innerClassName="overflow-y-hidden" deps={[state.tool, state.view]}><ToolSettings tank={tank} /></ScrollRow>
      {chevron}
    </div>
  );
}

// Tools by group. Tools the simulator can't use are hidden. Freeze sits under Lift as a mode,
// since it works alongside whichever tool is chosen. The rail widens to show each tool's name and
// its (i), taking the room from the space around the tank; the choice is kept for next time.
const RAIL_KEY = 'marbler.railWide';
export function ToolRail({ tank, local }) {
  const { state, dispatch } = tank;
  const [wide, setWide] = useState(() => localStorage.getItem(RAIL_KEY) === '1');
  const widen = (on) => { setWide(on); localStorage.setItem(RAIL_KEY, on ? '1' : '0'); };
  const usable = (t) => !NEEDS[t] || applies({ when: NEEDS[t] }, state, local);
  const freezing = state.freezeMode !== 'off';
  const row = (key, { label, Icon, active, onClick, info, className }) => (wide ? (
    <div key={key} className="flex w-full items-center gap-0.5 pr-1">
      <button
        type="button" aria-pressed={active} onClick={onClick}
        className={cx('flex h-8 min-w-0 flex-1 items-center gap-2.5 rounded-md px-2 text-left text-xs focus-visible:outline-2 focus-visible:outline-gilt',
          active ? 'bg-ink-700 text-gilt-soft' : 'text-ink-300 hover:bg-ink-800 hover:text-ink-100', className)}
      >
        <Icon size={17} className="shrink-0" />
        <span className="truncate">{label}</span>
      </button>
      <InfoTip text={info} label={label} />
    </div>
  ) : (
    <IconButton key={key} size="rail" label={label} active={active} onClick={onClick} className={className}>
      <Icon size={17} />
    </IconButton>
  ));
  return (
    <nav aria-label="Tools" className={cx('scroll-thin flex shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-ink-700 bg-ink-900 py-2', wide ? 'w-48 items-stretch px-1.5' : 'w-14 items-center')}>
      <IconButton size="sm" label={wide ? 'Show icons only' : 'Show tool names'} onClick={() => widen(!wide)} className={wide ? 'self-end' : ''}>
        {wide ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
      </IconButton>
      {GROUPS.map((g) => (
        <div key={g.id} className={cx('flex flex-col gap-0.5 border-t border-ink-700 pt-1.5 mt-1', wide ? 'items-stretch' : 'items-center')}>
          <span className={cx('mb-0.5 text-[10px] uppercase tracking-wider text-ink-400', wide ? 'px-2' : '[@media(max-height:860px)]:hidden')}>{g.label}</span>
          {g.tools.filter(usable).map((t) => row(t, {
            label: toolDef(t).label, Icon: iconFor(t), active: state.tool === t,
            onClick: () => dispatch({ type: 'tool', tool: t }), info: INFO[`tool.${t}`] ?? INFO[t],
          }))}
          {g.id === 'lift' && applies({ when: 'freeze' }, state, local) && row('freeze', {
            label: freezing ? 'Stop freezing' : 'Freeze ink', Icon: FreezeIcon, active: freezing,
            onClick: () => dispatch({ type: 'set', patch: { freezeMode: freezing ? 'off' : 'freeze' } }),
            info: INFO[FREEZE_INFO_KEY], className: freezing ? 'text-sky-200' : '',
          })}
        </div>
      ))}
    </nav>
  );
}

// The right-hand panels: every section features.js places there, each one collapsible.
export function Panels({ tank, commands, local, floating, onHide }) {
  const { state } = tank;
  const [shut, setShut] = useState(() => new Set(['history', 'detail', 'export']));
  const toggle = (id) => setShut((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <aside
      aria-label="Panels"
      className={cx(
        'scroll-thin w-72 shrink-0 overflow-y-auto border-l border-ink-700 bg-ink-900',
        floating && 'absolute inset-y-0 right-0 z-30 shadow-2xl',
      )}
    >
      {onHide && (
        <div className="flex justify-end border-b border-ink-700 px-1.5 py-1">
          <IconButton size="sm" label="Hide the panels" onClick={onHide}><PanelRightClose size={15} /></IconButton>
        </div>
      )}
      {sectionsFor('panel', 'desktop', state, local).map((section) => {
        const Icon = SECTION_ICONS[section.icon];
        const open = !shut.has(section.id);
        return (
          <section key={section.id} className="border-b border-ink-700">
            <h2>
              <button
                type="button" aria-expanded={open} onClick={() => toggle(section.id)}
                className="flex w-full items-center gap-1.5 px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-ink-400 hover:text-ink-100"
              >
                <ChevronRight size={12} className={cx('transition-transform', open && 'rotate-90')} />
                {Icon && <Icon size={12} />}{section.label}
              </button>
            </h2>
            {open && <div className="px-3 pb-3"><SectionBody section={section} tank={tank} run={commands.run} local={local} /></div>}
          </section>
        );
      })}
    </aside>
  );
}

const visc = FIXED.find((c) => c.id === 'visc');

// Time and shapes, with the point-limit warning first so it shows even when the line is short.
// The full line, with points, active and queued, is in its tooltip.
export function Stats({ state }) {
  const st = state.stats;
  const full = `t ${state.time.toFixed(1)} s · ${state.shapes} shapes${st ? ` · ${st.points.toLocaleString()} points · ${st.active} active · ${st.queued} queued${st.bathMoving ? ' · bath still moving' : ''}` : ''}`;
  return (
    <span title={full} className="flex shrink-0 items-center gap-2 pl-3 font-mono text-xs tabular-nums text-ink-400">
      {st?.warn && <span className="max-w-64 truncate rounded bg-amber-500/15 px-1.5 py-0.5 font-sans text-amber-300" title={st.warn}>{st.warn}</span>}
      {st?.snapshots && <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-sans text-sky-300">{st.snapshots}</span>}
      t {state.time.toFixed(1)} s · {state.shapes} shapes
    </span>
  );
}

export function TransportBar({ tank, commands }) {
  const { state, dispatch } = tank;
  const s = state.settings;
  return (
    <footer className="flex h-12 shrink-0 items-center gap-2 border-t border-ink-700 bg-ink-900 px-3">
      <IconButton label={state.playing ? 'Pause (Space)' : 'Play (Space)'} onClick={() => commands.run('play')}>
        {state.playing ? <Pause size={18} /> : <Play size={18} />}
      </IconButton>
      <IconButton label="Finish now" onClick={() => commands.run('finish')}><FastForward size={18} /></IconButton>
      {applies({ when: 'calm' }, state, false) && (
        <span className="flex items-center gap-1">
          <Button className="whitespace-nowrap" onClick={() => commands.run('calm')}>Let it settle</Button>
          <InfoTip text={INFO.calm} label="Let it settle" />
        </span>
      )}
      <div role="radiogroup" aria-label="Speed" className="flex rounded-md bg-ink-800 p-0.5 text-xs">
        {SPEEDS.map((v) => (
          <button
            key={v} type="button" role="radio" aria-checked={s.speed === v} onClick={() => dispatch({ type: 'setting', key: 'speed', value: v })}
            className={cx('rounded px-2 py-0.5 font-mono', s.speed === v ? 'bg-ink-600 text-ink-100' : 'text-ink-400 hover:text-ink-100')}
          >
            {v}×
          </button>
        ))}
      </div>
      <span className="mx-1 h-6 w-px bg-ink-700" />
      <IconButton label="Undo (⌘Z)" onClick={() => commands.run('undo')} disabled={state.historyAt === 0}><Undo2 size={17} /></IconButton>
      <IconButton label="Redo (⇧⌘Z)" onClick={() => commands.run('redo')} disabled={state.historyAt === state.history.length}><Redo2 size={17} /></IconButton>
      <IconButton label="Clear tank" onClick={() => commands.run('clear')}><Trash2 size={17} /></IconButton>
      <span className="mx-1 h-6 w-px bg-ink-700" />
      <ViscositySlider c={visc} value={s.visc} info={INFO.viscosity} onChange={(value) => dispatch({ type: 'setting', key: 'visc', value })} />
      <span className="flex-1" />
      <span className="hidden min-w-0 xl:flex"><ToolHint tool={state.tool} /></span>
      <Stats state={state} />
      <Button primary className="ml-2" onClick={() => commands.run('pull')}><Printer size={13} /> Pull</Button>
    </footer>
  );
}

// Slides in from the right, resizable by its left edge. The tank shrinks to sit beside it.
export function ScriptDrawer({ tank, commands }) {
  const [width, setWidth] = useState(440);
  const drag = (e) => {
    const start = e.clientX;
    const was = width;
    const move = (ev) => setWidth(Math.min(900, Math.max(320, was + start - ev.clientX)));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  return (
    <aside aria-label="Script" style={{ width }} className="relative flex shrink-0 flex-col gap-3 border-l border-ink-700 bg-ink-900 p-3">
      <div
        role="separator" aria-orientation="vertical" aria-label="Resize script drawer"
        onPointerDown={drag}
        className="absolute inset-y-0 -left-1 w-2 cursor-col-resize hover:bg-gilt/30"
      />
      <div className="flex items-center gap-2">
        <Code size={14} className="text-gilt" />
        <h2 className="text-sm font-medium">Script</h2>
        <span className="text-xs text-ink-400">⌘↵ runs it</span>
        <span className="flex-1" />
        <IconButton size="sm" label="Close script" onClick={() => commands.run('toggleScript')}><X size={14} /></IconButton>
      </div>
      <ScriptBody tank={tank} onRun={() => commands.run('runScript')} onCapture={() => commands.run('copySession')} />
    </aside>
  );
}

// What Carra Jean says while a tool is moving the ink, by the engine's name for it.
const WORKING = {
  rake: 'Raking', jiggle: 'Jiggling', wriggle: 'Wriggling', stir: 'Stirring', vortex: 'Swirling', air: 'Blowing',
  erase: 'Lifting ink', shift: 'Moving the bath', turn: 'Turning the bath', hearts: 'Pulling hearts',
};

export function Creature({ tank, local }) {
  const { state, dispatch } = tank;
  const set = (creature) => dispatch({ type: 'set', patch: { creature } });
  const held = state.stats?.held ?? 0;
  const working = state.stats?.working;
  // A clock while any ink is still moving; just an indicator, so nothing waits on her.
  const waiting = Boolean(state.stats?.moving) || held > 0;
  const waitingText = held > 0
    ? `Waiting for the ink to settle${held > 1 ? ` (${held} actions)` : ''}…`
    : working ? `${WORKING[working] ?? 'Working'}…` : 'Ink still moving…';
  return (
    <div className="absolute bottom-4 left-4 z-40">
      {state.creature
        ? (
          <div className="h-96 w-80 overflow-hidden rounded-xl border border-ink-600 bg-ink-900 shadow-2xl">
            <CreatureChat onClose={() => set(false)} tank={tank} local={local} />
          </div>
        )
        : (
          <div className="flex items-center gap-2">
            <button type="button" aria-label={waiting ? `Ask Carra Jean. ${waitingText}` : 'Ask Carra Jean'} title={waiting ? waitingText : 'Ask Carra Jean'} onClick={() => set(true)} className="rounded-full p-1 transition-transform hover:scale-110 focus-visible:outline-2 focus-visible:outline-gilt">
              <InkDrop size={44} waiting={waiting} />
            </button>
            {waiting && <span role="status" className="rounded-full border border-ink-600 bg-ink-900/90 px-2.5 py-1 text-xs text-ink-100 shadow">{waitingText}</span>}
          </div>
        )}
    </div>
  );
}

// A pulled print or finished print, large, with Save and (for kept pulls) Delete.
// Share through the device's own share sheet (Messages, Photos, mail and so on) where the browser
// can share files, as phones and Safari can; otherwise copy the picture, where it can do that.
const canShareFiles = () => {
  try { return Boolean(navigator.canShare?.({ files: [new File([new Blob()], 'x.png', { type: 'image/png' })] })); } catch { return false; }
};
function ShareButton({ blob, title }) {
  const [said, setSaid] = useState(null);
  const file = () => new File([blob], `marbler-${Date.now()}.png`, { type: 'image/png' });
  if (canShareFiles()) {
    return (
      <Button primary onClick={() => navigator.share({ files: [file()], title: 'Marbler', text: title && title !== 'The print' ? title : 'Made in Marbler' }).catch(() => {})}>
        <Share2 size={12} /> Share
      </Button>
    );
  }
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return null;
  return (
    <Button onClick={() => navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(() => setSaid('Copied'), () => setSaid('Couldn\'t copy'))}>
      <Copy size={12} /> {said ?? 'Copy image'}
    </Button>
  );
}

function Viewer({ tank }) {
  const { viewer } = tank.state;
  const close = () => tank.dispatch({ type: 'closeViewer' });
  useEffect(() => {
    const key = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div role="dialog" aria-label={viewer.title ?? 'The print'} className="flex max-h-full max-w-full flex-col gap-3 rounded-xl border border-ink-600 bg-ink-900 p-3 shadow-2xl">
        <img src={viewer.url} alt={viewer.title ?? 'The print'} className="min-h-0 max-w-[80vw] flex-1 rounded object-contain" style={{ maxHeight: '75vh' }} />
        <div className="flex gap-2">
          <ShareButton blob={viewer.blob} title={viewer.title} />
          <Button primary={!canShareFiles()} onClick={() => tank.dispatch({ type: 'savePull', blob: viewer.blob, date: viewer.date })}>Save PNG</Button>
          {viewer.id != null && <Button onClick={() => tank.dispatch({ type: 'deletePull', id: viewer.id })}>Delete</Button>}
          <span className="flex-1" />
          <Button onClick={close}>Close</Button>
        </div>
      </div>
    </div>
  );
}

// A window for a section that features.js places in a modal, such as Palettes. Escape, the close
// button or a press outside closes it.
function SectionDialog({ section, tank, commands, local, onClose }) {
  useEffect(() => {
    // An open dropdown or tip inside takes Escape first.
    const key = (e) => { if (e.key === 'Escape' && !document.querySelector('[role=listbox],[role=tooltip]')) onClose(); };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={section.label} className="flex max-h-full w-full max-w-md flex-col rounded-xl border border-ink-600 bg-ink-900 shadow-2xl">
        <div className="flex items-center gap-2 border-b border-ink-700 px-4 py-2.5">
          <span className="text-sm font-medium">{section.label}</span>
          <span className="flex-1" />
          <IconButton size="sm" label="Close" onClick={onClose}><X size={14} /></IconButton>
        </div>
        <div className="scroll-thin overflow-y-auto p-4">
          <SectionBody section={section} tank={tank} run={commands.run} local={local} />
        </div>
      </div>
    </div>
  );
}

// What every layout needs on top: shortcuts, the right-click menu, ⌘K and notices.
export function useOverlays(tank, local) {
  const commands = useCommands(tank, local);
  useShortcuts(tank, commands);
  const [menu, setMenu] = useState(null);
  const overlays = (
    <>
      {menu && <ContextMenu at={menu} commands={commands} onClose={() => setMenu(null)} />}
      {tank.state.commandOpen && <CommandPalette tank={tank} commands={commands} onClose={() => tank.dispatch({ type: 'set', patch: { commandOpen: false } })} />}
      <Notice tank={tank} />
      {tank.state.viewer && <Viewer tank={tank} />}
      {tank.state.patternsOpen && <PatternsDialog tank={tank} onClose={() => tank.dispatch({ type: 'set', patch: { patternsOpen: false } })} />}
      {tank.state.creditsOpen && <CreditsDialog onClose={() => tank.dispatch({ type: 'set', patch: { creditsOpen: false } })} />}
      {tank.state.paletteOpen && (
        <SectionDialog
          section={SECTIONS.find((x) => x.id === 'palettes')} tank={tank} commands={commands} local={local}
          onClose={() => tank.dispatch({ type: 'set', patch: { paletteOpen: false } })}
        />
      )}
    </>
  );
  return { commands, openMenu: setMenu, overlays };
}

// Below this width the panels leave room for the tank and open over it from a button instead.
const ROOMY = '(min-width: 1180px)';

function useMedia(query) {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const change = () => setOn(m.matches);
    m.addEventListener('change', change);
    return () => m.removeEventListener('change', change);
  }, [query]);
  return on;
}

export function Desktop({ tank, local = true }) {
  const { state } = tank;
  const { commands, openMenu, overlays } = useOverlays(tank, local);
  const narrow = !useMedia(ROOMY);
  const [panelsOpen, setPanelsOpen] = useState(false);
  // On a wide screen the panels can be tucked away to give the tank the room; the choice is kept.
  const [hidden, setHidden] = useState(() => localStorage.getItem('marbler.panelsHidden') === '1');
  const hide = (on) => { setHidden(on); localStorage.setItem('marbler.panelsHidden', on ? '1' : '0'); };
  const drawer = state.drawer && state.view === 'advanced';
  // Panels sit beside the tank when there's room. On narrower screens, or beside the script drawer,
  // they fold behind a button and open over the tank, so they're always one click away.
  const folded = narrow || drawer;
  const panels = <Panels tank={tank} commands={commands} local={local} floating={folded} onHide={folded ? undefined : () => hide(true)} />;
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-ink-950">
      <MenuBar
        tank={tank} commands={commands}
        panelsOpen={folded ? panelsOpen : !hidden}
        onPanels={() => (folded ? setPanelsOpen((o) => !o) : hide(!hidden))}
      />
      <OptionsBar tank={tank} />
      <div className="relative flex min-h-0 flex-1">
        <ToolRail tank={tank} local={local} />
        <main className={cx('relative flex min-w-0 flex-1', narrow ? 'p-3' : 'p-6')}>
          <TankArea tank={tank} className="flex-1" onMenu={openMenu} />
          <FreezeBanner tank={tank} />
          <OnAirBanner remote={tank.remote} />
          <Creature tank={tank} local={local} />
          {folded && panelsOpen && panels}
        </main>
        {drawer && <ScriptDrawer tank={tank} commands={commands} />}
        {!folded && !hidden && panels}
        {!folded && hidden && (
          <div className="flex w-10 shrink-0 flex-col items-center border-l border-ink-700 bg-ink-900 py-1.5">
            <IconButton size="sm" label="Show the panels" onClick={() => hide(false)}><PanelRightOpen size={15} /></IconButton>
          </div>
        )}
      </div>
      <TransportBar tank={tank} commands={commands} />
      {overlays}
    </div>
  );
}
