// Shared control/section visibility helpers (pure JS so both React UI and node tests import the same truth).
import { SECTIONS } from './features.js';
import { simulatorCapabilities } from '../../../controller.js';
import { resolveModel } from '../../../models.js';

export function capabilities(simulator) {
  return simulatorCapabilities(simulator);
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
