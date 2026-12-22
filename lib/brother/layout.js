// ╭────────────────────────────╮
// │  brother/layout.js        │
// │  Raster-line layout for   │
// │  short and hand-cut       │
// │  P-touch labels           │
// ╰────────────────────────────╯

// All lengths are raster lines at 180 dpi, along the tape.
//
// The cutter sits past the print head, so a P-touch cannot eject less than
// 24.5 mm. Shorter labels get blank tape added at the trailing end.
const MIN_LABEL_LINES = Math.ceil((24.5 / 25.4) * 180);

// The PT-P700 prints at most 1000 mm (7086 lines) in one piece. Leave room for
// the feed margins.
const MAX_STRIP_LINES = 7000;

const CUT_GAP_LINES = 7; // about 1 mm on each side of the cut line
const CUT_DASH = 0xF0;

const blankLines = (count, bytesPerLine) => (
  Array.from({ length: count }, () => Buffer.alloc(bytesPerLine))
);

// Split the unavoidable blank tape evenly between both ends. The printer adds
// its own feed margin at each end, which counts towards the minimum.
const centerShortLabel = (lines, marginLines = 0) => {
  const missing = MIN_LABEL_LINES - (2 * marginLines) - lines.length;
  if (missing <= 0 || lines.length === 0) return lines;

  const before = Math.floor(missing / 2);
  return [
    ...blankLines(before, lines[0].length),
    ...lines,
    ...blankLines(missing - before, lines[0].length),
  ];
};

// Join labels into as few strips as possible, with a dashed line to cut along
// between neighbours. A label is never split across strips.
const combineLabels = labels => {
  const strips = [];

  labels.forEach(lines => {
    const strip = strips[strips.length - 1];
    const joinedLength = strip ? strip.length + (2 * CUT_GAP_LINES) + 1 + lines.length : Infinity;

    if (joinedLength > MAX_STRIP_LINES) {
      strips.push([...lines]);
      return;
    }

    const bytesPerLine = lines[0].length;
    strip.push(
      ...blankLines(CUT_GAP_LINES, bytesPerLine),
      Buffer.alloc(bytesPerLine, CUT_DASH),
      ...blankLines(CUT_GAP_LINES, bytesPerLine),
      ...lines
    );
  });

  return strips;
};

module.exports = {
  MIN_LABEL_LINES,
  MAX_STRIP_LINES,
  centerShortLabel,
  combineLabels,
};
