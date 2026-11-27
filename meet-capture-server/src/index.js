import 'dotenv/config';
import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { createClient } from '@deepgram/sdk';
import admin from 'firebase-admin';
import { readFileSync } from 'fs';
import twilio from 'twilio';

// ── Express HTTP app ──────────────────────────────────────────────────────────
const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
const httpServer = createServer(app);

// ── Startup config validation ─────────────────────────────────────────────────
console.log('🚀 [startup] meet-capture-server starting');
console.log('🔑 [startup] DEEPGRAM_API_KEY:', process.env.DEEPGRAM_API_KEY ? `✅ set (${process.env.DEEPGRAM_API_KEY.slice(0, 6)}…)` : '❌ MISSING');
console.log('🔑 [startup] Firebase credentials:', process.env.FIREBASE_SERVICE_ACCOUNT_JSON ? '✅ FIREBASE_SERVICE_ACCOUNT_JSON' : process.env.FIREBASE_SERVICE_ACCOUNT_PATH ? '✅ file path' : '❌ MISSING');
console.log('🔌 [startup] PORT:', process.env.PORT ?? '3001 (default)');

// ── Firebase Admin ────────────────────────────────────────────────────────────
let serviceAccount;
try {
  // Production (Railway): FIREBASE_SERVICE_ACCOUNT_JSON holds the raw JSON (or base64 of it).
  // Local dev: FIREBASE_SERVICE_ACCOUNT_PATH points at the key file.
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const rawJson = inline
    ? (inline.trim().startsWith('{') ? inline : Buffer.from(inline, 'base64').toString('utf8'))
    : readFileSync(process.env.FIREBASE_SERVICE_ACCOUNT_PATH, 'utf8');
  serviceAccount = JSON.parse(rawJson);
  console.log('🔥 [startup] Firebase service account loaded — project:', serviceAccount.project_id);
} catch (e) {
  console.error('❌ [startup] Failed to load Firebase service account:', e.message);
  process.exit(1);
}
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: 'https://studypup-b3973-default-rtdb.firebaseio.com',
});
const rtdb = admin.database();
console.log('✅ [startup] Firebase Admin READY');

// ── Deepgram ──────────────────────────────────────────────────────────────────
// Only used by the legacy Chrome-extension flow; optional for the Recall flow.
const deepgram = process.env.DEEPGRAM_API_KEY ? createClient(process.env.DEEPGRAM_API_KEY) : null;
console.log('✅ [startup] Deepgram client READY');

// ── Twilio ────────────────────────────────────────────────────────────────────
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_API_KEY     = process.env.TWILIO_API_KEY;
const TWILIO_API_SECRET  = process.env.TWILIO_API_SECRET;
const TWILIO_TWIML_APP_SID = process.env.TWILIO_TWIML_APP_SID;
const TWILIO_CALLER_ID   = process.env.TWILIO_CALLER_ID;
const SERVER_URL         = process.env.SERVER_URL ?? (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : undefined); // public URL e.g. https://your-server.com

console.log('🔑 [startup] TWILIO_ACCOUNT_SID:', TWILIO_ACCOUNT_SID ? `✅ set` : '❌ MISSING');
console.log('🔑 [startup] TWILIO_API_KEY:', TWILIO_API_KEY ? `✅ set` : '❌ MISSING');
console.log('🔑 [startup] SERVER_URL:', SERVER_URL ?? '❌ MISSING (webhooks will fail)');

// POST /twilio/token — mobile app fetches this to get a voice access token
app.post('/twilio/token', (req, res) => {
  const { identity } = req.body;
  if (!identity) return res.status(400).json({ error: 'identity required' });

  const { AccessToken } = twilio.jwt;
  const { VoiceGrant } = AccessToken;

  const token = new AccessToken(TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, {
    identity,
    ttl: 3600,
  });
  token.addGrant(new VoiceGrant({ outgoingApplicationSid: TWILIO_TWIML_APP_SID, incomingAllow: false }));

  console.log(`🔑 [twilio] Token issued — identity: ${identity}`);
  res.json({ token: token.toJwt(), identity });
});

// POST /twilio/voice — TwiML webhook: what to do when the app places a call
app.post('/twilio/voice', (req, res) => {
  const { To, From } = req.body;
  console.log(`📞 [twilio] Outbound call — To: ${To}, From: ${From}`);

  const twiml = new twilio.twiml.VoiceResponse();

  if (To) {
    const dial = twiml.dial({
      callerId: TWILIO_CALLER_ID,
      record: 'record-from-ringing-dual',
      recordingStatusCallback: `${SERVER_URL}/twilio/recording`,
      recordingStatusCallbackMethod: 'POST',
      recordingStatusCallbackEvent: 'completed',
    });
    dial.number(To);
  } else {
    twiml.say('No destination number provided.');
  }

  res.type('text/xml');
  res.send(twiml.toString());
});

// POST /twilio/call-status — called when call status changes (ringing, answered, completed)
app.post('/twilio/call-status', async (req, res) => {
  const { CallSid, CallStatus, Duration, To } = req.body;
  console.log(`📞 [twilio] Status: ${CallStatus} — SID: ${CallSid}`);

  if (CallStatus === 'completed') {
    try {
      await rtdb.ref(`sales_calls/${CallSid}`).update({
        status: 'completed',
        duration: parseInt(Duration ?? '0', 10),
        updatedAt: Date.now(),
      });
    } catch (e) {
      console.error('❌ [twilio] Failed to update call status:', e.message);
    }
  }

  res.sendStatus(200);
});

// POST /twilio/recording — called when the recording file is ready
app.post('/twilio/recording', async (req, res) => {
  const { CallSid, RecordingUrl, RecordingDuration, RecordingSid } = req.body;
  console.log(`🎙️ [twilio] Recording ready — CallSid: ${CallSid}, Duration: ${RecordingDuration}s`);

  try {
    await rtdb.ref(`sales_calls/${CallSid}`).update({
      recordingUrl: `${RecordingUrl}.mp3`,
      recordingSid: RecordingSid,
      recordingDuration: parseInt(RecordingDuration ?? '0', 10),
      recordingReady: true,
      updatedAt: Date.now(),
    });
    console.log(`✅ [twilio] Recording saved — CallSid: ${CallSid}`);
  } catch (e) {
    console.error('❌ [twilio] Failed to save recording URL:', e.message);
  }

  res.sendStatus(200);
});

// ── Recall.ai meeting bot ─────────────────────────────────────────────────────
const RECALL_API_KEY = process.env.RECALL_API_KEY;
const RECALL_REGION = process.env.RECALL_REGION ?? 'us-east-1';
const RECALL_WEBHOOK_SECRET = process.env.RECALL_WEBHOOK_SECRET;
const RECALL_BASE = `https://${RECALL_REGION}.recall.ai/api/v1`;

console.log('🔑 [startup] RECALL_API_KEY:', RECALL_API_KEY ? '✅ set' : '❌ MISSING');
console.log('🔑 [startup] RECALL_WEBHOOK_SECRET:', RECALL_WEBHOOK_SECRET ? '✅ set' : '❌ MISSING (webhooks unauthenticated / bot start disabled)');

async function recallFetch(path, init = {}) {
  const r = await fetch(`${RECALL_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Token ${RECALL_API_KEY}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await r.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!r.ok) throw new Error(`Recall ${r.status}: ${text.slice(0, 300)}`);
  return body;
}

// Verify caller is a signed-in Firebase user who owns the session
async function requireSessionOwner(req, res) {
  const sessionId = req.body?.sessionId;
  const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
  if (!sessionId || !token) { res.status(400).json({ error: 'sessionId and bearer token required' }); return null; }
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    const snap = await rtdb.ref(`meetings/${sessionId}/createdBy`).once('value');
    if (!snap.exists() || snap.val() !== decoded.uid) { res.status(403).json({ error: 'not session owner' }); return null; }
    return sessionId;
  } catch (e) {
    res.status(401).json({ error: 'invalid token' });
    return null;
  }
}

// Dev convenience: if a local ngrok agent is running, use its live public URL so a
// restarted tunnel doesn't leave bots posting to a dead address.
async function resolvePublicUrl() {
  try {
    const r = await fetch('http://127.0.0.1:4040/api/tunnels', { signal: AbortSignal.timeout(500) });
    const t = (await r.json()).tunnels?.find((x) => x.public_url?.startsWith('https://'));
    if (t) return t.public_url;
  } catch {}
  return SERVER_URL;
}

// POST /recall/start — send a Recall bot into the meeting
app.post('/recall/start', async (req, res) => {
  console.log(`🤖 [recall] /recall/start hit — session: ${String(req.body?.sessionId ?? '').slice(0, 8)}, url: ${req.body?.meetingUrl}`);
  if (!RECALL_API_KEY || !RECALL_WEBHOOK_SECRET || !SERVER_URL) {
    return res.status(500).json({ error: 'Recall not configured on server' });
  }
  const sessionId = await requireSessionOwner(req, res);
  if (!sessionId) return;
  const meetingUrl = String(req.body.meetingUrl ?? '').trim();
  if (!/^https:\/\//i.test(meetingUrl)) return res.status(400).json({ error: 'valid meetingUrl required' });

  try {
    const publicUrl = await resolvePublicUrl();
    console.log(`🌐 [recall] Webhook base: ${publicUrl}`);
    const bot = await recallFetch('/bot/', {
      method: 'POST',
      body: JSON.stringify({
        meeting_url: meetingUrl,
        bot_name: 'Notario Notetaker',
        recording_config: {
          transcript: { provider: { recallai_streaming: { mode: 'prioritize_low_latency', language_code: 'en' } } },
          realtime_endpoints: [{
            type: 'webhook',
            url: `${publicUrl}/recall/webhook?secret=${encodeURIComponent(RECALL_WEBHOOK_SECRET)}&sessionId=${encodeURIComponent(sessionId)}`,
            events: ['transcript.data'],
          }],
        },
      }),
    });
    await rtdb.ref(`meetings/${sessionId}`).update({ botId: bot.id, meetingUrl, source: 'recall' });
    console.log(`🤖 [recall] Bot ${bot.id} dispatched — session: ${sessionId.slice(0, 8)}`);
    res.json({ botId: bot.id });
  } catch (e) {
    console.error('❌ [recall] Failed to create bot:', e.message);
    res.status(502).json({ error: e.message });
  }
});

// POST /recall/stop — make the bot leave the call
app.post('/recall/stop', async (req, res) => {
  const sessionId = await requireSessionOwner(req, res);
  if (!sessionId) return;
  try {
    const snap = await rtdb.ref(`meetings/${sessionId}/botId`).once('value');
    if (snap.exists()) await recallFetch(`/bot/${snap.val()}/leave_call/`, { method: 'POST' });
    res.json({ ok: true });
  } catch (e) {
    console.error('❌ [recall] Failed to stop bot:', e.message);
    res.status(502).json({ error: e.message });
  }
});

// POST /recall/webhook — real-time transcript events from Recall
const recallSpeakers = new Map(); // sessionId → Map(participantId → index)
let recallChunkCounter = 0;
app.post('/recall/webhook', (req, res) => {
  if (!RECALL_WEBHOOK_SECRET || req.query.secret !== RECALL_WEBHOOK_SECRET) return res.sendStatus(401);
  res.sendStatus(200);

  const sessionId = String(req.query.sessionId ?? '');
  const { event, data } = req.body ?? {};
  if (!sessionId || event !== 'transcript.data') return;

  const words = data?.data?.words ?? [];
  const text = words.map((w) => w.text).join(' ').trim();
  if (!text) return;

  const participant = data?.data?.participant ?? {};
  let speakers = recallSpeakers.get(sessionId);
  if (!speakers) { speakers = new Map(); recallSpeakers.set(sessionId, speakers); }
  const pid = String(participant.id ?? participant.name ?? 'unknown');
  if (!speakers.has(pid)) speakers.set(pid, speakers.size);

  const speaker = String(speakers.get(pid));
  const speakerName = participant.name ?? null;
  const timestamp = Date.now();
  const chunkId = `${timestamp}_r${recallChunkCounter++}`;
  const chunk = { speaker, speakerName, text, timestamp };

  rtdb.ref(`meetings/${sessionId}/chunks/${chunkId}`).set(chunk)
    .catch((e) => console.error('❌ [recall] RTDB write error:', e.message));

  const phoneWs = phoneClients.get(sessionId);
  if (phoneWs && phoneWs.readyState === phoneWs.OPEN) {
    phoneWs.send(JSON.stringify({ type: 'chunk', id: chunkId, ...chunk }));
  }
});

// ── WebSocket server ──────────────────────────────────────────────────────────
const PORT = parseInt(process.env.PORT ?? '3001', 10);
const wss = new WebSocketServer({ server: httpServer });
console.log(`✅ [server] HTTP + WebSocket server on port ${PORT}`);
console.log('⏳ [server] Waiting for connections…\n');

// Phone clients indexed by sessionId so writeChunk can push directly to the phone
const phoneClients = new Map(); // sessionId → WebSocket

wss.on('connection', (clientWs, req) => {
  const remoteIp = req.socket.remoteAddress;
  let clientType = null; // 'extension' | 'phone'
  let sessionId = null;
  let deepgramLive = null;
  let rtdbChunkCounter = 0;
  let audioChunkCounter = 0;
  let isDeepgramReady = false;
  const audioBuffer = [];
  let pingInterval = null;

  console.log(`🔗 [server] New client connected — ip: ${remoteIp} | total active: ${wss.clients.size}`);

  function writeChunk(speaker, text) {
    const chunkId = `${Date.now()}_${rtdbChunkCounter++}`;
    const timestamp = Date.now();
    console.log(`💾 [rtdb] Writing chunk #${rtdbChunkCounter} — Speaker ${speaker}: "${text}"`);
    rtdb.ref(`meetings/${sessionId}/chunks/${chunkId}`).set({
      speaker,
      text,
      timestamp,
    }).then(() => {
      console.log(`✅ [rtdb] Chunk #${rtdbChunkCounter} written — id: ${chunkId}`);
    }).catch((e) => console.error('❌ [rtdb] Write error:', e.message));

    // Push chunk directly to the phone client for low-latency delivery
    const phoneWs = phoneClients.get(sessionId);
    if (!phoneWs) {
      const registered = [...phoneClients.keys()].map((k) => k.slice(0, 8)).join(', ') || 'none';
      console.warn(`⚠️ [phone] No phone client for session ${sessionId.slice(0, 8)} — registered: [${registered}]`);
    } else if (phoneWs.readyState !== phoneWs.OPEN) {
      console.warn(`⚠️ [phone] Phone socket not OPEN (readyState=${phoneWs.readyState}) — session: ${sessionId.slice(0, 8)}`);
    } else {
      phoneWs.send(JSON.stringify({ type: 'chunk', id: chunkId, speaker, text, timestamp }));
      console.log(`📲 [phone] Chunk pushed to phone — session: ${sessionId.slice(0, 8)} | Speaker ${speaker}: "${text.slice(0, 40)}${text.length > 40 ? '…' : ''}"`);
    }
  }

  function openDeepgram() {
    if (!deepgram) { console.warn('⚠️ [deepgram] DEEPGRAM_API_KEY not set — extension audio disabled'); return; }
    console.log(`🎙️ [deepgram] Opening live connection — session: ${sessionId.slice(0, 8)}`);
    deepgramLive = deepgram.listen.live({
      encoding: 'linear16',
      sample_rate: 16000,
      channels: 1,
      diarize: true,
      interim_results: true,
      punctuate: true,
      language: 'en-US',
      endpointing: 300,
    });

    deepgramLive.addListener('open', () => {
      console.log(`✅ [deepgram] Connection OPEN — session: ${sessionId.slice(0, 8)}`);
      isDeepgramReady = true;
      if (audioBuffer.length > 0) {
        console.log(`🔄 [deepgram] Flushing ${audioBuffer.length} buffered audio chunks (${audioBuffer.reduce((n, b) => n + b.length, 0)} bytes)`);
        for (const buf of audioBuffer) deepgramLive.send(buf);
        audioBuffer.length = 0;
        console.log(`✅ [deepgram] Buffer flushed — Deepgram now receiving live audio`);
      } else {
        console.log(`🎙️ [deepgram] READY — waiting for audio from extension`);
      }
    });

    deepgramLive.addListener('Results', (data) => {
      if (!data.is_final) return;

      const alt = data?.channel?.alternatives?.[0];
      if (!alt) {
        console.log('🔇 [deepgram] Results — no alternative in payload');
        return;
      }
      if (!alt.transcript) {
        console.log('🔇 [deepgram] Results — empty transcript (silence)');
        return;
      }

      const wordCount = alt.words?.length ?? 0;
      const speakers = [...new Set((alt.words ?? []).map((w) => w.speaker))];
      console.log(`📝 [deepgram] ✅ Final transcript — ${wordCount} words, speakers: [${speakers.join(',')}]: "${alt.transcript}"`);

      const words = alt.words ?? [];
      if (words.length === 0) {
        writeChunk('0', alt.transcript);
        return;
      }

      const groups = [];
      let current = null;
      for (const w of words) {
        const spk = String(w.speaker ?? '0');
        if (!current || current.speaker !== spk) {
          current = { speaker: spk, words: [] };
          groups.push(current);
        }
        current.words.push(w.punctuated_word ?? w.word);
      }

      console.log(`✂️ [deepgram] ${groups.length} speaker group(s) — writing chunks`);
      for (const group of groups) {
        const text = group.words.join(' ').trim();
        if (text) writeChunk(group.speaker, text);
      }
    });

    deepgramLive.addListener('Metadata', (data) => {
      console.log('ℹ️ [deepgram] Metadata — request_id:', data?.request_id);
    });

    deepgramLive.addListener('error', (err) => {
      console.error('❌ [deepgram] Error:', err?.message ?? err);
    });

    deepgramLive.addListener('close', () => {
      console.log('🔌 [deepgram] Connection closed');
      isDeepgramReady = false;
      deepgramLive = null;
    });
  }

  // ── Incoming messages ─────────────────────────────────────────────────────
  clientWs.on('message', async (data, isBinary) => {
    if (!isBinary) {
      try {
        const msg = JSON.parse(data.toString());
        const HIGH_SENTINEL = String.fromCharCode(0xf8ff);

        if (msg.type === 'init' && msg.sessionCode) {
          // Chrome extension client
          clientType = 'extension';
          console.log(`🖥️ [extension] Chrome extension connected — ip: ${remoteIp}`);
          console.log(`🔍 [extension] Looking up session for code: ${msg.sessionCode}`);
          const codePrefix = msg.sessionCode.toLowerCase();
          const snap = await rtdb.ref('meetings')
            .orderByKey()
            .startAt(codePrefix)
            .endAt(codePrefix + HIGH_SENTINEL)
            .once('value');

          if (!snap.exists()) {
            console.warn(`⚠️ [extension] Session NOT FOUND for code: ${msg.sessionCode}`);
            clientWs.close(4001, 'Session not found');
            return;
          }
          snap.forEach((child) => { sessionId = child.key; });
          console.log(`✅ [extension] Session resolved: ${msg.sessionCode} → ${sessionId.slice(0, 8)}`);
          console.log(`🎙️ [extension] Opening Deepgram for session: ${sessionId.slice(0, 8)}`);
          openDeepgram();
        } else if (msg.type === 'phone' && msg.sessionCode) {
          // Phone app client — registers to receive transcript chunks
          clientType = 'phone';
          console.log(`📱 [phone] Phone app connected — ip: ${remoteIp}, code: ${msg.sessionCode}`);
          const codePrefix = msg.sessionCode.toLowerCase();
          const snap = await rtdb.ref('meetings')
            .orderByKey()
            .startAt(codePrefix)
            .endAt(codePrefix + HIGH_SENTINEL)
            .once('value');

          if (!snap.exists()) {
            console.warn(`⚠️ [phone] Session NOT FOUND for code: ${msg.sessionCode}`);
            clientWs.close(4001, 'Session not found');
            return;
          }
          snap.forEach((child) => { sessionId = child.key; });
          phoneClients.set(sessionId, clientWs);
          console.log(`✅ [phone] Phone REGISTERED — session: ${sessionId.slice(0, 8)} | total phone clients: ${phoneClients.size}`);
          console.log(`🟢 [phone] Pipeline ready — phone is listening for chunks`);
          clientWs.send(JSON.stringify({ type: 'registered', sessionId }));

          // Ping every 25 s to keep the connection alive through NAT/router idle timeouts
          pingInterval = setInterval(() => {
            if (clientWs.readyState === clientWs.OPEN) {
              clientWs.ping();
              console.log(`🏓 [phone] Ping sent — session: ${sessionId.slice(0, 8)}`);
            } else {
              console.warn(`⚠️ [phone] Ping skipped — socket not open (readyState=${clientWs.readyState}), clearing interval`);
              clearInterval(pingInterval);
              pingInterval = null;
            }
          }, 25000);
        }
      } catch (e) {
        console.error('❌ [server] Failed to parse control message:', e);
      }
      return;
    }

    // Binary = raw PCM audio from extension only
    if (clientType !== 'extension' || !sessionId) return;
    audioChunkCounter++;
    if (audioChunkCounter === 1) {
      console.log(`🔊 [audio] ✅ FIRST audio bytes received from extension — session: ${sessionId.slice(0, 8)}`);
      console.log(`🎙️ [audio] Deepgram ready: ${isDeepgramReady} | buffer size: ${audioBuffer.length}`);
    }
    if (audioChunkCounter % 50 === 0) {
      console.log(`🔊 [audio] ${audioChunkCounter} chunks received — deepgram ready: ${isDeepgramReady} | buffered: ${audioBuffer.length} | chunks written: ${rtdbChunkCounter}`);
    }
    if (audioBuffer.length > 200) {
      console.warn(`⚠️ [audio] Buffer has ${audioBuffer.length} chunks — Deepgram may not have opened yet`);
    }

    if (!isDeepgramReady || !deepgramLive) {
      audioBuffer.push(data);
      if (audioBuffer.length === 1) console.log(`⏳ [audio] Deepgram not ready — buffering audio (chunk #${audioChunkCounter})`);
      return;
    }
    try {
      deepgramLive.send(data);
    } catch (e) {
      console.error('❌ [audio] Deepgram send error, buffering:', e.message);
      audioBuffer.push(data);
    }
  });

  clientWs.on('close', (code, reason) => {
    if (clientType === 'phone') {
      if (pingInterval) { clearInterval(pingInterval); pingInterval = null; }
      if (sessionId) phoneClients.delete(sessionId);
      console.log(`📱🔌 [phone] Client disconnected — session: ${sessionId?.slice(0, 8)}, code: ${code}, reason: ${reason || 'none'} | remaining phone clients: ${phoneClients.size}`);
      return;
    }
    console.log(`🖥️🔌 [extension] Disconnected — session: ${sessionId?.slice(0, 8)}, code: ${code}, total audio chunks: ${audioChunkCounter}, transcript chunks written: ${rtdbChunkCounter}`);
    if (deepgramLive) {
      console.log('🎙️ [deepgram] Finalizing session…');
      try {
        deepgramLive.finalize();
        setTimeout(() => {
          try { deepgramLive?.requestClose(); } catch (_) {}
          console.log('✅ [deepgram] Session finalized and closed');
        }, 1500);
      } catch (_) {}
    }
  });

  clientWs.on('error', (err) => {
    console.error(`❌ [server] Client WS error (type=${clientType}, session=${sessionId?.slice(0, 8)}):`, err.message);
  });
});

app.get('/health', (_req, res) => res.send('ok'));

httpServer.listen(PORT, () => {
  console.log(`✅ [server] Listening on :${PORT}`);
});
