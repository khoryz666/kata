import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Server } from "node:net";
import { Dashboard } from "../bridge/src/dashboard.ts";
import { Framer, Kind, Rtde, packet } from "../bridge/src/rtde.ts";

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

test("the framer reassembles packets split across reads and joined in one", () => {
  const a = packet(Kind.Start, Buffer.from([1]));
  const b = packet(Kind.TextMessage, Buffer.from([2, 104, 105, 0, 0]));
  const all = Buffer.concat([a, b]);
  const f = new Framer();
  assert.deepEqual(f.push(all.subarray(0, 2)), []);
  const out = f.push(all.subarray(2));
  assert.deepEqual(
    out.map((p) => p.kind),
    [Kind.Start, Kind.TextMessage],
  );
  assert.deepEqual([...out[0].payload], [1]);
});

test("RTDE: negotiates, sets up outputs and decodes data packages", async () => {
  const server = createServer((sock) => {
    const f = new Framer();
    sock.on("data", (chunk) => {
      for (const p of f.push(chunk)) {
        if (p.kind === Kind.ProtocolVersion) {
          assert.equal(p.payload.readUInt16BE(0), 2);
          sock.write(packet(Kind.ProtocolVersion, Buffer.from([1])));
        } else if (p.kind === Kind.ControlVersion) {
          const v = Buffer.alloc(16);
          [5, 15, 0, 123].forEach((n, i) => v.writeUInt32BE(n, i * 4));
          sock.write(packet(Kind.ControlVersion, v));
        } else if (p.kind === Kind.SetupOutputs) {
          assert.equal(p.payload.readDoubleBE(0), 125);
          assert.equal(p.payload.subarray(8).toString(), "timestamp,actual_q,robot_mode");
          sock.write(packet(Kind.SetupOutputs, Buffer.concat([Buffer.from([1]), Buffer.from("DOUBLE,VECTOR6D,INT32")])));
        } else if (p.kind === Kind.Start) {
          sock.write(packet(Kind.Start, Buffer.from([1])));
          const data = Buffer.alloc(1 + 8 + 48 + 4);
          data.writeUInt8(1, 0);
          data.writeDoubleBE(12.5, 1);
          [0, -1.57, 1.2, -0.5, -1.57, 0.25].forEach((q, i) => data.writeDoubleBE(q, 9 + i * 8));
          data.writeInt32BE(7, 57);
          const whole = packet(Kind.Data, data);
          // Deliver it in two pieces, as TCP may.
          sock.write(whole.subarray(0, 20));
          setTimeout(() => sock.write(whole.subarray(20)), 20);
        }
      }
    });
  });
  const port = await listen(server);
  const rtde = new Rtde("127.0.0.1", port);
  try {
    await rtde.connect();
    assert.equal(await rtde.controlVersion(), "5.15.0.123");
    await rtde.setupOutputs(["timestamp", "actual_q", "robot_mode"]);
    const got = new Promise<Record<string, unknown>>((resolve) => rtde.once("data", resolve));
    await rtde.start();
    assert.deepEqual(await got, { timestamp: 12.5, actual_q: [0, -1.57, 1.2, -0.5, -1.57, 0.25], robot_mode: 7 });
  } finally {
    rtde.close();
    server.close();
  }
});

test("RTDE: an unknown output variable is an error, not silence", async () => {
  const server = createServer((sock) => {
    const f = new Framer();
    sock.on("data", (chunk) => {
      for (const p of f.push(chunk)) {
        if (p.kind === Kind.ProtocolVersion) sock.write(packet(Kind.ProtocolVersion, Buffer.from([1])));
        if (p.kind === Kind.SetupOutputs) sock.write(packet(Kind.SetupOutputs, Buffer.concat([Buffer.from([1]), Buffer.from("DOUBLE,NOT_FOUND")])));
      }
    });
  });
  const port = await listen(server);
  const rtde = new Rtde("127.0.0.1", port);
  try {
    await rtde.connect();
    await assert.rejects(rtde.setupOutputs(["timestamp", "nonsense"]), /nonsense/);
  } finally {
    rtde.close();
    server.close();
  }
});

test("Dashboard: reads the greeting and pairs each command with its reply", async () => {
  const server = createServer((sock) => {
    sock.write("Connected: Universal Robots Dashboard Server\n");
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const cmd = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const reply = cmd === "robotmode" ? "Robotmode: IDLE" : cmd === "power on" ? "Powering on" : "could not understand: '" + cmd + "'";
        // Split replies across writes to exercise line buffering.
        sock.write(reply.slice(0, 3));
        setTimeout(() => sock.write(reply.slice(3) + "\n"), 5);
      }
    });
  });
  const port = await listen(server);
  const dash = new Dashboard("127.0.0.1", port);
  try {
    assert.match(await dash.connect(), /Dashboard Server/);
    const [a, b] = await Promise.all([dash.send("robotmode"), dash.send("power on")]);
    assert.equal(a, "Robotmode: IDLE");
    assert.equal(b, "Powering on");
  } finally {
    dash.close();
    server.close();
  }
});
