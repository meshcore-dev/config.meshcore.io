# config.meshcore.dev

Web-based configuration tool for MeshCore Repeater, Room Server and Sensor nodes via USB serial (Web Serial API) or, for Ethernet firmware builds, over the network.

## Features

- **USB Serial connection** to MeshCore nodes using the Web Serial API
- **Network connection** to Ethernet firmware builds over WebSocket (or to any TCP console via a WebSocket bridge)
- **Read/write all configuration variables** including radio, routing, advertising and advanced settings
- **Region management** - browse the region tree, add, rename, re-parent, enable/disable flood and delete regions, and set the home and default region
- **Access control** - view the node's access list, add or remove nodes and change their roles
- **Export/Import** configuration as JSON files for backup and cloning, including regions and the access list
- **Vanity key generator** - generate custom public key prefixes using multi-core Web Workers
- **CLI console** with command auto-complete and history

## Requirements

- A MeshCore repeater / room server / sensor node
- **USB:** a browser with [Web Serial API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Serial_API)
  support (Chrome, Edge, Opera), and the page opened over HTTPS or from localhost (required by Web Serial)
- **Network connection:** any current browser, and the page opened from `http://localhost`
  ([Run it locally](#run-it-locally)). It is not available on an HTTPS site: there the tool only
  shows its USB **Connect** button.

## Run it locally

1. Get the files: clone this repository, or use GitHub's **Code > Download ZIP** and unpack it.
2. Open a terminal in that folder and start a web server:
   - Linux / macOS: `python3 -m http.server 8000 --bind 127.0.0.1`
   - Windows: `py -m http.server 8000 --bind 127.0.0.1`
   - Without Python (needs Node.js): `npx serve -l tcp://127.0.0.1:8000`
3. Open `http://localhost:8000` in your browser and leave the terminal open while you use the tool.

`--bind 127.0.0.1` keeps the server reachable from your computer only.

## Usage

1. Open the tool ([Run it locally](#run-it-locally), or an HTTPS site that hosts it)
2. Click **USB** (**Connect** on an HTTPS site) and select the serial port of your MeshCore device
3. View and modify settings, then click **Save settings**

## Network connection (Ethernet builds)

Ethernet firmware builds (e.g. `RAK_4631_repeater_ethernet`) expose the CLI on
TCP port 23 (telnet) and on a WebSocket at port 8023. Browsers cannot open raw
TCP sockets, so this tool uses the WebSocket. Web Serial is not required.

1. [Run the tool locally](#run-it-locally) and open `http://localhost:8000`.
2. Type the device's IP address (e.g. `192.168.1.50`) in the header field and click **Network**.
   The port defaults to 8023; `host:port` or a full `ws://` URL is used as typed.

Why locally: the device has no HTTPS, and browsers do not let a page from an HTTPS site
open a connection to a device without it. To keep other websites away from the console, the
firmware also only accepts pages opened from `localhost` by default. So the address field and
the **Network** button only appear on a plain `http://` page.

To find the device's address, look at your router's DHCP client list, or run `eth.status`
over USB: it shows the IP and the ports (`ETH: 192.168.1.50:23 ws:8023 ...`). If the
connection fails, check that the address answers a `ping`, that `eth.status` shows `ws:8023`,
and that no VLAN or firewall blocks TCP 8023 between this computer and the device.

To use the tool from another origin, build the firmware with
`-D ETHERNET_WS_ALLOWED_ORIGIN='"http://host:port"'` (or `-D ETHERNET_WS_ALLOW_ANY_ORIGIN=1`
to disable the check).

Only one CLI session is served at a time: a new telnet or WebSocket connection
replaces the current one, and the tool then shows "Connection lost".

Firmware without WebSocket support can still be reached through a
WebSocket-to-TCP bridge: run `websockify 8023 <device-ip>:23`, then enter the
bridge's host and port (not the device's) in the tool.

## Configuration Sections

| Section | Description |
|---------|-------------|
| **Info & Actions** | Device info, export/import, console, OTA, reboot |
| **Name & Location** | Node name (with byte counter), coordinates, interactive map |
| **Access** | Guest password, admin password |
| **Access control** | Per-node access list: public keys and their roles (read only / read-write / admin) |
| **Regions** | Region tree, flood permission per region, home region and default region |
| **Room Server** | Repeat toggle, read-only mode (room servers only) |
| **Radio** | Frequency, bandwidth, SF, CR, TX power, duty cycle, presets |
| **Advertising** | Advert interval, flood advert interval, flood max (total / unscoped / adverts) |
| **Owner Info** | Free-text owner information (with byte counter, 119 byte limit) |
| **Advanced** | Loop detection, path hash mode, interference threshold, AGC reset, TX/RX delays, multi-ACKs, CAD, RX boosted gain, ADC multiplier |

## Project Structure

```
index.html          Main application
src/gui.js          Vue 3 application logic
src/config-model.js Region tree / access list diffing and validation
lib/serial-cli.js   Serial CLI communication layer (Web Serial, WebSocket)
lib/vanity-key-generator.js   Multi-core vanity key generation
lib/vanity-key-worker.js      Web Worker for key brute-forcing
lib/ed25519-vanity.js         Minimal ed25519 arithmetic for the key search
lib/vue.esm-browser.js        Vue 3 runtime
lib/beer.min.js     Beer CSS UI framework
lib/leaflet.js      Leaflet mapping library
css/style.css       Application styles
```

## Notes

### Regions

Region edits are collected in the UI and applied by the global **Save settings**
button as a sequence of `region put` / `region remove` / `region allowf` /
`region denyf` commands, finishing with `region save`.

Because the firmware stores the home and default region by internal id, renaming
either of them drops the pointer - the tool re-issues `region home` /
`region default` automatically when that happens.

The device returns its region tree in a 160-byte reply buffer. If the tree is
large enough to be truncated, region editing is disabled rather than risk
deleting regions that were never shown. Use the console (`region`) in that case.

### Access control

Roles map to the low two bits of the firmware's permission byte: 1 read only,
2 read-write, 3 admin. Removing a node sends `setperm <key> 0`, which is how the
firmware deletes an entry. The device writes the access list to flash about 5
seconds after the last change, so the tool waits before allowing a reboot.

### Vanity keys

MeshCore derives the public key straight from the first 32 bytes of the stored
64-byte private key, so the scalar does not have to be the SHA-512 expansion of
a seed. The generator exploits that: it starts from one random clamped scalar
and walks the curve by repeatedly adding 8G (one point addition per candidate
instead of a full scalar multiplication), recovering affine coordinates for a
whole batch with a single modular inversion. That runs at roughly 550k keys/sec
per core, so an 8-character prefix is practical.

## License

MIT License - see [LICENSE](LICENSE)
