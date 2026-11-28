/**
 * Firmware upload to a device in Ethernet DFU mode (the Ethernet version of the
 * OTAFIX bootloader), from the browser over a WebSocket.
 *
 * The bootloader speaks the same legacy serial DFU protocol as
 * `adafruit-nrfutil dfu serial --singlebank` (HCI packets in SLIP frames); this
 * is a port of that uploader (nordicsemi/dfu/dfu_transport_serial.py), with the
 * same packets, timings and "no retransmission" behaviour.
 */

export class EthDfuError extends Error {}

// ---------------------------------------------------------------- DFU package (.zip)

const MAX_ZIP_SIZE = 8 * 1024 * 1024;   // a firmware.zip is well under 1 MB
const MAX_BIN_SIZE = 1024 * 1024;       // nRF52840 flash size: nothing larger can be an application
const MAX_DAT_SIZE = 512;               // init packet: 14 bytes in practice
const MAX_MANIFEST_SIZE = 64 * 1024;

// MeshCore Ethernet builds that can be updated over Ethernet contain this string
// (they look for it in the bootloader); every Ethernet build has the eth.status command.
const ETH_DFU_MARKER = 'OTAFIX-ETHDFU-1';
const ETH_CLI_MARKER = 'eth.status';

function containsAscii(bytes, text) {
  const first = text.charCodeAt(0);
  for (let i = bytes.indexOf(first); i >= 0 && i + text.length <= bytes.length; i = bytes.indexOf(first, i + 1)) {
    let k = 1;
    while (k < text.length && bytes[i + k] === text.charCodeAt(k)) k++;
    if (k === text.length) return true;
  }
  return false;
}

/**
 * Read a DFU package (the firmware.zip produced by the MeshCore build) and
 * return its application image and init packet. Everything is checked here
 * (zip structure and checksums, manifest, firmware checksum), before anything
 * is sent to a device.
 * @param {Blob} file
 * @returns {Promise<{bin: Uint8Array, dat: Uint8Array, name: string, ethernet: 'ota' | 'no-ota' | 'no'}>}
 *   ethernet: what the image looks like, for a warning before uploading (it is
 *   not refused here). 'ota': an Ethernet build that can be updated over
 *   Ethernet again; 'no-ota': an Ethernet build without that; 'no': not an
 *   Ethernet build, the node would no longer be reachable over the network.
 */
export async function readDfuPackage(file) {
  if (file.size > MAX_ZIP_SIZE) throw new Error('This file is too large to be a firmware update package');
  const zip = openZip(new Uint8Array(await file.arrayBuffer()));
  if (!zip.has('manifest.json')) throw new Error('Not a firmware update package (.zip with a manifest.json)');
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(await zip.read('manifest.json', MAX_MANIFEST_SIZE))).manifest;
  } catch (e) {
    throw new Error(`The package has an invalid manifest.json${e.zip ? ` (${e.message})` : ''}`);
  }
  if (!manifest || typeof manifest !== 'object') throw new Error('The package has an invalid manifest.json');
  if (manifest.softdevice || manifest.bootloader || manifest.softdevice_bootloader) {
    throw new Error('This package updates the bootloader or SoftDevice. Ethernet updates only support application firmware; use USB for this one.');
  }
  const app = manifest.application;
  if (!app || typeof app !== 'object') throw new Error('The package contains no application firmware');
  if (typeof app.bin_file !== 'string' || typeof app.dat_file !== 'string' || !zip.has(app.bin_file) || !zip.has(app.dat_file)) {
    throw new Error('The package is missing its firmware files');
  }
  const bin = await zip.read(app.bin_file, MAX_BIN_SIZE, 'The firmware image in the package is too large for this device');
  const dat = await zip.read(app.dat_file, MAX_DAT_SIZE);
  if (!bin.length) throw new Error('The firmware image in the package is empty');
  // The bootloader refuses (and restarts on) an image that is not a whole number of 32-bit words
  if (bin.length % 4) throw new Error('The firmware image in the package has an invalid size');
  if (!dat.length) throw new Error('The package is missing its firmware files');
  // The init packet of this DFU version ends with the CRC16 of the image, which
  // the bootloader checks after programming: catch a mismatch before erasing.
  const crc = app.init_packet_data?.firmware_crc16;
  if (typeof crc === 'number') {
    const actual = crc16(bin);
    const inDat = dat.length >= 2 ? dat[dat.length - 2] | (dat[dat.length - 1] << 8) : -1;
    if (actual !== crc || actual !== inDat) {
      throw new Error('The firmware image does not match its checksum: the package is damaged, download or build it again');
    }
  }
  const ethernet = containsAscii(bin, ETH_DFU_MARKER) ? 'ota' : containsAscii(bin, ETH_CLI_MARKER) ? 'no-ota' : 'no';
  return { bin, dat, name: file.name || 'firmware.zip', ethernet };
}

// Errors of the zip reader (plain Errors with a message for the user)
function zipError(message) { return Object.assign(new Error(message), { zip: true }); }

// Minimal ZIP reader: central directory, stored or deflated entries, read on
// demand (only the files the manifest names get unpacked) with a size limit.
function openZip(zip) {
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // End of central directory record: search backwards (it may be followed by a comment)
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65535); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw zipError('Not a .zip file');
  const damaged = () => zipError('Damaged .zip file');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (p + 46 > zip.length || dv.getUint32(p, true) !== 0x02014b50) throw damaged();
    const nameLen = dv.getUint16(p + 28, true);
    if (p + 46 + nameLen > zip.length) throw damaged();
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen));
    if (entries.has(name)) throw damaged();  // ambiguous: which one would be the firmware?
    entries.set(name, {
      flags: dv.getUint16(p + 8, true),
      method: dv.getUint16(p + 10, true),
      crc: dv.getUint32(p + 16, true),
      csize: dv.getUint32(p + 20, true),
      usize: dv.getUint32(p + 24, true),
      local: dv.getUint32(p + 42, true),
    });
    p += 46 + nameLen + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
  }

  return {
    has: (name) => entries.has(name),
    async read(name, maxSize, tooLarge = `${name} in the package is too large`) {
      const e = entries.get(name);
      if (e.flags & 1) throw zipError('The .zip file is password-protected');
      if (e.usize > maxSize) throw zipError(tooLarge);
      if (e.local + 30 > zip.length || dv.getUint32(e.local, true) !== 0x04034b50) throw damaged();
      const start = e.local + 30 + dv.getUint16(e.local + 26, true) + dv.getUint16(e.local + 28, true);
      if (start + e.csize > zip.length) throw damaged();
      const raw = zip.subarray(start, start + e.csize);
      let data;
      if (e.method === 0) data = raw;
      else if (e.method === 8) data = await inflateRaw(raw, e.usize);
      else throw zipError(`Unsupported compression in ${name}`);
      if (data.length !== e.usize || crc32(data) !== e.crc) throw damaged();
      return data;
    },
  };
}

// Inflate exactly `size` bytes (the size the zip directory declares): stops
// reading as soon as there is more, so a "zip bomb" can't exhaust memory.
async function inflateRaw(data, size) {
  if (typeof DecompressionStream === 'undefined') throw zipError('This browser cannot unpack compressed .zip files');
  const out = new Uint8Array(size);
  let n = 0;
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > size) throw zipError('Damaged .zip file');
      out.set(value, n);
      n += value.length;
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw zipError('Damaged .zip file');
  }
  return out.subarray(0, n);
}

let crcTable;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (c >>> 1) ^ 0xEDB88320 : c >>> 1;
      crcTable[i] = c;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// ---------------------------------------------------------------- HCI / SLIP packets

const DFU_INIT_PACKET = 1;
const DFU_START_PACKET = 3;
const DFU_DATA_PACKET = 4;
const DFU_STOP_DATA_PACKET = 5;
const DFU_UPDATE_MODE_APP = 4;

const DFU_PACKET_MAX_SIZE = 512;
const FLASH_PAGE_SIZE = 4096;
const FLASH_PAGE_ERASE_TIME = 89.7;                       // ms, nRF52 worst case
const FLASH_PAGE_WRITE_TIME = (FLASH_PAGE_SIZE / 4) * 0.1; // ms (0.1 ms per word)
// nrfutil waits 1 s for an acknowledgement on USB. Here TCP already retransmits
// what the network loses, which can take a few seconds, and a lost connection
// is detected by itself: giving up early would only abort updates that were
// about to continue.
const ACK_TIMEOUT = 5000;  // ms
const CONFIRM_TIMEOUT = 5000;  // ms, for the device to end the connection after a good update

function u32(v) { return [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF]; }

function crc16(bytes, crc = 0xFFFF) {
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc >> 8) & 0x00FF) | ((crc << 8) & 0xFF00);
    crc ^= bytes[i];
    crc ^= (crc & 0x00FF) >> 4;
    crc ^= (crc << 8) << 4;
    crc ^= ((crc & 0x00FF) << 4) << 1;
    crc &= 0xFFFF;
  }
  return crc;
}

/** One HCI packet, SLIP-encoded with its 0xC0 delimiters. */
export function hciPacket(seq, payload) {
  const len = payload.length;
  const hdr = [
    seq | (((seq + 1) % 8) << 3) | (1 << 6) | (1 << 7),  // seq, ack, data integrity, reliable
    14 | ((len & 0x000F) << 4),                           // packet type 14
    (len & 0x0FF0) >> 4,
  ];
  hdr.push((~(hdr[0] + hdr[1] + hdr[2]) + 1) & 0xFF);
  const body = [...hdr, ...payload];
  const crc = crc16(body);
  body.push(crc & 0xFF, (crc >> 8) & 0xFF);

  const out = [0xC0];
  for (const b of body) {
    if (b === 0xC0) out.push(0xDB, 0xDC);
    else if (b === 0xDB) out.push(0xDB, 0xDD);
    else out.push(b);
  }
  out.push(0xC0);
  return new Uint8Array(out);
}

const cancelled = () => Object.assign(new EthDfuError('Upload cancelled'), { code: 'cancelled' });

// Resolves after `ms`; rejects at once when `signal` aborts
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(cancelled()); return; }
    const onAbort = () => { clearTimeout(timer); reject(cancelled()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ---------------------------------------------------------------- uploader

/**
 * Upload `pkg` (from readDfuPackage) to ws://host:port.
 * @param {string} url  ws:// URL of the bootloader's DFU port
 * @param {{bin: Uint8Array, dat: Uint8Array}} pkg
 * @param {{onProgress?: (sent: number, total: number) => void,
 *          onStatus?: (text: string, stage: 'connect' | 'erase' | 'send' | 'activate') => void,
 *          signal?: AbortSignal, connectTimeout?: number}} [opts]
 *   onStatus: 'erase' is reported just before the packet that makes the device
 *   erase its firmware is sent: from then on the old firmware is gone.
 *   connectTimeout: how long to keep trying to connect (the device needs a few
 *   seconds to reboot into the bootloader and bring the link up). Default 60 s.
 *   signal: cancels the upload (the promise rejects right away).
 * @returns {Promise<boolean>} true when the device confirmed the update (it
 *   ends the connection itself once the new firmware is validated); false when
 *   everything was sent and acknowledged but that confirmation did not come.
 * @throws {EthDfuError} with a message for the user; `code` is 'unreachable'
 *   when the update port never answered (nothing was sent), 'cancelled' after
 *   a cancel
 */
export async function ethDfuUpload(url, pkg, opts = {}) {
  const { onProgress = () => {}, onStatus = () => {}, signal } = opts;
  let parsed = null;
  try { parsed = new URL(url); } catch (_) {}
  if (!parsed || (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') || !parsed.hostname) {
    throw new EthDfuError(`Invalid device address (${url})`);
  }

  onStatus('Waiting for the device to open its update port...', 'connect');
  const ws = await connectWithRetry(url, opts.connectTimeout ?? 60000, signal);

  // Acknowledgements are SLIP frames: bytes between two 0xC0. Only complete,
  // non-empty frames are counted, whatever way they are split over messages.
  const acks = [];  // first byte of each frame: the HCI header with the ack number
  let inFrame = false;
  let frameLen = 0;
  let first = 0;
  let closed = false;
  let wake = null;
  ws.onmessage = (e) => {
    if (!(e.data instanceof ArrayBuffer)) return;
    const bytes = new Uint8Array(e.data);
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] !== 0xC0) { if (inFrame && frameLen++ === 0) first = bytes[i]; }
      else if (inFrame && frameLen) { acks.push(first); inFrame = false; }
      else { inFrame = true; frameLen = 0; }  // start (or back-to-back delimiters)
    }
    if (wake) wake();
  };
  ws.onclose = () => { closed = true; if (wake) wake(); };

  // Wait for the acknowledgement of packet `seq`. Like adafruit-nrfutil there is
  // no retransmission (TCP delivers or the connection drops), but the ack number
  // is checked: the bootloader answers a packet it could not take in sequence
  // with the number it still expects, and going on would program a broken image.
  const waitAck = (seq, signal) => new Promise((resolve, reject) => {
    const finish = (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', check);
      wake = null;
      if (err) reject(err); else resolve();
    };
    const check = () => {
      if (signal?.aborted) finish(cancelled());
      else if (acks.length) {
        const ok = ((acks.shift() >> 3) & 7) === (seq + 1) % 8;
        finish(ok ? null : new EthDfuError('The device did not accept the data (packet out of sequence)'));
      }
      else if (closed) finish(new EthDfuError('Lost the connection to the device'));
    };
    const timer = setTimeout(() => finish(new EthDfuError('No answer from the device (timed out waiting for acknowledgement)')), ACK_TIMEOUT);
    signal?.addEventListener('abort', check);
    wake = check;
    check();
  });

  let seq = 0;
  const send = async (payload, cancellable = true) => {
    if (signal?.aborted) throw cancelled();
    if (closed) throw new EthDfuError('Lost the connection to the device');
    seq = (seq + 1) % 8;
    ws.send(hciPacket(seq, payload));
    await waitAck(seq, cancellable ? signal : undefined);
  };

  try {
    const { bin, dat } = pkg;

    onStatus('Starting update (erasing flash)...', 'erase');
    await send([...u32(DFU_START_PACKET), ...u32(DFU_UPDATE_MODE_APP), ...u32(0), ...u32(0), ...u32(bin.length)]);
    // The device erases the whole application area before taking more data
    await sleep(Math.max(500, (Math.floor(bin.length / FLASH_PAGE_SIZE) + 1) * FLASH_PAGE_ERASE_TIME), signal);

    await send([...u32(DFU_INIT_PACKET), ...dat, 0, 0]);

    onStatus('Sending firmware...', 'send');
    const packets = Math.ceil(bin.length / DFU_PACKET_MAX_SIZE);
    for (let i = 0; i < packets; i++) {
      await send([...u32(DFU_DATA_PACKET), ...bin.subarray(i * DFU_PACKET_MAX_SIZE, (i + 1) * DFU_PACKET_MAX_SIZE)]);
      onProgress(Math.min((i + 1) * DFU_PACKET_MAX_SIZE, bin.length), bin.length);
      // Every 8 packets (one 4 KB flash page) the CPU blocks while writing flash
      if (i % 8 === 0) await sleep(FLASH_PAGE_WRITE_TIME, signal);
    }
    await sleep(FLASH_PAGE_WRITE_TIME, signal);  // last page

    onStatus('Activating new firmware...', 'activate');
    // Not cancellable once this packet is sent: the device has everything, and
    // "cancelled" would be wrong when it then starts the new firmware.
    await send(u32(DFU_STOP_DATA_PACKET), false);
    // The bootloader now checks the image against the init packet's checksum.
    // When it is good it saves its settings, closes the connection itself and
    // starts the firmware; when it is not, it stays in update mode with the
    // connection open.
    const end = Date.now() + CONFIRM_TIMEOUT;
    while (!closed && Date.now() < end) await sleep(50);
    return closed;
  } finally {
    ws.onclose = ws.onmessage = null;
    ws.close();
  }
}

// One connection attempt. Rejects with `fatal` set when retrying can't help.
function openSocket(url, timeout, signal) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      // e.g. a ws:// address from an https:// page (browser security rule)
      const err = new EthDfuError(`The browser refused to connect to ${url}: ${e.message}`);
      err.fatal = true;
      reject(err);
      return;
    }
    ws.binaryType = 'arraybuffer';
    const finish = (err) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      ws.onopen = ws.onclose = null;
      if (err) { ws.close(); reject(err); } else resolve(ws);
    };
    const onAbort = () => finish(cancelled());
    const timer = setTimeout(() => finish(new EthDfuError('Timed out connecting')), timeout);
    signal?.addEventListener('abort', onAbort);
    ws.onopen = () => finish();
    ws.onerror = () => {};
    ws.onclose = () => finish(new EthDfuError('Could not connect'));
  });
}

// Keep trying until the update port answers (connection refused while the
// device is still rebooting). The connection is kept: probing and closing would
// make the bootloader re-open its socket and refuse the next attempt briefly.
async function connectWithRetry(url, timeout, signal) {
  const end = Date.now() + timeout;
  for (;;) {
    if (signal?.aborted) throw cancelled();
    try {
      return await openSocket(url, 3000, signal);
    } catch (e) {
      if (e.fatal || signal?.aborted) throw e;
      if (Date.now() + 1000 >= end) {
        const u = new URL(url);
        const port = u.port || (u.protocol === 'wss:' ? '443' : '80');
        throw Object.assign(new EthDfuError(`Could not reach the device's update port (${u.hostname}:${port}). ` +
          `Check that this PC can reach the device's network and that TCP ${port} isn't blocked. ` +
          'If nothing was uploaded, the device goes back to its current firmware after 5 minutes.'), { code: 'unreachable' });
      }
      await sleep(1000, signal);
    }
  }
}
