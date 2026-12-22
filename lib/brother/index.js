// ╭────────────────────────────╮
// │  brother/index.js         │
// │  Native Brother P-touch   │
// │  USB printing service     │
// │  for Linux                │
// ╰────────────────────────────╯
const { lookupModel, getPrintablePins, DEFAULT_HEAD } = require('./models');
const {
  buildInvalidate,
  buildInitialize,
  buildStatusRequest,
  buildSwitchToRaster,
  buildPrintInfo,
  buildAutocut,
  buildCutMode,
  buildMargin,
  buildCompressionMode,
  buildRasterLine,
  buildCompressedRasterLine,
  buildZeroLine,
  buildPagePrint,
  buildPrintAndFeed,
  parseStatusResponse,
  STATUS_RESPONSE_LENGTH,
} = require('./protocol');
const {
  discoverDevices,
  resolveDevicePath,
  openDevice,
  writeToDevice,
  readFromDevice,
  closeDevice,
} = require('./device');
const { rasterizeImage } = require('./rasterizer');
const { centerShortLabel, combineLabels } = require('./layout');


// ┌────────────────────────┐
// │  Brother print service │
// └────────────────────────┘
// Problems the person at the printer can fix; routes pass these on verbatim.
const printerStateError = message => Object.assign(new Error(message), { code: 'PRINTER_STATE' });

const createBrotherService = ({
  imPath,
  logStamp = () => {},
  errorLogStamp = () => {},
}) => {
  // Resolve the print-head width for this job.  Prefer the live status
  // response, fall back to the model database, then to the safe 128px
  // default that covers the majority of consumer P-touch models.
  const resolveHeadWidth = ({ status, deviceInfo }) => {
    if (deviceInfo?.headWidthPx) return deviceInfo.headWidthPx;

    if (status?.mediaWidthMm) {
      const model = lookupModel(deviceInfo?.productId);
      if (model?.headWidthPx) return model.headWidthPx;
    }

    return DEFAULT_HEAD.headWidthPx;
  };

  // Blank rows may use the compact Z command only in TIFF mode. In
  // no-compression mode it corrupts the stream on stricter models (e.g.
  // PT-P700), so there every row is sent as a full raster line.
  const encodeLine = (line, compress) => {
    if (!compress) return buildRasterLine(line);
    return line.every(byte => byte === 0x00) ? buildZeroLine() : buildCompressedRasterLine(line);
  };

  // Build one complete, self-contained print job for a single discrete label.
  //
  // Each label carries its own invalidate + init preamble and terminates with
  // 0x1A (print + feed), which advances the label to the cutter and cuts it.
  // Discrete labels MUST end with 0x1A: the intermediate 0x0C ("print without
  // feeding") would leave the label short of the cutter, producing one
  // continuous uncut strip instead of separate labels.
  const buildPrintJob = ({
    rasterLines,
    mediaWidthMm,
    mediaLengthMm = 0,
    mediaType = 0x01,
    autocut = true,
    marginDots = 14,
    compress = false,
  }) => {
    // This is byte-for-byte the sequence that prints a correct single label.
    // Do NOT add the ESC i A ("cut each N") command here — it makes this model
    // fire the cutter without printing or advancing the tape.
    const segments = [
      buildInvalidate(),
      buildInitialize(),
      buildSwitchToRaster(),
      buildPrintInfo({
        mediaType,
        mediaWidthMm,
        mediaLengthMm,
        rasterLines: rasterLines.length,
        startingPage: true,
      }),
      buildAutocut(autocut),
      buildCutMode(autocut ? 0x08 : 0x00),
      buildMargin(marginDots),
      buildCompressionMode(compress ? 0x02 : 0x00),
    ];

    for (const line of rasterLines) {
      segments.push(encodeLine(line, compress));
    }

    segments.push(buildPrintAndFeed());

    return Buffer.concat(segments);
  };

  // EXPERIMENTAL chain printing (opt-in via printerConfig.brotherChain).
  //
  // Build one PAGE of a multi-page job: the per-page control codes + raster,
  // WITHOUT the invalidate/init preamble (sent once per job). Per the raster
  // command reference §2.1, control codes repeat per page; n9 is the starting
  // page flag (0 first / 1 continuation); intermediate pages end with 0x0C
  // ("print, no feed") and only the final page ends with 0x1A ("print + feed"),
  // so the head-to-cutter feed happens once for the whole run.
  //
  // Uses the 0x84 print-info flags (width + recovery only), like the discrete path.
  const buildChainPage = ({
    rasterLines,
    mediaWidthMm,
    mediaLengthMm = 0,
    mediaType = 0x01,
    autocut = true,
    startingPage = true,
    isLastPage = true,
    marginDots = 14,
    compress = false,
  }) => {
    const segments = [
      buildSwitchToRaster(),
      buildPrintInfo({
        mediaType,
        mediaWidthMm,
        mediaLengthMm,
        rasterLines: rasterLines.length,
        startingPage,
        validFlags: 0x84,
      }),
      buildAutocut(autocut),
      buildCutMode(autocut ? 0x08 : 0x00),
      buildMargin(marginDots),
      buildCompressionMode(compress ? 0x02 : 0x00),
    ];

    for (const line of rasterLines) {
      segments.push(encodeLine(line, compress));
    }

    segments.push(isLastPage ? buildPrintAndFeed() : buildPagePrint());

    return Buffer.concat(segments);
  };

  // After sending a job, drain status frames until the printer reports the
  // print is complete (or an error). Brother emits several status messages
  // per page (phase → printing → completed); waiting for completion before
  // the next copy is what stops jobs from piling up while the device is busy.
  const waitForPrintComplete = async (fd, totalTimeoutMs = 30000) => {
    const start = Date.now();
    let lastStatus = null;

    while (Date.now() - start < totalTimeoutMs) {
      let buffer;
      try {
        buffer = await readFromDevice(fd, STATUS_RESPONSE_LENGTH, 3000);
      } catch (error) {
        // A closed bridge connection can never deliver a completion frame.
        if (error.code === 'EBRIDGECLOSED') throw error;
        // No status frame within the window. If completion was already seen
        // we are done; otherwise keep waiting until the overall timeout.
        if (lastStatus?.statusType === 'print-complete') return lastStatus;
        continue;
      }

      const parsed = parseStatusResponse(buffer);
      if (!parsed) continue;
      lastStatus = parsed;

      // The printer pauses to cool its head, then finishes the label by itself.
      // Failing here would invite a duplicate reprint.
      if (parsed.isCoolingDown) {
        logStamp('brother: print head is hot, waiting for it to cool');
        continue;
      }

      if (parsed.hasError || parsed.statusType === 'error') {
        throw printerStateError(`Print failed: ${parsed.errors.join(', ') || 'printer error'}`);
      }
      if (parsed.statusType === 'print-complete') return parsed;
    }

    // Over the network, silence means the job may never have reached the
    // printer, so do not report it as printed.
    if (fd.isNetwork && !lastStatus) {
      throw new Error('Printer bridge did not confirm the print');
    }

    return lastStatus;
  };

  // Leaving the bridge mid-label would let the next client interrupt it, so
  // allow for long labels at a conservative 10 mm/s. USB keeps its fixed limit.
  const getPrintTimeoutMs = (fd, rasterLineCount) => (
    fd.isNetwork ? 30000 + Math.ceil((rasterLineCount / 180) * 25.4 * 100) : 30000
  );

  // Send a prepared image to a Brother P-touch printer over USB.
  //
  // The caller (printing.js) has already converted the image to a
  // monochrome PNG sized for the target tape.  This function handles the
  // rasterization and protocol framing.
  const printJob = async ({
    filePath,
    files = null,
    printerConfig = {},
    tapeWidthMm = 0,
    copies = 1,
    labelMode = null,
  }) => {
    const normalizedCopies = Math.max(1, Math.floor(Number(copies)) || 1);

    // Build the ordered list of page file paths. A non-empty `files` array means
    // distinct serial pages (one image per page); otherwise fall back to the
    // existing copies behavior (the same path repeated `normalizedCopies` times).
    const pagePaths = Array.isArray(files) && files.length > 0
      ? files
      : Array(normalizedCopies).fill(filePath);
    const totalLabels = pagePaths.length;
    const configuredDevice = printerConfig.brotherDevice || null;
    const devicePath = await resolveDevicePath(configuredDevice);

    if (!devicePath) {
      throw new Error(
        'No Brother P-touch printer found on USB.'
        + (process.platform !== 'linux' ? ' The brother print mode requires Linux.' : '')
        + ' Check that the printer is connected and /dev/usb/lp* is accessible.'
      );
    }

    // Probe the device to learn its current state before printing.
    let status = null;
    let deviceInfo = null;
    const discovered = await discoverDevices();
    deviceInfo = discovered.find(d => d.path === devicePath) || null;

    const fd = await openDevice(devicePath);

    try {
      await writeToDevice(fd, buildInvalidate());
      await writeToDevice(fd, buildInitialize());
      await writeToDevice(fd, buildStatusRequest());

      try {
        const statusBuffer = await readFromDevice(fd, STATUS_RESPONSE_LENGTH, 3000);
        status = parseStatusResponse(statusBuffer);
      } catch (error) {
        if (fd.isNetwork) throw error;
        logStamp('brother: status probe timed out, proceeding with defaults');
      }

      if (status?.hasError) {
        throw printerStateError(`Printer reported errors: ${status.errors.join(', ')}`);
      }

      // 3.5 mm tape shows up as 3 or 4 depending on rounding, hence the slack.
      if (tapeWidthMm && status?.mediaWidthMm && Math.abs(tapeWidthMm - status.mediaWidthMm) > 1) {
        throw printerStateError(
          `Wrong tape: this label is for ${tapeWidthMm} mm, but ${status.mediaWidthMm} mm is loaded`
        );
      }

      const headWidthPx = resolveHeadWidth({ status, deviceInfo });
      const mediaWidthMm = tapeWidthMm || status?.mediaWidthMm || 0;
      const modelName = deviceInfo?.modelName || (status ? `model-${status.modelCode}` : 'unknown');

      const pageLabel = totalLabels > 1 ? ` x${totalLabels}` : '';
      logStamp(`brother: printing${pageLabel} to ${modelName} at ${devicePath} (head ${headWidthPx}px, tape ${mediaWidthMm}mm)`);

      // Rasterize each DISTINCT path once and cache by path. Copies repeat the
      // same path, so this avoids re-rasterizing identical images; distinct
      // serial pages each rasterize once. The ordered per-page line arrays are
      // then read out of the cache in page order.
      const rasterCache = new Map();
      for (const pagePath of pagePaths) {
        if (rasterCache.has(pagePath)) {
          continue;
        }

        const { lines } = await rasterizeImage(pagePath, {
          headWidthPx,
          printablePx: getPrintablePins(mediaWidthMm, headWidthPx) || headWidthPx,
          imPath,
        });

        if (lines.length === 0) {
          throw new Error('Rasterized image produced zero raster lines');
        }

        rasterCache.set(pagePath, lines);
      }

      const labelLines = pagePaths.map(pagePath => rasterCache.get(pagePath));
      const combine = labelMode === 'strip';
      const strips = combine ? combineLabels(labelLines) : labelLines;
      // Leading/trailing feed margin in dots. 14 dots (~2mm at 180dpi) is the
      // documented minimum that keeps the printer in pre-cut mode; going below
      // it can drop the printer into "no pre-cut" mode whose minimum margin is
      // ~24mm (the full head-to-cutter clearance), wasting tape before each
      // label. Configurable per printer via brotherMargin.
      const marginDots = Number.isFinite(Number(printerConfig.brotherMargin))
        ? Math.max(0, Math.round(Number(printerConfig.brotherMargin)))
        : 14;

      // Verified on bridge jobs only, so direct USB keeps its known sequence:
      // short labels are centered, and raster data is sent TIFF-compressed.
      const compress = Boolean(fd.isNetwork);
      const pageLines = compress ? strips.map(lines => centerShortLabel(lines, marginDots)) : strips;
      const totalPages = pageLines.length;
      if (combine && totalLabels > 1) {
        logStamp(`brother: combined ${totalLabels} labels into ${totalPages} strip(s) for hand cutting`);
      }
      const firstPageLines = pageLines[0];

      logStamp(`brother: sending ${totalPages} page(s), first page ${firstPageLines.length} raster lines (${firstPageLines[0].length} bytes/line)${pageLabel}`);

      const autocut = printerConfig.brotherAutocut !== false;

      // A per-job choice from the UI wins over the configured chain default.
      const chainRequested = labelMode ? labelMode === 'chain' : printerConfig.brotherChain === true;
      const chainEnabled = chainRequested && totalPages > 1;

      if (chainEnabled) {
        // EXPERIMENTAL: one multi-page job — invalidate + init once, then all
        // pages streamed back-to-back (0x0C between, 0x1A last), so the
        // head-to-cutter feed happens only once for the whole run. Wait for
        // completion only after sending everything, to keep the tape moving
        // continuously. Pages may be identical copies or distinct serial
        // labels — each carries its own raster.
        logStamp(`brother: chain printing ${totalPages} pages`);
        await writeToDevice(fd, buildInvalidate());
        await writeToDevice(fd, buildInitialize());

        for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
          const pageBuffer = buildChainPage({
            rasterLines: pageLines[pageIndex],
            mediaWidthMm,
            mediaLengthMm: 0,
            mediaType: status?.mediaType ?? 0x01,
            autocut,
            startingPage: pageIndex === 0,
            isLastPage: pageIndex === totalPages - 1,
            marginDots,
            compress,
          });
          await writeToDevice(fd, pageBuffer);
        }

        // The printer reports completion once per page. Hold the bridge until the
        // last one, or the next client could interrupt the rest of the chain.
        const completions = fd.isNetwork ? totalPages : 1;
        for (let pageIndex = 0; pageIndex < completions; pageIndex += 1) {
          await waitForPrintComplete(fd, getPrintTimeoutMs(fd, pageLines[pageIndex].length));
        }
      } else {
        // Each page is a complete discrete label (own init, ends with feed +
        // cut). Crucially, wait for the printer to report print-complete before
        // sending the next page — otherwise jobs stack up while the device is
        // still busy and writes fail or merge.
        for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
          if (pageIndex > 0) {
            logStamp(`brother: page ${pageIndex + 1}/${totalPages}`);
          }

          const jobBuffer = buildPrintJob({
            rasterLines: pageLines[pageIndex],
            mediaWidthMm,
            mediaLengthMm: 0,
            mediaType: status?.mediaType ?? 0x01,
            autocut,
            marginDots,
            compress,
          });

          await writeToDevice(fd, jobBuffer);
          await waitForPrintComplete(fd, getPrintTimeoutMs(fd, pageLines[pageIndex].length));
        }
      }

      logStamp(`brother: print job sent successfully to ${modelName}${totalLabels > 1 ? ` (${totalLabels} labels${chainEnabled ? ', chain' : ''})` : ''}`);
      return { devicePath, modelName, rasterLines: firstPageLines.length, copies: totalLabels, pages: totalPages };
    } finally {
      await closeDevice(fd);
    }
  };

  // A USB printer device (/dev/usb/lp*) can only be opened by one writer at a
  // time — concurrent jobs (e.g. several distinct labels uploaded at once)
  // otherwise race to open it and all but one fail with EBUSY. Serialise every
  // print through a single promise chain so jobs queue instead of colliding.
  let printChain = Promise.resolve();
  const print = args => {
    const run = () => printJob(args);
    const result = printChain.then(run, run);
    // Keep the chain alive regardless of individual job success/failure.
    printChain = result.then(() => {}, () => {});
    return result;
  };

  return {
    print,
    discoverDevices,
    resolveDevicePath,
  };
};

module.exports = {
  createBrotherService,
};
