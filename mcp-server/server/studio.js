// The studio's own code, reused server-side: the layout store's loadLayout() for validation and
// sanitizing (the same path the browser app takes for every JSON edit, import and load), the
// exporters and the keycode search. Bundled by esbuild from the pinned upstream checkout.
import { createPinia, setActivePinia } from 'pinia';
import { useLayoutStore } from '@studio/stores/layout';
import { exportToQMK, exportToVial, exportToQMKKeymapC } from '@studio/utils/export';
import { searchKeycodes, findKeycode } from '@studio/data/keycodes';
import { getPresets } from '@studio/services/presets';
import { APP_CONFIG } from '@studio/constants/app-config';

export { searchKeycodes, findKeycode, getPresets, APP_CONFIG };

/** Runs a layout through the studio's loadLayout(); returns the sanitized copy and whether it changed values. */
export function normalize(input) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const store = useLayoutStore();
  const corrected = store.loadLayout(input);
  return { layout: JSON.parse(JSON.stringify(store.layout)), corrected };
}

export function exportLayout(layout, format) {
  if (format === 'qmk_keyboard_json') return exportToQMK(layout);
  if (format === 'vial_json') return exportToVial(layout);
  if (format === 'qmk_keymap_c') return exportToQMKKeymapC(layout);
  throw new Error(`unknown format ${format}`);
}
