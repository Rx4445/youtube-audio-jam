/**
 * Lightweight MQTT 3.1.1 over WebSockets (TLS) client for Spotify Jam-style
 * synchronized listening across iPhone and Chrome Extension clients.
 */
class JamMqttClient {
  constructor() {
    this.brokerUrls = [
      'wss://broker.hivemq.com:8884/mqtt',
      'wss://test.mosquitto.org:8081/mqtt',
      'wss://broker.emqx.io:8884/mqtt'
    ];
    this.brokerIndex = 0;
    this.ws = null;
    this.clientId = 'chr-' + Math.random().toString(36).slice(2, 10);
    this.role = 'none'; // 'none' | 'host' | 'guest'
    this.roomCode = '';
    this.status = 'Offline';
    this.clockOffsetMs = 0;
    this.connected = false;
    this.shouldStayConnected = false;
    this.packetId = 1;
    this.buffer = new Uint8Array(0);
    this.keepAliveTimer = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.connectTimer = null;
    this.pendingState = null;

    this.onState = null;
    this.onGuestEnqueue = null;
    this.onHostEnded = null;
    this.onStatusChange = null;
  }

  static generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = '';
    for (let i = 0; i < 6; i++) {
      out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
  }

  get prefix() {
    return `yt-audio-jam/v1/rooms/${this.roomCode}`;
  }
  get stateTopic() { return `${this.prefix}/state`; }
  get guestTopic() { return `${this.prefix}/guest`; }
  get pingTopic() { return `${this.prefix}/ping`; }
  get pongTopic() { return `${this.prefix}/pong/${this.clientId}`; }

  setStatus(text) {
    this.status = text;
    if (this.onStatusChange) this.onStatusChange(text);
  }

  startHosting(code) {
    this.disconnect(false);
    this.roomCode = (code || JamMqttClient.generateRoomCode()).toUpperCase();
    this.role = 'host';
    this.clockOffsetMs = 0;
    this.shouldStayConnected = true;
    this.brokerIndex = 0;
    this.connect();
    return this.roomCode;
  }

  joinRoom(code) {
    const cleaned = (code || '').trim().toUpperCase();
    if (!cleaned) return;
    this.disconnect(false);
    this.roomCode = cleaned;
    this.role = 'guest';
    this.clockOffsetMs = 0;
    this.shouldStayConnected = true;
    this.brokerIndex = 0;
    this.connect();
  }

  leaveOrEnd() {
    const wasHost = this.role === 'host';
    this.disconnect(wasHost);
    this.role = 'none';
    this.roomCode = '';
    this.clockOffsetMs = 0;
    this.setStatus('Offline');
  }

  publishState(state) {
    if (this.role !== 'host') return;
    if (!this.connected) {
      this.pendingState = state;
      return;
    }
    this.pendingState = null;
    const payload = new TextEncoder().encode(JSON.stringify(state));
    this.sendPacket(this.buildPublish(this.stateTopic, payload, true));
  }

  disconnect(clearRetained) {
    this.shouldStayConnected = false;
    if (clearRetained && this.connected && this.roomCode) {
      const ended = new TextEncoder().encode(JSON.stringify({
        hostId: this.clientId,
        seq: 999999,
        videoId: null,
        queue: [],
        isPlaying: false,
        position: 0,
        sentAtMs: Date.now(),
        speed: 1.0,
        pitch: 1.0,
        ended: true
      }));
      this.sendPacket(this.buildPublish(this.stateTopic, ended, true));
      this.sendPacket(new Uint8Array([0xE0, 0x00]));
    }
    this.connected = false;
    clearInterval(this.keepAliveTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.connectTimer);
    this.keepAliveTimer = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.connectTimer = null;
    this.pendingState = null;
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
    this.buffer = new Uint8Array(0);
  }

  connect() {
    if (!this.shouldStayConnected) return;
    const url = this.brokerUrls[this.brokerIndex % this.brokerUrls.length];
    this.setStatus('Connecting...');
    this.connected = false;
    this.buffer = new Uint8Array(0);

    const ws = new WebSocket(url, 'mqtt');
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => {
      if (this.ws === ws && !this.connected) {
        try { ws.close(); } catch (_) {}
        this.handleLost();
      }
    }, 4000);

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.sendPacket(this.buildConnect(this.clientId));
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      const chunk = new Uint8Array(ev.data);
      const merged = new Uint8Array(this.buffer.length + chunk.length);
      merged.set(this.buffer);
      merged.set(chunk, this.buffer.length);
      this.buffer = merged;
      this.drainBuffer();
    };
    ws.onerror = () => {
      if (this.ws === ws) this.handleLost();
    };
    ws.onclose = () => {
      if (this.ws === ws) this.handleLost();
    };
  }

  handleLost() {
    if (!this.shouldStayConnected) return;
    this.connected = false;
    clearInterval(this.keepAliveTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.connectTimer);
    this.keepAliveTimer = null;
    this.pingTimer = null;
    this.connectTimer = null;
    this.ws = null;
    this.setStatus('Reconnecting...');
    this.brokerIndex++;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), 1500);
  }

  drainBuffer() {
    while (this.buffer.length >= 2) {
      const type = (this.buffer[0] >> 4) & 0x0F;
      let mult = 1;
      let val = 0;
      let idx = 1;
      let completeHeader = true;
      while (true) {
        if (idx >= this.buffer.length) {
          completeHeader = false;
          break;
        }
        const b = this.buffer[idx++];
        val += (b & 0x7F) * mult;
        if ((b & 0x80) === 0) break;
        mult *= 128;
      }
      if (!completeHeader || this.buffer.length < idx + val) break;
      const payload = this.buffer.slice(idx, idx + val);
      this.buffer = this.buffer.slice(idx + val);
      this.processPacket(type, payload);
    }
  }

  processPacket(type, payload) {
    if (type === 2) { // CONNACK
      if (payload.length < 2 || payload[1] !== 0) {
        this.handleLost();
        return;
      }
      this.connected = true;
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.setStatus(this.role === 'host' ? `Hosting ${this.roomCode}` : `Synced to ${this.roomCode}`);

      if (this.role === 'host') {
        this.sendPacket(this.buildSubscribe([this.guestTopic, this.pingTopic]));
        if (this.pendingState) {
          const st = this.pendingState;
          this.pendingState = null;
          this.publishState(st);
        }
      } else if (this.role === 'guest') {
        this.sendPacket(this.buildSubscribe([this.stateTopic, this.pongTopic]));
        this.sendClockPing();
        this.pingTimer = setInterval(() => this.sendClockPing(), 10000);
      }

      this.keepAliveTimer = setInterval(() => {
        this.sendPacket(new Uint8Array([0xC0, 0x00]));
      }, 20000);
    } else if (type === 3) { // PUBLISH
      if (payload.length < 2) return;
      const tLen = (payload[0] << 8) | payload[1];
      const start = 2 + tLen;
      if (payload.length < start) return;
      const dec = new TextDecoder();
      const topic = dec.decode(payload.slice(2, start));
      const bodyStr = dec.decode(payload.slice(start));
      if (!bodyStr) return;
      try {
        const msg = JSON.parse(bodyStr);
        if (topic === this.stateTopic && this.role === 'guest') {
          if (msg.ended) {
            this.setStatus('Host ended Jam');
            if (this.onHostEnded) this.onHostEnded();
            this.leaveOrEnd();
          } else if (this.onState) {
            this.onState(msg);
          }
        } else if (topic === this.guestTopic && this.role === 'host') {
          if (msg.action === 'enqueue' && msg.track && this.onGuestEnqueue) {
            this.onGuestEnqueue(msg.track);
          }
        } else if (topic === this.pingTopic && this.role === 'host') {
          const pong = new TextEncoder().encode(JSON.stringify({
            guestId: msg.guestId,
            t0Ms: msg.t0Ms,
            hostNowMs: Date.now()
          }));
          this.sendPacket(this.buildPublish(`${this.prefix}/pong/${msg.guestId}`, pong, false));
        } else if (topic === this.pongTopic && this.role === 'guest' && msg.guestId === this.clientId) {
          const t1 = Date.now();
          const rtt = Math.max(0, t1 - msg.t0Ms);
          const offset = (msg.hostNowMs + rtt * 0.5) - t1;
          this.clockOffsetMs = Math.abs(this.clockOffsetMs) < 1
            ? offset
            : (this.clockOffsetMs * 0.6 + offset * 0.4);
        }
      } catch (_) {}
    }
  }

  sendClockPing() {
    if (this.role !== 'guest' || !this.connected) return;
    const payload = new TextEncoder().encode(JSON.stringify({
      guestId: this.clientId,
      t0Ms: Date.now()
    }));
    this.sendPacket(this.buildPublish(this.pingTopic, payload, false));
  }

  sendPacket(bytes) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(bytes);
    }
  }

  encodeStr(str) {
    const b = new TextEncoder().encode(str);
    const out = new Uint8Array(2 + b.length);
    out[0] = (b.length >> 8) & 0xFF;
    out[1] = b.length & 0xFF;
    out.set(b, 2);
    return out;
  }

  encodeVarLen(len) {
    const out = [];
    let x = len;
    do {
      let d = x % 128;
      x = Math.floor(x / 128);
      if (x > 0) d |= 0x80;
      out.push(d);
    } while (x > 0);
    return new Uint8Array(out);
  }

  concat(...arrays) {
    const total = arrays.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) {
      out.set(a, offset);
      offset += a.length;
    }
    return out;
  }

  buildConnect(clientId) {
    const vh = this.concat(this.encodeStr('MQTT'), new Uint8Array([4, 2, 0, 30]));
    const pl = this.encodeStr(clientId);
    return this.concat(new Uint8Array([0x10]), this.encodeVarLen(vh.length + pl.length), vh, pl);
  }

  buildSubscribe(topics) {
    this.packetId = (this.packetId + 1) & 0xFFFF || 1;
    const vh = new Uint8Array([(this.packetId >> 8) & 0xFF, this.packetId & 0xFF]);
    const parts = topics.map((t) => this.concat(this.encodeStr(t), new Uint8Array([0])));
    const pl = this.concat(...parts);
    return this.concat(new Uint8Array([0x82]), this.encodeVarLen(vh.length + pl.length), vh, pl);
  }

  buildPublish(topic, payloadBytes, retain) {
    const vh = this.encodeStr(topic);
    const hdr = new Uint8Array([retain ? 0x31 : 0x30]);
    return this.concat(hdr, this.encodeVarLen(vh.length + payloadBytes.length), vh, payloadBytes);
  }
}
