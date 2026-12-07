import { spawn } from 'child_process';
import { bin as cloudflaredBin } from 'cloudflared';
import WebSocket, { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 8080;
const DAHUA_RTSP = process.env.DAHUA_RTSP;
const CF_HOSTNAME = (process.env.CF_HOSTNAME || 'https://normanszobotka.com').replace(/^https?:\/\//, '');

const wss = new WebSocketServer({ port: PORT });
console.log(`WebSocket server running on port ${PORT}`);

wss.on('connection', (ws, req) => {
  console.log(`[WS] Client connected from ${req.socket.remoteAddress}`);
  ws.on('close', () => console.log('[WS] Client disconnected'));
  ws.on('error', (err) => console.error('[WS Error]', err.message));
});

function broadcast(payload) {
  const message = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

function startTunnel() {
  console.log(`Starting cloudflared (${cloudflaredBin}) for ${CF_HOSTNAME} -> 127.0.0.1:8554`);
  const cf = spawn(cloudflaredBin, [
    'access', 'tcp',
    '--hostname', CF_HOSTNAME,
    '--url', '127.0.0.1:8554'
  ]);

  cf.stdout.on('data', (d) => console.log('[cloudflared]', d.toString().trim()));
  cf.stderr.on('data', (d) => console.error('[cloudflared]', d.toString().trim()));
  cf.on('error', (err) => console.error('[cloudflared spawn err]', err.message));
  cf.on('close', (code) => {
    console.error(`[cloudflared] exited (${code}), restarting in 5s...`);
    setTimeout(startTunnel, 5000);
  });
}

function startMediaPipeline() {
  if (!DAHUA_RTSP) {
    console.error('DAHUA_RTSP environment variable is missing!');
    return;
  }

  console.log('[Media] Connecting single RTSP stream...');
  const ffmpeg = spawn('ffmpeg', [
    '-rtsp_transport', 'tcp',
    '-i', DAHUA_RTSP,

    '-map', '0:a?',
    '-acodec', 'pcm_s16le',
    '-ar', '16000',
    '-ac', '1',
    '-f', 's16le',
    'pipe:1',

    '-map', '0:v:0',
    '-vf', 'fps=1/3,scale=640:-1',
    '-q:v', '5',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:3',

    '-map', '0:v:0',
    '-vf', "fps=2,scale=320:-1,select='gt(scene,0.12)',showinfo",
    '-f', 'null',
    '-'
  ], {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe']
  });

  ffmpeg.stdout.on('data', (chunk) => {
    broadcast({ type: 'cctv_audio', audio: chunk.toString('base64') });
  });

  let jpegBuffer = Buffer.alloc(0);
  const SOI = Buffer.from([0xff, 0xd8]);
  const EOI = Buffer.from([0xff, 0xd9]);

  ffmpeg.stdio[3].on('data', (chunk) => {
    jpegBuffer = Buffer.concat([jpegBuffer, chunk]);
    let start = jpegBuffer.indexOf(SOI);
    let end = jpegBuffer.indexOf(EOI, start + 2);

    while (start !== -1 && end !== -1) {
      const frame = jpegBuffer.subarray(start, end + 2);
      broadcast({
        type: 'cctv_snapshot',
        image: frame.toString('base64'),
        timestamp: new Date().toISOString()
      });
      jpegBuffer = jpegBuffer.subarray(end + 2);
      start = jpegBuffer.indexOf(SOI);
      end = jpegBuffer.indexOf(EOI, start + 2);
    }
  });

  let lastMotionTime = 0;
  ffmpeg.stderr.on('data', (data) => {
    const text = data.toString();
    if (text.includes('Parsed_showinfo') && text.includes('pts_time:')) {
      const now = Date.now();
      if (now - lastMotionTime > 5000) {
        lastMotionTime = now;
        console.log('[Motion] Motion detected!');
        broadcast({
          type: 'cctv_motion',
          message: 'Motion detected on camera',
          timestamp: new Date().toISOString()
        });
      }
    } else if (text.includes('Error') || text.includes('refused') || text.includes('401') || text.includes('Stream #')) {
      console.error('[FFmpeg]', text.trim());
    }
  });

  ffmpeg.on('close', (code) => {
    console.log(`[Media] Stream exited (${code}), reconnecting in 5s...`);
    setTimeout(startMediaPipeline, 5000);
  });
}

startTunnel();
setTimeout(startMediaPipeline, 5000);
