process.on("uncaughtException", () => {});
process.on("unhandledRejection", () => {});

const UUID = (process.env.UUID || "f8355c63-24ee-4616-9fae-b61431e30459").trim();
const XHTTP_PATH = process.env.XHTTP_PATH || "/8f3a1c9d27e4";
const DOMAIN = (process.env.DOMAIN || "sample.com").trim();
const NAME = "DirectAdmin-XHTTP";
const PORT = process.env.PORT || 3000;

const http = require("http");
const net = require("net");
const dgram = require("dgram");

const uuidBytes = Buffer.from(UUID.replace(/-/g, ""), "hex");

function parseVlessHeader(buf) {
  if (buf.length < 18) return null;
  if (buf[0] !== 0) return false;
  if (!buf.subarray(1, 17).equals(uuidBytes)) return false;
  let offset = 17;
  const addonLen = buf[offset];
  offset += 1 + addonLen;
  if (buf.length < offset + 4) return null;
  const command = buf[offset];
  const port = buf.readUInt16BE(offset + 1);
  const addrType = buf[offset + 3];
  offset += 4;
  let host;
  if (addrType === 1) {
    if (buf.length < offset + 4) return null;
    host = Array.from(buf.subarray(offset, offset + 4)).join(".");
    offset += 4;
  } else if (addrType === 2) {
    if (buf.length < offset + 1) return null;
    const domainLen = buf[offset];
    if (buf.length < offset + 1 + domainLen) return null;
    host = buf.subarray(offset + 1, offset + 1 + domainLen).toString();
    offset += 1 + domainLen;
  } else if (addrType === 3) {
    if (buf.length < offset + 16) return null;
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(offset + i).toString(16));
    host = parts.join(":");
    offset += 16;
  } else {
    return false;
  }
  return { command, port, host, payload: buf.subarray(offset) };
}

const xhttpSessions = new Map();

function getXhttpSession(id) {
  let session = xhttpSessions.get(id);
  if (session) return session;
  session = {
    id,
    downloadRes: null,
    downloadBuffer: [],
    headerBuffer: Buffer.alloc(0),
    headerParsed: false,
    tcpTarget: null,
    udpSocket: null,
    udpHost: null,
    udpPort: null,
    udpBuffer: Buffer.alloc(0),
    nextSeq: 0,
    pendingPackets: new Map(),
    closed: false,
    lastActive: Date.now()
  };
  xhttpSessions.set(id, session);
  return session;
}

function closeXhttpSession(session) {
  if (session.closed) return;
  session.closed = true;
  xhttpSessions.delete(session.id);
  if (session.tcpTarget) session.tcpTarget.destroy();
  if (session.udpSocket) session.udpSocket.close();
  if (session.downloadRes && !session.downloadRes.writableEnded) session.downloadRes.end();
}

function xhttpSendDown(session, data) {
  if (session.closed) return;
  if (session.downloadRes && !session.downloadRes.writableEnded) {
    session.downloadRes.write(data);
  } else {
    session.downloadBuffer.push(data);
  }
}

function xhttpSendUdpPackets(session, data) {
  session.udpBuffer = Buffer.concat([session.udpBuffer, data]);
  while (session.udpBuffer.length >= 2) {
    const len = session.udpBuffer.readUInt16BE(0);
    if (session.udpBuffer.length < 2 + len) break;
    const packet = session.udpBuffer.subarray(2, 2 + len);
    session.udpBuffer = session.udpBuffer.subarray(2 + len);
    session.udpSocket.send(packet, session.udpPort, session.udpHost);
  }
}

function xhttpOnUploadData(session, data) {
  session.lastActive = Date.now();
  if (!session.headerParsed) {
    session.headerBuffer = Buffer.concat([session.headerBuffer, data]);
    const result = parseVlessHeader(session.headerBuffer);
    if (result === null) return;
    if (result === false) return closeXhttpSession(session);
    session.headerParsed = true;
    session.headerBuffer = Buffer.alloc(0);
    xhttpSendDown(session, Buffer.from([0, 0]));
    if (result.command === 1) {
      session.tcpTarget = net.connect(result.port, result.host, () => {
        if (result.payload.length) session.tcpTarget.write(result.payload);
      });
      session.tcpTarget.on("data", (chunk) => xhttpSendDown(session, chunk));
      session.tcpTarget.on("error", () => closeXhttpSession(session));
      session.tcpTarget.on("close", () => closeXhttpSession(session));
    } else if (result.command === 2) {
      session.udpHost = result.host;
      session.udpPort = result.port;
      session.udpSocket = dgram.createSocket(net.isIPv6(session.udpHost) ? "udp6" : "udp4");
      session.udpSocket.on("message", (msg) => {
        const packet = Buffer.alloc(2 + msg.length);
        packet.writeUInt16BE(msg.length, 0);
        msg.copy(packet, 2);
        xhttpSendDown(session, packet);
      });
      session.udpSocket.on("error", () => closeXhttpSession(session));
      if (result.payload.length) xhttpSendUdpPackets(session, result.payload);
    } else {
      closeXhttpSession(session);
    }
    return;
  }
  if (session.tcpTarget) {
    session.tcpTarget.write(data);
  } else if (session.udpSocket) {
    xhttpSendUdpPackets(session, data);
  }
}

function xhttpPadding() {
  return "X".repeat(100 + Math.floor(Math.random() * 900));
}

function handleXhttp(req, res, pathname) {
  const rest = pathname.slice(XHTTP_PATH.length + 1);
  const parts = rest.split("/").filter(Boolean);
  if (parts.length < 1 || parts.length > 2) {
    res.writeHead(404);
    res.end();
    return;
  }
  const session = getXhttpSession(parts[0]);
  session.lastActive = Date.now();
  if (req.method === "GET" && parts.length === 1) {
    session.downloadRes = res;
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      "X-Padding": xhttpPadding()
    });
    res.flushHeaders();
    for (const chunk of session.downloadBuffer) res.write(chunk);
    session.downloadBuffer = [];
    req.on("close", () => closeXhttpSession(session));
    return;
  }
  if (req.method === "POST" && parts.length === 2) {
    const seq = parseInt(parts[1], 10);
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2000000) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      res.writeHead(200, { "X-Padding": xhttpPadding() });
      res.end();
      if (session.closed || Number.isNaN(seq)) return;
      session.pendingPackets.set(seq, Buffer.concat(chunks));
      while (session.pendingPackets.has(session.nextSeq)) {
        const packet = session.pendingPackets.get(session.nextSeq);
        session.pendingPackets.delete(session.nextSeq);
        session.nextSeq += 1;
        xhttpOnUploadData(session, packet);
        if (session.closed) return;
      }
    });
    return;
  }
  if (req.method === "POST" && parts.length === 1) {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
      "X-Padding": xhttpPadding()
    });
    res.flushHeaders();
    req.on("data", (chunk) => xhttpOnUploadData(session, chunk));
    req.on("end", () => {
      if (session.tcpTarget) session.tcpTarget.end();
    });
    req.on("close", () => closeXhttpSession(session));
    return;
  }
  res.writeHead(404);
  res.end();
}

setInterval(() => {
  const now = Date.now();
  for (const session of xhttpSessions.values()) {
    if (now - session.lastActive > 180000) closeXhttpSession(session);
  }
}, 30000).unref();

function generateLink(domain, alpn, label) {
  return "vless://" + UUID + "@" + domain + ":443?encryption=none&security=tls&sni=" + domain + "&fp=chrome&type=xhttp&host=" + domain + "&path=" + encodeURIComponent(XHTTP_PATH) + "&mode=packet-up&alpn=" + encodeURIComponent(alpn) + "#" + NAME + "-" + label;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/" + UUID) {
    const domain = DOMAIN || (req.headers.host || "").split(":")[0];
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(generateLink(domain, "h2", "H2") + "\n\n" + generateLink(domain, "h3", "H3") + "\n");
    return;
  }
  if (url.pathname === XHTTP_PATH || url.pathname.startsWith(XHTTP_PATH + "/")) {
    handleXhttp(req, res, url.pathname);
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<!DOCTYPE html><html><head><title>Welcome</title></head><body><h1>It works!</h1><p>This site is under construction.</p></body></html>");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("listening on " + PORT);
  if (DOMAIN) {
    console.log(generateLink(DOMAIN, "h2", "H2"));
    console.log(generateLink(DOMAIN, "h3", "H3"));
  } else {
    console.log("open https://<your-domain>/" + UUID + " to get H2/H3 links");
  }
});
