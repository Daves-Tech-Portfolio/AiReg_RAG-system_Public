import sourceUpdates from '../api/source-updates.js';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import health from '../api/health.js';
import search from '../api/search.js';
import answer from '../api/answer.js';
import indexStatus from '../api/index-status.js';
import refresh from '../api/refresh.js';
import reviewPackets from '../api/review-packets.js';
import demoSession from '../api/demo-session.js';

const port = Number(process.env.PORT || 3000);
const staticAssets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/how-it-works', ['how-it-works.html', 'text/html; charset=utf-8']],
  ['/how-it-works.css', ['how-it-works.css', 'text/css; charset=utf-8']],
  ['/rag-architecture.png', ['rag-architecture.png', 'image/png']],
  ['/catalogue.css', ['catalogue.css', 'text/css; charset=utf-8']],
  ['/catalogue.js', ['catalogue.js', 'text/javascript; charset=utf-8']],
  ['/source-catalogue.json', ['source-catalogue.json', 'application/json']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/source-update-replay.json', ['source-update-replay.json', 'application/json']],
]);
createServer((request, response) => {
  const path = request.url?.split('?')[0];
  if (path === '/search.html' || path === '/search') {
    response.writeHead(308, { location: 'https://airegresearchagent.vercel.app/' });
    response.end();
    return;
  }
  if (request.method === 'GET' && staticAssets.has(path)) {
    const [file, type] = staticAssets.get(path);
    response.setHeader('content-type', type);
    const stream = createReadStream(new URL(`../public/${file}`, import.meta.url));
    stream.on('error', () => response.writeHead(404).end());
    stream.pipe(response);
    return;
  }
  if (path === '/api/demo-session') {
    void demoSession(request, response);
    return;
  }
  if (request.url?.split('?')[0] === '/api/health') {
    health(request, response);
    return;
  }
  if (request.url?.split('?')[0] === '/api/search') {
    void search(request, response);
    return;
  }
  if (request.url?.split('?')[0] === '/api/answer') {
    void answer(request, response);
    return;
  }
  if (request.url?.split('?')[0] === '/api/index-status') {
    void indexStatus(request, response);
    return;
  }
  if (request.url?.split('?')[0] === '/api/refresh') {
    void refresh(request, response);
    return;
  }
  if (request.url?.split('?')[0] === '/api/review-packets') {
    void reviewPackets(request, response);
    return;
  }
  if (request.url?.split('?')[0] === '/api/source-updates') {
    void sourceUpdates(request, response);
    return;
  }
  response.writeHead(404).end();
}).listen(port, '127.0.0.1', () => {
  console.log(`Index health endpoint on http://127.0.0.1:${port}/api/health`);
});
