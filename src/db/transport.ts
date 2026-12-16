import { request } from "node:http";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { AppError } from "../errors.js";
import type { ConnectionConfig } from "./types.js";

/** CONNECT always uses a numeric destination already approved by createEngine. */
export function proxyStream(config: ConnectionConfig, target: string): Promise<Duplex> {
  const proxy = config.proxy!;
  const endpoint = (isIP(target) === 6 ? "[" + target + "]" : target) + ":" + config.port;
  return new Promise((resolve, reject) => {
    const req = request({ method: "CONNECT", agent: false, host: proxy.host, port: proxy.port,
      path: endpoint, headers: { Host: endpoint } });
    const timer = setTimeout(() => req.destroy(new Error("代理连接超时")), config.connectTimeoutMs ?? 20000);
    req.once("error", error => { clearTimeout(timer); reject(error); });
    req.once("connect", (response, socket, head) => {
      clearTimeout(timer);
      if (response.statusCode !== 200) {
        socket.destroy();
        return reject(new AppError("CONNECTION_FAILED", "代理拒绝连接，HTTP " + response.statusCode));
      }
      socket.setKeepAlive(config.tcpKeepAlive ?? true);
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.end();
  });
}

// pg expects a fresh Socket and explicitly calls connect even on an SSH/CONNECT stream.
// A forwarded stream is already connected. Never dial the target a second time.
export function postgresTransport(stream: NodeJS.ReadWriteStream) {
  const socket = stream as Duplex & { setNoDelay?: () => void; setKeepAlive?: () => void };
  socket.setNoDelay ??= () => {};
  socket.setKeepAlive ??= () => {};
  return Object.assign(socket, { connect() { queueMicrotask(() => socket.emit("connect")); return socket; } });
}
