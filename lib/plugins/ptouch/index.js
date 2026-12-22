// ╭────────────────────────────╮
// │  lib/plugins/ptouch        │
// │  Server-side ptouch-print  │
// │  availability poller       │
// ╰────────────────────────────╯
const path = require('path');
const { execFile } = require('child_process');

let brotherDevice = null;
try {
  brotherDevice = require('../../brother/device');
} catch {
  // Brother module not available; CLI-only detection will be used.
}

const { isNetworkDevice, isNetworkDeviceBusy } = require('../../brother/network');
const { DEFAULT_HEAD } = require('../../brother/models');

const DEFAULT_INTERVAL_MS = 5000;
const DEFAULT_TIMEOUT_MS = 2500;
const PLUGIN_ID = 'ptouch';
const PT_TOUCH_COMMAND = 'ptouch-print';
const DEFAULT_CONFIG = {
  enabled: true,
  intervalSeconds: 5,
};
const CONFIG_HELP_COMMENT = 'Watches ptouch-print for the tape printer and keeps tape width fresh.';

const toNormalizedCommandName = value => path.basename(String(value || '').trim()).toLowerCase();

const isBrotherModePrinter = printerConfig => printerConfig?.printMode === 'brother';

const resolveTargetPrinterIds = parsedConfig => {
  const configuredPrinterIds = Object.entries(parsedConfig?.printers || {})
    .filter(([, printerConfig]) => (
      toNormalizedCommandName(printerConfig?.cliCommand) === PT_TOUCH_COMMAND
      || isBrotherModePrinter(printerConfig)
    ))
    .map(([printerId]) => printerId);

  const configuredPluginPrinterIds = Array.isArray(parsedConfig?.plugins?.ptouch?.printerIds)
    ? parsedConfig.plugins[PLUGIN_ID].printerIds
      .map(printerId => String(printerId || '').trim())
      .filter(Boolean)
    : [];

  return Array.from(new Set([
    ...configuredPluginPrinterIds,
    ...configuredPrinterIds,
  ]));
};

const resolveIntervalMs = pluginConfig => {
  const rawIntervalMs = pluginConfig?.intervalMs ?? pluginConfig?.pollMs;
  const rawIntervalSeconds = pluginConfig?.intervalSeconds ?? pluginConfig?.pollSeconds;
  const numericIntervalMs = Number.parseInt(rawIntervalMs, 10);
  const numericIntervalSeconds = Number.parseFloat(rawIntervalSeconds);

  if (Number.isFinite(numericIntervalMs) && numericIntervalMs >= 250) {
    return numericIntervalMs;
  }

  if (Number.isFinite(numericIntervalSeconds) && numericIntervalSeconds > 0) {
    return Math.max(250, Math.round(numericIntervalSeconds * 1000));
  }

  return DEFAULT_INTERVAL_MS;
};

const resolveTimeoutMs = pluginConfig => {
  const numericTimeoutMs = Number.parseInt(pluginConfig?.timeoutMs, 10);
  return Number.isFinite(numericTimeoutMs) && numericTimeoutMs >= 250
    ? numericTimeoutMs
    : DEFAULT_TIMEOUT_MS;
};

const parseMediaWidthMm = outputText => {
  const match = String(outputText || '').match(/media width\s*=\s*(\d{1,2})\s*mm/i);
  return match ? Number.parseInt(match[1], 10) : null;
};

const parseMaxPrintWidthPx = outputText => {
  const match = String(outputText || '').match(/maximum printing width(?: for this tape)? is\s*(\d+)\s*px/i);
  return match ? Number.parseInt(match[1], 10) : null;
};

const parsePrinterDetected = outputText => /found on usb bus/i.test(String(outputText || ''));
const parseNoPrinterDetected = outputText => /no p-?touch printer found on usb/i.test(String(outputText || ''));

// Native USB probe for brother-mode printers.  Falls back gracefully when
// the brother module is unavailable or the platform isn't Linux.
const probeNativeUsb = async () => {
  if (!brotherDevice) return null;

  try {
    const devices = await brotherDevice.discoverDevices();
    if (devices.length === 0) return { online: false, nativeProbe: true };

    const device = devices[0];
    let status = null;

    try {
      status = await brotherDevice.probeDevice(device.path);
    } catch {
      // Device visible but not responding to status request; treat as online
      // since we can at least see it on the bus.
    }

    return {
      online: true,
      mediaWidthMm: status?.mediaWidthMm || null,
      maxPrintWidthPx: device.headWidthPx || null,
      printerDetected: true,
      noPrinterDetected: false,
      errorCode: null,
      errorMessage: null,
      nativeProbe: true,
      output: `${device.modelName || 'Brother P-touch'} found at ${device.path}`,
    };
  } catch (error) {
    return {
      online: false,
      errorCode: error.code || null,
      errorMessage: error.message,
      nativeProbe: true,
    };
  }
};

// Probe one bridge-attached printer. Returns null while a job holds the
// bridge, since the printer is plainly in use and must not be interrupted.
const probeNetworkPrinter = async device => {
  if (isNetworkDeviceBusy(device)) return null;

  try {
    const status = await brotherDevice.probeDevice(device);
    if (!status) return { online: false, errorMessage: 'unrecognised status reply' };
    return {
      online: true,
      mediaWidthMm: status.mediaWidthMm || null,
      maxPrintWidthPx: DEFAULT_HEAD.headWidthPx,
    };
  } catch (error) {
    return { online: false, errorMessage: error.message };
  }
};

const probePtouchState = ({ timeoutMs }) => new Promise(resolve => {
  execFile(PT_TOUCH_COMMAND, ['--info'], {
    encoding: 'utf8',
    timeout: timeoutMs,
  }, (error, stdout = '', stderr = '') => {
    const output = `${stdout}\n${stderr}`.trim();
    const printerDetected = parsePrinterDetected(output);
    const noPrinterDetected = parseNoPrinterDetected(output);

    if (error) {
      if (error.code !== 'ENOENT' && noPrinterDetected) {
        resolve({
          online: false,
          mediaWidthMm: parseMediaWidthMm(output),
          maxPrintWidthPx: parseMaxPrintWidthPx(output),
          printerDetected: false,
          noPrinterDetected: true,
          errorCode: null,
          errorMessage: null,
          output,
        });
        return;
      }

      resolve({
        online: false,
        mediaWidthMm: null,
        maxPrintWidthPx: null,
        printerDetected,
        noPrinterDetected,
        errorCode: error.code || null,
        errorMessage: error.message || 'ptouch-print probe failed',
        output,
      });
      return;
    }

    resolve({
      online: printerDetected,
      mediaWidthMm: parseMediaWidthMm(output),
      maxPrintWidthPx: parseMaxPrintWidthPx(output),
      printerDetected,
      noPrinterDetected,
      errorCode: null,
      errorMessage: null,
      output,
    });
  });
});

const createPlugin = ({
  runtimeConfig,
  serverSave,
  reloadPrinters,
  logStamp = () => {},
  errorLogStamp = () => {},
}) => {
  let pollTimer = null;
  let polling = false;
  let currentTargetPrinterIds = [];
  let brotherModePrinterIds = new Set();
  // Bridge-attached printers are tracked one by one, apart from local USB.
  let networkPrinters = new Map();
  let networkSignatures = new Map();
  let networkPolling = false;
  let currentIntervalMs = DEFAULT_INTERVAL_MS;
  let currentTimeoutMs = DEFAULT_TIMEOUT_MS;
  let lastObservedState = null;
  let enabled = false;
  let disabledByFailure = false;
  let hasLoggedStartup = false;
  let lastProbeFailureSignature = null;

  const clearPollTimer = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const buildStateSignature = state => JSON.stringify({
    online: Boolean(state?.online),
    mediaWidthMm: Number.isFinite(state?.mediaWidthMm) ? state.mediaWidthMm : null,
    maxPrintWidthPx: Number.isFinite(state?.maxPrintWidthPx) ? state.maxPrintWidthPx : null,
  });

  const buildProbeFailureSignature = state => JSON.stringify({
    errorCode: state?.errorCode || null,
    errorMessage: state?.errorMessage || null,
  });

  // Availability always reflects the real probe result. Testing mode only
  // skips the actual print dispatch (see printing.js); it must not report a
  // printer as online when nothing is connected.
  const getEffectiveState = nextState => ({
    ...nextState,
    online: Boolean(nextState?.online),
  });

  const disablePlugin = reason => {
    if (disabledByFailure) {
      return;
    }

    disabledByFailure = true;
    enabled = false;
    clearPollTimer();
    errorLogStamp(`ptouch server plugin disabled: ${reason}`);
  };

  const applyObservedState = (nextState, printerIds = currentTargetPrinterIds) => {
    printerIds.forEach(printerId => {
      serverSave?.setPrinterOnline?.(printerId, nextState.online);

      if (Number.isFinite(nextState.mediaWidthMm)) {
        serverSave?.setPrinterPreference?.(printerId, 'lastTapeWidthMm', nextState.mediaWidthMm);
      }

      // Kept apart from lastTapeWidthMm, which a user can override in the UI.
      const loadedTapeWidthMm = nextState.online ? nextState.mediaWidthMm || null : null;
      if ((serverSave?.getPrinterPreferences?.(printerId)?.loadedTapeWidthMm ?? null) !== loadedTapeWidthMm) {
        serverSave?.setPrinterPreference?.(printerId, 'loadedTapeWidthMm', loadedTapeWidthMm);
      }

      // Persist the physical head width so the label builder can size the
      // canvas to the printable area rather than the raw tape width.
      if (Number.isFinite(nextState.maxPrintWidthPx)) {
        serverSave?.setPrinterPreference?.(printerId, 'headWidthPx', nextState.maxPrintWidthPx);
      }
    });
  };

  // Choose the right probe strategy based on whether the target printers
  // use the ptouch-print CLI or the native brother USB transport.
  const runProbe = async () => {
    const hasBrotherMode = brotherModePrinterIds.size > 0;
    const hasCliMode = currentTargetPrinterIds.some(id => !brotherModePrinterIds.has(id));

    // Native USB probe takes priority when available.
    if (hasBrotherMode && brotherDevice) {
      const nativeResult = await probeNativeUsb();
      if (nativeResult) return nativeResult;
    }

    // Fall back to ptouch-print CLI probe for cli-mode printers or when
    // native probe returned nothing.
    if (hasCliMode || !brotherDevice) {
      return probePtouchState({ timeoutMs: currentTimeoutMs });
    }

    return {
      online: false,
      noPrinterDetected: true,
      errorCode: null,
      errorMessage: null,
    };
  };

  const runNetworkPoll = async () => {
    if (!enabled || networkPolling || networkPrinters.size === 0) return;
    networkPolling = true;

    try {
      const targets = networkPrinters;
      const results = await Promise.all(Array.from(targets, async ([printerId, device]) => (
        [printerId, device, await probeNetworkPrinter(device)]
      )));
      // Config may have changed while the probes were running.
      if (!enabled || targets !== networkPrinters) return;

      let changed = false;
      results.forEach(([printerId, device, state]) => {
        if (!state) return;
        applyObservedState(state, [printerId]);
        const signature = buildStateSignature(state);
        if (networkSignatures.get(printerId) === signature) return;
        networkSignatures.set(printerId, signature);
        changed = true;
        logStamp(
          `ptouch bridge ${printerId} (${device}): ${state.online ? 'online' : 'offline'}`
          + `${state.mediaWidthMm ? ` (${state.mediaWidthMm}mm)` : ''}`
          + `${state.errorMessage ? ` - ${state.errorMessage}` : ''}`
        );
      });
      if (changed) reloadPrinters('server-plugin-ptouch');
    } catch (error) {
      errorLogStamp('ptouch bridge poll failed:', error.message);
    } finally {
      networkPolling = false;
    }
  };

  const runPoll = async () => {
    void runNetworkPoll();

    if (!enabled || polling || currentTargetPrinterIds.length === 0) {
      return;
    }

    polling = true;

    try {
      const observedState = await runProbe();
      const nextState = getEffectiveState(observedState);
      const previousSignature = buildStateSignature(lastObservedState);
      const nextSignature = buildStateSignature(nextState);
      const failureSignature = buildProbeFailureSignature(observedState);

      applyObservedState(nextState);

      if (observedState.errorMessage) {
        if (failureSignature !== lastProbeFailureSignature) {
          errorLogStamp(`ptouch server plugin probe failed: ${observedState.errorMessage}`);
        }

        lastProbeFailureSignature = failureSignature;

        // Only disable the plugin for CLI probe failures; native USB
        // failures are transient and worth retrying.
        if (!observedState.nativeProbe) {
          disablePlugin(
            observedState.errorCode === 'ENOENT'
              ? 'could not find "ptouch-print"; plugin stopped to avoid stale state'
              : 'probe command failed; plugin stopped to avoid stale state'
          );
        }
        return;
      } else {
        lastProbeFailureSignature = null;
      }

      if (observedState.noPrinterDetected) {
        logStamp('ptouch server plugin did not find a connected label maker. Leaving the plugin active so it can detect the printer when it returns.');
      } else if (!observedState.printerDetected && !observedState.nativeProbe) {
        errorLogStamp('ptouch server plugin did not find a connected label maker in the "--info" output. Plugin stopped to avoid stale state.');
        disablePlugin('no connected ptouch printer was reported by "ptouch-print --info"');
        return;
      }

      if (previousSignature !== nextSignature) {
        lastObservedState = nextState;
        logStamp(
          `ptouch server plugin detected state change: ${nextState.online ? 'online' : 'offline'}`
          + `${Number.isFinite(nextState.mediaWidthMm) ? ` (${nextState.mediaWidthMm}mm)` : ''}`
          + `${Number.isFinite(nextState.maxPrintWidthPx) ? ` (${nextState.maxPrintWidthPx}px max)` : ''}`
        );
        reloadPrinters('server-plugin-ptouch');
      } else {
        lastObservedState = nextState;
      }

      if (!hasLoggedStartup) {
        hasLoggedStartup = true;
        logStamp(
          `ptouch server plugin polling ${currentTargetPrinterIds.join(', ')} every ${currentIntervalMs}ms.`
        );
      }
    } catch (error) {
      errorLogStamp('ptouch server plugin poll failed:', error.message);
    } finally {
      polling = false;
    }
  };

  const syncConfig = parsedConfig => {
    const pluginConfig = parsedConfig?.plugins?.[PLUGIN_ID] || null;
    const nextTargetPrinterIds = resolveTargetPrinterIds(parsedConfig);

    if (!pluginConfig || pluginConfig.enabled === false || nextTargetPrinterIds.length === 0) {
      enabled = false;
      disabledByFailure = false;
      clearPollTimer();
      lastObservedState = null;
      lastProbeFailureSignature = null;
      hasLoggedStartup = false;
      currentTargetPrinterIds = nextTargetPrinterIds;
      networkPrinters = new Map();
      networkSignatures = new Map();
      return;
    }

    disabledByFailure = false;
    enabled = true;
    const nextNetworkPrinters = new Map(
      nextTargetPrinterIds
        .map(id => [id, parsedConfig?.printers?.[id]])
        .filter(([, cfg]) => isBrotherModePrinter(cfg) && isNetworkDevice(cfg.brotherDevice))
        .map(([id, cfg]) => [id, cfg.brotherDevice])
    );
    // reloadPrinters() re-enters syncConfig, so keep the known states unless
    // the bridge list really changed; otherwise every poll looks like news.
    if (JSON.stringify([...nextNetworkPrinters]) !== JSON.stringify([...networkPrinters])) {
      networkPrinters = nextNetworkPrinters;
      networkSignatures = new Map();
    }
    currentTargetPrinterIds = nextTargetPrinterIds.filter(id => !networkPrinters.has(id));
    brotherModePrinterIds = new Set(
      Object.entries(parsedConfig?.printers || {})
        .filter(([id, cfg]) => isBrotherModePrinter(cfg) && !networkPrinters.has(id))
        .map(([id]) => id)
    );
    currentTimeoutMs = resolveTimeoutMs(pluginConfig);

    const nextIntervalMs = resolveIntervalMs(pluginConfig);

    if (!pollTimer || nextIntervalMs !== currentIntervalMs) {
      clearPollTimer();
      currentIntervalMs = nextIntervalMs;
      pollTimer = setInterval(runPoll, currentIntervalMs);
    }

    void runPoll();
  };

  return {
    id: PLUGIN_ID,
    defaultConfig: DEFAULT_CONFIG,
    configHelpComment: CONFIG_HELP_COMMENT,
    syncConfig,
    stop() {
      disabledByFailure = false;
      enabled = false;
      clearPollTimer();
    },
  };
};

module.exports = {
  createPlugin,
};
