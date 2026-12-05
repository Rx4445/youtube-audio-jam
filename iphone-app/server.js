const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const PORT = parseInt(process.env.PORT || '3456', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');
const WORKLET_PATH = path.join(__dirname, '..', 'pitch-processor.js');
const CACHE_TTL_MS = 30 * 60 * 1000;

const infoCache = new Map();
const pendingResolves = new Map();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

/**
 * Extracts an 11-character YouTube video ID from a URL or raw ID string.
 */
function extractVideoId(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;

  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname === 'youtu.be') {
      const id = parsed.pathname.slice(1).split('/')[0];
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    const vParam = parsed.searchParams.get('v');
    if (vParam && /^[A-Za-z0-9_-]{11}$/.test(vParam)) return vParam;
    const parts = parsed.pathname.split('/').filter(Boolean);
    const idx = parts.findIndex((p) => p === 'shorts' || p === 'embed' || p === 'live');
    if (idx !== -1 && parts[idx + 1] && /^[A-Za-z0-9_-]{11}$/.test(parts[idx + 1])) {
      return parts[idx + 1];
    }
  } catch (_) {}
  return null;
}

function runYtDlp(args) {
  return new Promise((resolve, reject) => {
    execFile(
      'python',
      ['-m', 'yt_dlp', ...args],
      { maxBuffer: 16 * 1024 * 1024, timeout: 30000 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message || 'yt-dlp failed').trim()));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(new Error('Failed to parse yt-dlp output: ' + parseErr.message));
        }
      }
    );
  });
}

/**
 * Resolves and caches direct m4a/AAC audio stream metadata for iOS compatibility.
 */
async function resolveAudioInfo(videoId, forceRefresh = false) {
  const cached = infoCache.get(videoId);
  if (!forceRefresh && cached && (Date.now() - cached.resolvedAt) < CACHE_TTL_MS) {
    return cached;
  }

  if (!forceRefresh && pendingResolves.has(videoId)) {
    return pendingResolves.get(videoId);
  }

  const task = (async () => {
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    const data = await runYtDlp([
      '-J',
      '--no-playlist',
      '--no-warnings',
      '-f', 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio',
      url
    ]);

    const streamUrl = data.url || (Array.isArray(data.requested_formats) && data.requested_formats[0]?.url);
    if (!streamUrl) {
      throw new Error('No playable audio stream URL returned');
    }

    const ext = data.ext || 'm4a';
    const mimeType = ext === 'm4a' || ext === 'mp4'
      ? 'audio/mp4'
      : (ext === 'webm' ? 'audio/webm' : 'audio/mpeg');

    const entry = {
      id: videoId,
      title: data.title || 'YouTube Audio',
      channel: data.uploader || data.channel || 'YouTube',
      duration: data.duration || 0,
      thumbnail: data.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      streamUrl,
      headers: data.http_headers || {},
      mimeType,
      resolvedAt: Date.now()
    };

    infoCache.set(videoId, entry);
    return entry;
  })();

  pendingResolves.set(videoId, task);
  try {
    return await task;
  } finally {
    pendingResolves.delete(videoId);
  }
}

async function searchYouTube(query) {
  const data = await runYtDlp([
    '--flat-playlist',
    '-J',
    '--no-warnings',
    `ytsearch10:${query}`
  ]);

  const entries = Array.isArray(data.entries) ? data.entries : [];
  return entries
    .filter((e) => e && e.id)
    .map((e) => ({
      id: e.id,
      title: e.title || 'Untitled',
      channel: e.uploader || e.channel || 'YouTube',
      duration: e.duration || 0,
      thumbnail: (Array.isArray(e.thumbnails) && e.thumbnails[e.thumbnails.length - 1]?.url)
        || `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`
    }));
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/**
 * Proxies the upstream YouTube audio stream to iOS Safari with full HTTP Range (206) support.
 */
function proxyStreamRequest(req, res, info, allowRetry = true, redirectCount = 0) {
  const target = new URL(info.streamUrl);
  const client = target.protocol === 'https:' ? https : http;

  const headers = {
    'User-Agent': info.headers['User-Agent'] || 'Mozilla/5.0',
    'Accept': '*/*'
  };
  if (req.headers.range) {
    headers['Range'] = req.headers.range;
  }

  const upstreamReq = client.request(target, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers }, async (upstreamRes) => {
    if ([301, 302, 303, 307, 308].includes(upstreamRes.statusCode) && upstreamRes.headers.location && redirectCount < 5) {
      upstreamRes.resume();
      const redirected = { ...info, streamUrl: new URL(upstreamRes.headers.location, target).toString() };
      proxyStreamRequest(req, res, redirected, allowRetry, redirectCount + 1);
      return;
    }

    if ((upstreamRes.statusCode === 403 || upstreamRes.statusCode === 410) && allowRetry) {
      upstreamRes.resume();
      try {
        const refreshed = await resolveAudioInfo(info.id, true);
        proxyStreamRequest(req, res, refreshed, false, 0);
      } catch (err) {
        if (!res.headersSent) sendJson(res, 502, { error: 'Stream refresh failed: ' + err.message });
      }
      return;
    }

    const resHeaders = {
      'Content-Type': upstreamRes.headers['content-type'] || info.mimeType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    };
    if (upstreamRes.headers['content-length']) {
      resHeaders['Content-Length'] = upstreamRes.headers['content-length'];
    }
    if (upstreamRes.headers['content-range']) {
      resHeaders['Content-Range'] = upstreamRes.headers['content-range'];
    }

    res.writeHead(upstreamRes.statusCode || 200, resHeaders);
    if (req.method === 'HEAD') {
      upstreamRes.resume();
      res.end();
      return;
    }
    upstreamRes.pipe(res);
  });

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, { error: 'Upstream stream error: ' + err.message });
    } else {
      res.destroy();
    }
  });

  req.on('close', () => {
    upstreamReq.destroy();
  });

  upstreamReq.end();
}

function serveFile(res, filePath, contentType) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.length,
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  if (pathname === '/api/health') {
    sendJson(res, 200, { ok: true, cacheSize: infoCache.size });
    return;
  }

  if (pathname === '/api/search') {
    const q = (reqUrl.searchParams.get('q') || '').trim();
    if (!q) {
      sendJson(res, 400, { error: 'Missing query parameter q' });
      return;
    }
    try {
      const results = await searchYouTube(q);
      sendJson(res, 200, { results });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (pathname === '/api/info') {
    const raw = reqUrl.searchParams.get('v') || '';
    const videoId = extractVideoId(raw);
    if (!videoId) {
      sendJson(res, 400, { error: 'Invalid YouTube URL or video ID' });
      return;
    }
    try {
      const info = await resolveAudioInfo(videoId);
      sendJson(res, 200, {
        id: info.id,
        title: info.title,
        channel: info.channel,
        duration: info.duration,
        thumbnail: info.thumbnail,
        mimeType: info.mimeType,
        streamUrl: `/api/stream?v=${encodeURIComponent(info.id)}`
      });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (pathname === '/api/stream') {
    const raw = reqUrl.searchParams.get('v') || '';
    const videoId = extractVideoId(raw);
    if (!videoId) {
      sendJson(res, 400, { error: 'Invalid video ID' });
      return;
    }
    try {
      const info = await resolveAudioInfo(videoId);
      proxyStreamRequest(req, res, info, true, 0);
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (pathname === '/pitch-processor.js') {
    serveFile(res, WORKLET_PATH, 'application/javascript; charset=utf-8');
    return;
  }

  const safePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.normalize(path.join(PUBLIC_DIR, safePath));
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  const ext = path.extname(resolved).toLowerCase();
  serveFile(res, resolved, MIME_TYPES[ext] || 'application/octet-stream');
});

function getLanUrls(port) {
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) {
        urls.push(`http://${iface.address}:${port}`);
      }
    }
  }
  return urls;
}

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`YouTube Audio Jam iPhone Server listening on http://localhost:${PORT}`);
    const lan = getLanUrls(PORT);
    if (lan.length > 0) {
      console.log('Open on your iPhone Safari (same Wi-Fi / Tailscale):');
      lan.forEach((u) => console.log(`  ${u}`));
    }
  });
}

module.exports = { server, extractVideoId };
