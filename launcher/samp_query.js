// ============================================================================
// samp_query.js — Нативный SA-MP 0.3.7 UDP Query клиент (онлайн, название, пинг)
// ============================================================================

const dgram = require("dgram");

function buildQueryPacket(ip, port, opcode) {
  const parts = ip.split(".").map(n => parseInt(n, 10) & 0xff);
  const buf = Buffer.alloc(11);
  buf.write("SAMP", 0, 4, "ascii");
  buf[4] = parts[0];
  buf[5] = parts[1];
  buf[6] = parts[2];
  buf[7] = parts[3];
  buf.writeUInt16LE(port, 8);
  buf.write(opcode, 10, 1, "ascii");
  return buf;
}

function querySampServer(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    const started = Date.now();
    let settled = false;

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch (_) {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      done({ online: false, players: 0, maxPlayers: 100, hostname: "Сервер недоступен", gamemode: "-", ping: 0 });
    }, timeoutMs);

    socket.on("error", () => {
      done({ online: false, players: 0, maxPlayers: 100, hostname: "Ошибка сети", gamemode: "-", ping: 0 });
    });

    socket.on("message", (msg) => {
      try {
        if (msg.length < 16 || msg.toString("ascii", 0, 4) !== "SAMP") return;
        const ping = Math.max(1, Date.now() - started);
        let offset = 11;

        const passworded = msg.readUInt8(offset); offset += 1;
        const players = msg.readUInt16LE(offset); offset += 2;
        const maxPlayers = msg.readUInt16LE(offset); offset += 2;

        const hostLen = msg.readUInt32LE(offset); offset += 4;
        const hostname = msg.toString("latin1", offset, offset + hostLen); offset += hostLen;

        const modeLen = msg.readUInt32LE(offset); offset += 4;
        const gamemode = msg.toString("latin1", offset, offset + modeLen); offset += modeLen;

        done({
          online: true,
          passworded: Boolean(passworded),
          players,
          maxPlayers,
          hostname,
          gamemode,
          ping
        });
      } catch (_) {
        done({ online: false, players: 0, maxPlayers: 100, hostname: "Ошибка ответа", gamemode: "-", ping: 0 });
      }
    });

    const packet = buildQueryPacket(host, port, "i");
    socket.send(packet, port, host);
  });
}

module.exports = { querySampServer };
