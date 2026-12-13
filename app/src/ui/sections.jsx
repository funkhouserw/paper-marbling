// Draws the sections in features.js, so both layouts show the same controls with the same rules.
import {
  Bookmark, Code, Download, Droplet, FastForward, Gauge, Grid2x2, History, Palette, Pause, Play, Printer, Redo2,
  Square, Trash2, Undo2, Waves,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { ACTIONS, SECTIONS } from './features.js';
import { SETTINGS } from '../../../controller.js';
import { MODELS, resolveModel } from '../../../models.js';
import { Marble } from '../../../engine.js';
import { TINTS as PAPER_TINTS } from '../../../paper.js';
import { INFO, PALETTES, SIMULATORS } from './controls.js';
import { Button, Choice, InfoTip, NumberField, Slider, Swatches, Toggle, cx } from './widgets.jsx';

export const SECTION_ICONS = {
  palette: Palette, history: History, bookmark: Bookmark, printer: Printer, download: Download, square: Square,
  grid: Grid2x2, waves: Waves, gauge: Gauge, code: Code, drop: Droplet,
};
export const ACTION_ICONS = { undo: Undo2, redo: Redo2, trash: Trash2, play: Play, pause: Pause, finish: FastForward, printer: Printer };

// A typed hex colour. Takes #rgb or #rrggbb, with or without the #, and passes it on once it is a
// whole colour; half-typed text just waits.
export function parseHex(text) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((ch) => ch + ch).join('') : m[1];
  return `#${h.toLowerCase()}`;
}
function HexField({ value, label, onChange }) {
  const [text, setText] = useState(value);
  useEffect(() => { setText(value); }, [value]);
  return (
    <input type="text" aria-label={label} value={text} spellCheck={false} maxLength={7}
      onChange={(e) => { setText(e.target.value); const hex = parseHex(e.target.value); if (hex && hex !== value) onChange(hex); }}
      onBlur={() => setText(value)}
      className="w-[5.5rem] rounded border border-ink-600 bg-transparent px-1.5 py-0.5 font-mono text-ink-200 focus:border-ink-300 focus:outline-none" />
  );
}

const seamsShown = (simulator) => {
  const id = resolveModel(simulator);
  const model = MODELS.find((m) => m.id === id);
  return Boolean(model && (model.engine ?? Marble).prototype.seamSupported);
};
export const action = (id) => ACTIONS.find((a) => a.id === id);
// What the mock tank can do, shaped like TankController.capabilities().
export function capabilities(simulator) {
  const id = resolveModel(simulator);
  const model = MODELS.find((m) => m.id === id) ?? MODELS[0];
  const proto = (model.engine ?? Marble).prototype;
  const atFirst = model.repeatsAtFirst === true;
  const film = ['film', 'wake'].includes(id);
  return {
    // Whether this simulator draws Keep cells separate's seams (asks the engine).
    seams: seamsShown(id),
    erase: Boolean(proto.eraseSupported),
    hearts: Boolean(proto.heartsSupported ?? proto.freezeSupported),
    freeze: Boolean(proto.freezeSupported),
    tile: Boolean(!model.spreading && proto.tileSupported),
    tileOffset: Boolean(proto.tileOffsetSupported),
    walls: !atFirst,
    flow: id === 'wake',
    film,
    calm: Boolean(proto.calmSupported),
    gridCell: id === 'mapped' || id === 'marangoni',
  };
}

// Whether something with a `when` applies to this tank right now.
export function applies(item, state, local) {
  if (item.when === undefined) return true;
  if (item.when === 'local') return local;
  if (item.when === 'gridink') return resolveModel(state.settings.simulator) === 'mapped';
  const caps = capabilities(state.settings.simulator);
  if (!(item.when in caps)) throw new Error(`Unknown when: ${item.when}`);
  return item.when === 'tileOffset' ? caps.tileOffset && Boolean(state.settings.tile) : caps[item.when];
}
export const visible = (item, state, local) => (item.view !== 'advanced' || state.view === 'advanced')
  && applies(item, state, local)
  && Object.entries(item.showIf ?? {}).every(([k, v]) => state.settings[k] === v);

export function sectionsFor(where, layout, state, local) {
  return SECTIONS.filter((s) => s[layout] === where && visible(s, state, local));
}

function History_({ state }) {
  return (
    <ol className="scroll-thin max-h-44 space-y-0.5 overflow-y-auto text-xs">
      {state.history.length === 0 && <li className="text-ink-400">Nothing yet.</li>}
      {state.history.map((h, i) => (
        <li key={i} className={cx('rounded px-2 py-1', i === state.historyAt - 1 ? 'bg-ink-700 text-ink-100' : i >= state.historyAt ? 'text-ink-600 line-through' : 'text-ink-300')}>
          {h}
        </li>
      ))}
    </ol>
  );
}

// Viscosity runs from 5 to 20000, so its slider is logarithmic. The box takes any typed value.
export function ViscositySlider({ c, value, info, onChange, className = 'w-52' }) {
  const lo = Math.log(c.min);
  const span = Math.log(c.max) - lo;
  return (
    <Slider
      className={className} label={c.label} value={value} min={c.min} max={c.max} step={1} info={info}
      toDial={(v) => Math.round(((Math.log(Math.max(c.min, v)) - lo) / span) * 100)}
      fromDial={(d) => Math.round(Math.exp(lo + (d / 100) * span))}
      showValue={(v) => v}
      onChange={(v) => onChange(String(v))}
    />
  );
}


// One control from features.js.
export function Control({ c: placed, tank, run }) {
  // Ranges and steps come from the controller's own list where it has the setting, so they can't drift.
  const spec = SETTINGS[placed.id];
  const c = spec ? { ...placed, min: spec.min ?? placed.min, max: spec.max ?? placed.max, step: spec.step ?? placed.step } : placed;
  const { state, dispatch, palette } = tank;
  const s = state.settings;
  const set = (value) => dispatch({ type: 'setting', key: c.id, value });
  const info = INFO[c.info];
  switch (c.kind) {
    case 'slider': return <Slider label={c.label} value={s[c.id]} min={c.min} max={c.max} step={c.step} info={info} onChange={set} />;
    case 'viscosity': return <ViscositySlider c={c} value={s.visc} info={info} onChange={set} />;
    case 'toggle': {
      // A setting every simulator keeps, though not every one draws it yet: say so rather than hide it.
      const label = c.id === 'separate' && !capabilities(s.simulator).seams ? `${c.label} (not drawn in this simulator yet)` : c.label;
      return <Toggle label={label} checked={Boolean(s[c.id])} info={info} onChange={set} />;
    }
    case 'choice': return <Choice label={c.label} value={s[c.id]} options={c.options} info={info} onChange={set} />;
    case 'number': return <NumberField label={c.label} value={s[c.id]} min={c.min} max={c.max} step={c.step} info={info} placeholder={c.placeholder} onChange={set} />;
    case 'action': {
      const a = action(c.action);
      return <Button primary={c.primary} className="self-start" onClick={() => run(a.id)}>{a.label}</Button>;
    }
    case 'actions':
      return <div className="flex gap-1.5">{c.actions.map((id) => <Button key={id} onClick={() => run(id)}>{action(id).label}</Button>)}</div>;
    case 'status':
      if (c.id === 'printProgress' && state.printing != null) {
        return (
          <div className="flex items-center gap-2 text-xs text-ink-300">
            Printing
            <progress value={state.printing} max={1} className="h-1.5 flex-1 accent-gilt" />
          </div>
        );
      }
      return null;
    case 'history': return <History_ state={state} />;
    case 'gallery': {
      if (c.id === 'saves') {
        if (!state.saves?.length) return <p className="text-xs text-ink-400">{c.empty}</p>;
        return (
          <ul className="flex flex-col gap-1.5">
            {state.saves.map((save) => (
              <li key={save.id} className="flex items-center gap-2 text-xs text-ink-300">
                <img src={save.thumb} alt="" className="h-9 w-12 rounded-sm object-cover ring-1 ring-ink-600" />
                {new Date(save.created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                <span className="flex-1" />
                <Button onClick={() => dispatch({ type: 'restoreSave', save })}>Restore</Button>
                <button type="button" aria-label="Delete this save" onClick={() => dispatch({ type: 'deleteSave', id: save.id })} className="px-1 text-ink-400 hover:text-ink-100">×</button>
              </li>
            ))}
          </ul>
        );
      }
      if (!state.pulls?.length) return <p className="text-xs text-ink-400">{c.empty}</p>;
      return (
        <div className="grid grid-cols-3 gap-1.5">
          {state.pulls.map((pull) => (
            <button key={pull.id} type="button" title={new Date(pull.date).toLocaleString()} onClick={() => dispatch({ type: 'openPull', pull })} className="overflow-hidden rounded-sm ring-1 ring-ink-600 hover:ring-gilt">
              <img src={pull.url} alt={`Print from ${new Date(pull.date).toLocaleString()}`} className="aspect-[10/7] w-full object-cover" />
            </button>
          ))}
        </div>
      );
    }
    case 'palette':
      return (
        <div className="flex flex-col gap-2.5">
          <Choice
            label="Palette" value={state.palette} info={info}
            options={Object.fromEntries([
              ...(state.palettes?.saved ?? []).map((p) => [p.name, `${p.name} (mine)`]),
              ...(state.palettes?.builtIn ?? PALETTES).map((p) => [p.name, p.name]),
            ])}
            onChange={(name) => dispatch({ type: 'set', patch: { palette: name, ink: 0 } })}
          />
          <Swatches palette={palette} ink={state.ink} custom={state.inkNow?.rgb} onPick={(ink) => dispatch({ type: 'set', patch: { ink } })} />
        </div>
      );
    case 'inkEditor': {
      // The ink the next drop uses: any colour, not only the palette's, with opacity and shimmer.
      const ink = state.inkNow ?? { rgb: (palette.inks[state.ink] ?? palette.inks[0]).color.slice(0, 7), alpha: 1, shimmer: (palette.inks[state.ink] ?? palette.inks[0]).shimmer };
      const setInk = (patch) => dispatch({ type: 'ink', ...patch });
      return (
        <div className="flex flex-col gap-2 rounded-md border border-ink-700 p-2">
          <div className="text-xs text-ink-300">{c.label}</div>
          <label className="flex items-center gap-2 text-xs text-ink-300">
            Colour
            <input type="color" value={ink.rgb} onChange={(e) => setInk({ rgb: e.target.value })} className="h-6 w-10 cursor-pointer rounded border border-ink-600 bg-transparent" />
            <HexField label="Colour as hex" value={ink.rgb} onChange={(rgb) => setInk({ rgb })} />
          </label>
          <Slider label="Opacity (%)" value={Math.round(ink.alpha * 100)} min={0} max={100} step={1} info={INFO['color.alpha']} onChange={(v) => setInk({ alpha: v / 100 })} />
          <Slider label="Shimmer (%)" value={Math.round(ink.shimmer * 100)} min={0} max={100} step={1} info={INFO['color.shimmer']} onChange={(v) => setInk({ shimmer: v / 100 })} />
        </div>
      );
    }
    case 'paletteEditor':
      // Changing the palette's inks recolours the swatches, not ink already in the tank. Saving and
      // deleting named palettes keep them in this browser.
      return (
        <Fold inline={c.inline} label={c.label}>
            {palette.inks.map((k, i) => (
              <div key={i} className="flex items-center gap-2">
                <input type="color" aria-label={`Ink ${i + 1} colour`} value={k.color.slice(0, 7)} onChange={(e) => dispatch({ type: 'paletteInk', i, rgb: e.target.value })} className="h-6 w-8 cursor-pointer rounded border border-ink-600 bg-transparent" />
                <HexField label={`Ink ${i + 1} colour as hex`} value={k.color.slice(0, 7)} onChange={(rgb) => dispatch({ type: 'paletteInk', i, rgb })} />
                <Slider className="flex-1" label={`Ink ${i + 1} shimmer`} value={Math.round(k.shimmer * 100)} min={0} max={100} step={1} onChange={(v) => dispatch({ type: 'paletteInk', i, shimmer: v / 100 })} />
                <button type="button" aria-label={`Remove ink ${i + 1}`} disabled={palette.inks.length < 2} onClick={() => dispatch({ type: 'paletteInk', i, remove: true })} className="text-ink-400 hover:text-ink-100 disabled:opacity-30">×</button>
              </div>
            ))}
            <Button className="self-start" disabled={palette.inks.length >= 12} onClick={() => dispatch({ type: 'paletteInk', add: true })}>Add ink</Button>
            <input placeholder="Palette name" value={state.paletteName ?? ''} onChange={(e) => dispatch({ type: 'set', patch: { paletteName: e.target.value } })} className="h-7 rounded-md border border-ink-600 bg-ink-800 px-2" />
            <div className="flex gap-1.5">
              <Button onClick={() => run('savePalette')}>Save palette</Button>
              <Button onClick={() => run('deletePalette')}>Delete</Button>
            </div>
        </Fold>
      );
    case 'tints':
      return (
        <div role="radiogroup" aria-label={c.label} className="flex items-center gap-1.5 text-xs text-ink-300">
          {c.label}
          {Object.entries(PAPER_TINTS).map(([name, color]) => (
            <button
              key={name} type="button" role="radio" aria-checked={state.tint === color} aria-label={name} title={name}
              onClick={() => dispatch({ type: 'tint', color })}
              className={cx('size-5 rounded border', state.tint === color ? 'border-gilt ring-1 ring-gilt' : 'border-ink-600')}
              style={{ background: color }}
            />
          ))}
        </div>
      );
    case 'simulator':
      return <Choice label={c.label} value={s.simulator} info={info} options={Object.fromEntries(SIMULATORS.map((m) => [m.id, m.label]))} onChange={(v) => dispatch({ type: 'setting', key: 'simulator', value: v })} />;
    case 'tankSize': {
      // Only resizing clears the tank, so the size has its own box and the button only wakes up
      // once the size typed differs from the tank's. Every other setting applies straight away.
      const now = tank.controller?.marble;
      const changed = now ? Number(s.tankW) !== now.width || Number(s.tankH) !== now.height : true;
      return (
        <div className="flex flex-col gap-2 rounded-md border border-ink-700 p-2">
          <div className="flex items-center gap-1 text-xs text-ink-300">
            Tank size{now ? <span className="text-ink-400">: {now.width} × {now.height} mm now</span> : null}
            <InfoTip text={info} label="Tank size" />
          </div>
          <div className="flex flex-col gap-1.5">
            <NumberField label="Width (mm)" value={s.tankW} min={100} max={4000} step={10} onChange={(v) => dispatch({ type: 'setting', key: 'tankW', value: String(v) })} />
            <NumberField label="Height (mm)" value={s.tankH} min={100} max={4000} step={10} onChange={(v) => dispatch({ type: 'setting', key: 'tankH', value: String(v) })} />
          </div>
          <div className="flex flex-wrap gap-1">
            {[['1000', '700', 'Landscape'], ['700', '1000', 'Portrait'], ['800', '800', 'Square'], ['800', '1000', 'IG Post (4:5)'], ['540', '960', 'IG Reel (9:16)']].map(([w, h, name]) => (
              <Button key={name} onClick={() => dispatch({ type: 'set', patch: { settings: { ...s, tankW: w, tankH: h } } })}>{name}</Button>
            ))}
          </div>
          <Button primary={changed} disabled={!changed} className="self-start" onClick={() => run('clear')}>Resize tank (clears it)</Button>
          {changed && <p className="text-xs text-ink-400">The new size takes effect when you resize, which empties the tank. Undo can't bring the ink back.</p>}
        </div>
      );
    }
    case 'colourToggle':
      return (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <Toggle label={c.label} checked={Boolean(s[c.id])} info={info} onChange={set} />
            <input type="color" aria-label="Base colour picker" value={s.bath} onChange={(e) => dispatch({ type: 'setting', key: 'bath', value: e.target.value })} className="h-6 w-8 cursor-pointer rounded border border-ink-600 bg-transparent" />
          </div>
          {/* The paper tints as quick picks. Picking one turns the base colour on. */}
          <div role="radiogroup" aria-label="Base colour quick picks" className="flex items-center gap-1.5">
            {Object.entries(PAPER_TINTS).map(([name, color]) => {
              const on = Boolean(s[c.id]) && s.bath?.toLowerCase() === color;
              return (
                <button
                  key={name} type="button" role="radio" aria-checked={on} aria-label={`Base colour: ${name}`} title={name}
                  onClick={() => { dispatch({ type: 'setting', key: 'bath', value: color }); if (!s[c.id]) set(true); }}
                  className={cx('size-5 rounded border', on ? 'border-gilt ring-1 ring-gilt' : 'border-ink-600')}
                  style={{ background: color }}
                />
              );
            })}
          </div>
        </div>
      );
    case 'heading': return <h4 className="-mb-1 mt-1 flex items-center gap-1 border-t border-ink-700 pt-3 text-[11px] font-medium uppercase tracking-wider text-ink-400">{c.label}<InfoTip text={info} label={c.label} /></h4>;
    case 'custom': return null; // drawn by its own section (script drawer, assistant)
    default: throw new Error(`Unknown control kind ${c.kind}`);
  }
}

// Folded behind its label in a panel, or laid open in a window of its own.
function Fold({ inline, label, children }) {
  if (inline) return <div className="flex flex-col gap-2 text-xs text-ink-300"><div className="text-ink-300">{label}</div>{children}</div>;
  return (
    <details className="text-xs text-ink-300">
      <summary className="cursor-pointer">{label}</summary>
      <div className="mt-2 flex flex-col gap-2">{children}</div>
    </details>
  );
}

export function SectionBody({ section, tank, run, local }) {
  return (
    <div className="flex flex-col gap-3">
      {section.controls.filter((c) => visible(c, tank.state, local)).map((c) => <Control key={c.id} c={c} tank={tank} run={run} />)}
    </div>
  );
}
