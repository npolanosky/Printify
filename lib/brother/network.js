// ╭────────────────────────────╮
// │  brother/network.js       │
// │  TCP device I/O for a     │
// │  P-touch behind the       │
// │  ESPHome USB bridge       │
// ╰────────────────────────────╯
const net = require('net');

const DEFAULT_PORT = 9100;
const CONNECT_TIMEOUT_MS = 5000;

const isNetworkDevice = device => /^tcp:\/\//i.test(String(device || '').trim());

// Accepts tcp://host or tcp://host:port and nothing else.
const parseNetworkDevice = device => {
  let url;

  try {
    url = new URL(String(device || '').trim());
  } catch {
    throw new Error(`Invalid network printer address "${device}"; expected tcp://host:port`);
  }

  const hasExtras = url.username || url.password || url.search || url.hash
    || (url.pathname && url.pathname !== '/');

  if (url.protocol !== 'tcp:' || !url.hostname || hasExtras) {
    throw new Error(`Invalid network printer address "${device}"; expected tcp://host:port`);
  }

  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port ? Number(url.port) : DEFAULT_PORT,
  };
};

// The bridge serves one client at a time. Within this process, jobs and
// availability probes for one bridge take turns through this queue.
const queues = new Map();

const acquire = async key => {
  const previous = queues.get(key) || Promise.resolve();
  let unlock;
  const current = new Promise(resolve => { unlock = resolve; });
  queues.set(key, current);
  await previous;

  return () => {
    if (queues.get(key) === current) queues.delete(key);
    unlock();
  };
};

const deviceKey = device => {
  const { host, port } = parseNetworkDevice(device);
  return `${host.toLowerCase()}:${port}`;
};

const isNetworkDeviceBusy = device => queues.has(deviceKey(device));

const closedError = cause => {
  const error = new Error(
    `Printer bridge closed the connection${cause ? ` (${cause.message})` : ''}.`
    + ' Check that the printer is on and connected to the bridge.'
  );
  error.code = 'EBRIDGECLOSED';
  return error;
};

const connect = ({ host, port }) => new Promise((resolve, reject) => {
  const socket = net.connect({ host, port });
  const fail = error => {
    socket.destroy();
    const wrapped = new Error(`Cannot reach printer bridge at ${host}:${port}: ${error.message}`);
    wrapped.code = error.code;
    reject(wrapped);
  };
  const timer = setTimeout(() => fail(new Error('connection timed out')), CONNECT_TIMEOUT_MS);

  socket.once('error', fail);
  socket.once('connect', () => {
    clearTimeout(timer);
    socket.off('error', fail);
    resolve(socket);
  });
  socket.once('close', () => clearTimeout(timer));
});

const openNetworkDevice = async device => {
  const release = await acquire(deviceKey(device));
  let socket;

  try {
    socket = await connect(parseNetworkDevice(device));
  } catch (error) {
    release();
    throw error;
  }

  socket.setNoDelay(true);

  let received = Buffer.alloc(0);
  let failure = null;
  let wake = () => {};

  socket.on('data', chunk => {
    received = Buffer.concat([received, chunk]);
    wake();
  });
  socket.on('error', error => { failure = closedError(error); });
  socket.on('close', () => {
    failure = failure || closedError();
    wake();
  });

  return {
    isNetwork: true,

    write: data => new Promise((resolve, reject) => {
      if (failure || socket.destroyed) {
        reject(failure || closedError());
        return;
      }
      socket.write(data, error => (error ? reject(failure || closedError(error)) : resolve()));
    }),

    // Bytes that arrive before a timeout stay buffered, so frame alignment
    // survives a retry.
    read: async (length, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;

      while (received.length < length) {
        if (failure) throw failure;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Read timed out after ${timeoutMs}ms (got ${received.length}/${length} bytes)`);
        }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, remaining);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = () => {};
      }

      const result = Buffer.from(received.subarray(0, length));
      received = received.subarray(length);
      return result;
    },

    close: async () => {
      if (!socket.destroyed) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 1000);
          socket.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
          socket.end();
        });
        socket.destroy();
      }
      release();
    },
  };
};

module.exports = {
  isNetworkDevice,
  parseNetworkDevice,
  isNetworkDeviceBusy,
  openNetworkDevice,
};
