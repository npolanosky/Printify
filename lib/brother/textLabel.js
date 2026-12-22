// ╭────────────────────────────╮
// │  brother/textLabel.js     │
// │  Renders plain text to a  │
// │  tape label image, for    │
// │  jobs without a browser   │
// ╰────────────────────────────╯
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MAX_TEXT_LENGTH = 300;
const MAX_LINES = 5;
const SIDE_PADDING_PX = 14; // about 2 mm at 180 dpi

// ImageMagick has no usable default font in the Alpine images, so name one.
// A font dropped into config/fonts wins.
const resolveFont = fontsDir => {
  let configured = [];
  try {
    configured = fs.readdirSync(fontsDir)
      .filter(name => /\.(ttf|otf)$/i.test(name))
      .sort()
      .map(name => path.join(fontsDir, name));
  } catch {
    // No font folder; use the system candidates.
  }

  return [
    ...configured,
    '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
    'C:\\Windows\\Fonts\\arialbd.ttf',
    path.join(__dirname, '..', '..', 'src', 'fonts', 'roboto', 'Roboto-BoldItalic.ttf'),
  ].find(candidate => fs.existsSync(candidate));
};

const normalizeLabelText = value => {
  const lines = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{C}\n\t]/gu, '')
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim());
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  return lines.join('\n');
};

// ImageMagick expands %-escapes and backslashes in label text and treats a
// leading @ as "read this file", so neutralise all three.
const escapeLabelText = text => text
  .replace(/\\/g, '\\\\')
  .replace(/%/g, '%%')
  .replace(/^@/, '\\@');

const renderTextLabel = ({ text, heightPx, outputPath, imPath, fontsDir }) => {
  const args = [
    '-background', 'white',
    '-fill', 'black',
    '-font', resolveFont(fontsDir),
    '-gravity', 'center',
    // Height only: ImageMagick picks the largest size at which all lines fit.
    '-size', `x${heightPx - 4}`,
    `label:${escapeLabelText(text)}`,
    '-trim', '+repage',
    '-resize', `x${heightPx - 4}>`,
    '-bordercolor', 'white', '-border', `${SIDE_PADDING_PX}x0`,
    '-extent', `x${heightPx}`,
    outputPath,
  ];

  return new Promise((resolve, reject) => {
    execFile(imPath, args, { timeout: 15000 }, error => (error ? reject(error) : resolve(outputPath)));
  });
};

module.exports = {
  MAX_TEXT_LENGTH,
  MAX_LINES,
  normalizeLabelText,
  renderTextLabel,
};
