// Chart header fitting (UI-1). The header is one non-wrapping row; in a 2- or 4-chart grid on a
// laptop it is far narrower than its buttons, and everything past the edge was clipped with no way
// to reach it. The controls that do not fit are folded, least important first, into a "more" menu
// that is always visible, so every control stays reachable at any width.

// How many of the foldable controls have to move into the menu.
//   avail    usable header width (px)
//   fixedW   total width of what always stays in the row (symbol, timeframe, status badge, RETRY, FULL)
//   itemW    widths of the foldable controls, in fold order (the first is folded first)
//   moreW    width of the menu button itself (only present when something is folded)
// Pure; tested.
export function headFoldCount(avail, fixedW, itemW, moreW) {
  const items = (itemW || []).map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const sum = items.reduce((a, b) => a + b, 0);
  if (!(avail > 0)) return 0;                       // not laid out yet: fold nothing
  if (fixedW + sum <= avail) return 0;
  let used = fixedW + sum + (Number.isFinite(moreW) ? moreW : 0), n = 0;
  while (n < items.length && used > avail) { used -= items[n]; n++; }
  return n;
}

// Short labels for a narrow chart (below `narrowPx`), full labels otherwise. Pure; tested.
export const HEAD_LABELS = { ind: ['INDICATORS ▾', 'IND ▾'], cmp: ['COMPARE', 'CMP'] };
export const headLabel = (id, width, narrowPx = 860) => HEAD_LABELS[id][width < narrowPx ? 1 : 0];
