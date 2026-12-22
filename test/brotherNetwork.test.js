// Exercises the network transport against a simulated P-touch behind a bridge.
// Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { createBrotherService } = require('../lib/brother');
const { combineLabels } = require('../lib/brother/layout');
const { getPrintablePins } = require('../lib/brother/models');
const { rasterizeImage } = require('../lib/brother/rasterizer');
const { normalizeLabelText, renderTextLabel } = require('../lib/brother/textLabel');
const { packBits } = require('../lib/brother/protocol');
const { probeDevice } = require('../lib/brother/device');
const { parseNetworkDevice, isNetworkDeviceBusy } = require('../lib/brother/network');

const imPath = process.env.IM_PATH || 'magick';

const statusFrame = ({ type = 0, phase = 0, error2 = 0 } = {}) => {
  const frame = Buffer.alloc(32);
  frame[0] = 0x80;
  frame[1] = 0x20;
  frame[2] = 0x42;
  frame[9] = error2;
  frame[10] = 12;
  frame[11] = 0x01;
  frame[18] = type;
  frame[19] = phase;
  return frame;
};

const unpackBits = data => {
  const out = [];
  for (let i = 0; i < data.length;) {
    const count = data.readInt8(i);
    if (count >= 0) { out.push(...data.subarray(i + 1, i + 2 + count)); i += count + 2; }
    else { out.push(...Array(1 - count).fill(data[i + 1])); i += 2; }
  }
  return Buffer.from(out);
};

// Parses the byte stream strictly: an unknown command fails the test.
const startPrinter = async ({ error2 = 0, onPage = () => 'complete' } = {}) => {
  const state = { pages: [], unknown: [], clients: 0, maxClients: 0, completed: 0 };
  const server = net.createServer(socket => {
    state.clients += 1;
    state.maxClients = Math.max(state.maxClients, state.clients);
    let buffer = Buffer.alloc(0);
    let lines = [];
    let declared = null;
    let tiff = false;
    socket.on('error', () => {});
    socket.on('close', () => { state.clients -= 1; });
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!buffer.length) return;
        const op = buffer[0];
        let size = 1;
        if (op === 0x1B) {
          if (buffer.length < 2) return;
          if (buffer[1] === 0x40) size = 2;
          else {
            if (buffer.length < 3) return;
            size = { S: 3, a: 4, z: 13, M: 4, K: 4, d: 5 }[String.fromCharCode(buffer[2])];
            if (!size) { state.unknown.push(buffer[2]); size = 3; }
          }
        } else if (op === 0x47) {
          if (buffer.length < 3) return;
          size = 3 + buffer.readUInt16LE(1);
        } else if (op === 0x4D) size = 2;
        if (buffer.length < size) return;
        const command = buffer.subarray(0, size);
        buffer = buffer.subarray(size);

        if (op === 0x1B && command[2] === 0x53) socket.write(statusFrame({ error2 }));
        else if (op === 0x1B && command[2] === 0x7A) declared = command.readUInt32LE(7);
        else if (op === 0x1B && command[1] === 0x40) tiff = false;
        else if (op === 0x4D) tiff = command[1] === 0x02;
        else if (op === 0x47) lines.push(tiff ? unpackBits(command.subarray(3)) : Buffer.from(command.subarray(3)));
        // The real printer ignores blank-line commands outside TIFF mode.
        else if (op === 0x5A) { if (tiff) lines.push(Buffer.alloc(16)); else state.unknown.push(op); }
        else if (op === 0x1A || op === 0x0C) {
          state.pages.push({ lines, declared, end: op });
          lines = [];
          const action = onPage(state.pages.length);
          if (action === 'drop') { socket.destroy(); return; }
          if (action === 'hot') socket.write(statusFrame({ type: 2, error2: 0x20 }));
          // Every page gets its own completion, split as USB packets may be.
          const reply = Buffer.concat([statusFrame({ type: 6, phase: 1 }), statusFrame({ type: 1 })]);
          setTimeout(() => {
            state.completed += 1;
            socket.write(reply.subarray(0, 40));
            setImmediate(() => socket.write(reply.subarray(40)));
          }, 20 * state.pages.length);
        } else if (op !== 0x00 && op !== 0x1B) state.unknown.push(op);
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { state, device: `tcp://127.0.0.1:${server.address().port}`, stop: () => server.close() };
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptouch-test-'));
const label = path.join(dir, 'label.png');
execFileSync(imPath, ['-size', '200x70', 'xc:white', '-fill', 'black', '-draw', 'rectangle 0,0 49,69', label]);
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const service = createBrotherService({ imPath });
const print = (device, extra = {}) => service.print({
  filePath: label, printerConfig: { brotherDevice: device, ...extra.config }, ...extra.args,
});

test('parses network addresses', () => {
  assert.deepStrictEqual(parseNetworkDevice('tcp://bridge.local'), { host: 'bridge.local', port: 9100 });
  assert.deepStrictEqual(parseNetworkDevice('tcp://10.0.0.5:9101'), { host: '10.0.0.5', port: 9101 });
  for (const bad of ['tcp://', 'http://x', 'tcp://a:b@c', 'tcp://host/path', 'tcp://host:99999']) {
    assert.throws(() => parseNetworkDevice(bad), /expected tcp/, bad);
  }
});

test('PackBits lines round-trip within the size limit', () => {
  assert.strictEqual(packBits(Buffer.alloc(16)).toString('hex'), 'f100');
  for (let n = 0; n < 20000; n += 1) {
    const alphabet = 1 + (n % 4) * 85;
    const line = Buffer.from(Array.from({ length: 16 }, () => Math.floor(Math.random() * alphabet)));
    const packed = packBits(line);
    assert.ok(packed.length <= 17);
    assert.deepStrictEqual(unpackBits(packed), line);
  }
});

test('prints one label with intact raster data', async t => {
  const printer = await startPrinter();
  t.after(printer.stop);
  await print(printer.device);
  assert.deepStrictEqual(printer.state.unknown, []);
  assert.strictEqual(printer.state.pages.length, 1);
  const [{ lines, declared, end }] = printer.state.pages;
  assert.strictEqual(end, 0x1A);
  assert.strictEqual(lines.length, 200);
  assert.strictEqual(declared, 200);
  // The black block sits at the left edge, so it must be printed first.
  const inked = lines.map(line => line.some(byte => byte !== 0));
  assert.ok(inked.slice(0, 50).every(Boolean));
  assert.ok(!inked.slice(50).some(Boolean));
});

test('prints copies discretely and as a chain', async t => {
  const printer = await startPrinter();
  t.after(printer.stop);
  await print(printer.device, { args: { copies: 3 } });
  assert.deepStrictEqual(printer.state.pages.map(page => page.end), [0x1A, 0x1A, 0x1A]);
  printer.state.pages.length = 0;
  printer.state.completed = 0;
  await print(printer.device, { args: { copies: 3 }, config: { brotherChain: true } });
  assert.deepStrictEqual(printer.state.pages.map(page => page.end), [0x0C, 0x0C, 0x1A]);
  assert.strictEqual(printer.state.completed, 3, 'must stay connected for every page');
});

test('jobs and probes take turns on the bridge', async t => {
  const printer = await startPrinter();
  t.after(printer.stop);
  const work = [print(printer.device), probeDevice(printer.device), print(printer.device)];
  assert.ok(isNetworkDeviceBusy(printer.device));
  const [, status] = await Promise.all(work);
  assert.strictEqual(status.mediaWidthMm, 12);
  assert.strictEqual(printer.state.maxClients, 1);
  assert.strictEqual(printer.state.pages.length, 2);
  assert.ok(!isNetworkDeviceBusy(printer.device));
});

test('centres labels shorter than the minimum', async t => {
  const printer = await startPrinter();
  t.after(printer.stop);
  const short = path.join(dir, 'short.png');
  execFileSync(imPath, ['-size', '90x64', 'xc:black', short]);
  await print(printer.device, { args: { filePath: short } });
  const [{ lines, declared }] = printer.state.pages;
  // 174 lines is the 24.5 mm minimum; the printer feeds 14 more at each end.
  assert.strictEqual(lines.length, 146);
  assert.strictEqual(declared, 146);
  const inked = lines.map(line => line.some(byte => byte !== 0));
  assert.deepStrictEqual([inked.indexOf(true), inked.lastIndexOf(true)], [28, 117]);
});

test('combines labels on one strip with cut lines, within the maximum length', async t => {
  const printer = await startPrinter();
  t.after(printer.stop);
  await print(printer.device, { args: { copies: 3, labelMode: 'strip' }, config: { brotherChain: true } });
  assert.strictEqual(printer.state.pages.length, 1);
  const { lines, end } = printer.state.pages[0];
  assert.strictEqual(end, 0x1A);
  assert.strictEqual(lines.length, 3 * 200 + 2 * 15);
  [207, 422].forEach(index => assert.strictEqual(lines[index].toString('hex'), 'f0'.repeat(16)));

  const strips = combineLabels(Array.from({ length: 50 }, () => Array(200).fill(Buffer.alloc(16))));
  assert.ok(strips.length === 2 && strips.every(strip => strip.length <= 7086));
});

test('waits out an overheating pause instead of failing', async t => {
  const printer = await startPrinter({ onPage: () => 'hot' });
  t.after(printer.stop);
  await print(printer.device);
  assert.strictEqual(printer.state.pages.length, 1);
});

test('reports printer errors, dropped connections and unreachable bridges', async t => {
  const faulty = await startPrinter({ error2: 0x01 });
  const dropping = await startPrinter({ onPage: () => 'drop' });
  t.after(() => { faulty.stop(); dropping.stop(); });
  await assert.rejects(print(faulty.device), /reported errors/);
  await assert.rejects(print(dropping.device), /closed the connection/);
  await assert.rejects(print('tcp://127.0.0.1:1'), /Cannot reach printer bridge/);
  // A failure must not leave the bridge locked.
  assert.ok(!isNetworkDeviceBusy(dropping.device));
});

test('refuses a label made for a different tape width', async t => {
  const printer = await startPrinter();
  t.after(printer.stop);
  await assert.rejects(
    print(printer.device, { args: { tapeWidthMm: 24 } }),
    error => error.code === 'PRINTER_STATE' && /24 mm.*12 mm is loaded/.test(error.message)
  );
  assert.strictEqual(printer.state.pages.length, 0);
});

test('keeps ink inside the printable part of the tape', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'printify-tape-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const image = path.join(dir, 'tall.png');
  execFileSync(imPath, ['-size', '200x85', 'xc:black', image]);
  const { lines } = await rasterizeImage(image, { headWidthPx: 128, printablePx: getPrintablePins(12), imPath });
  const bits = [...lines[50]].map(byte => byte.toString(2).padStart(8, '0')).join('');
  assert.deepStrictEqual([bits.indexOf('1'), bits.lastIndexOf('1')], [29, 98]);
});

test('renders hostile label text literally', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'printify-text-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secret = path.join(dir, 'secret.txt');
  fs.writeFileSync(secret, 'x'.repeat(200));
  const width = async (name, text) => {
    const outputPath = path.join(dir, `${name}.png`);
    await renderTextLabel({ text: normalizeLabelText(text), heightPx: 70, outputPath, imPath, fontsDir: dir });
    const [w, h] = execFileSync(imPath, ['identify', '-format', '%w %h', outputPath]).toString().split(' ').map(Number);
    assert.strictEqual(h, 70);
    return w;
  };
  // If "%f" or "\n" were expanded, these would come out a different width.
  assert.ok(await width('percent', '%w%h') > await width('short', 'wh'));
  assert.ok(await width('backslash', 'ab\\ncd') > await width('two', 'ab\ncd'));
  await width('file', `@${secret}`);
  assert.ok(await width('at', '@ab') < 400);
  assert.strictEqual(normalizeLabelText('\n a\tb \r\n\u0007c\n\n'), 'a b\nc');
});
