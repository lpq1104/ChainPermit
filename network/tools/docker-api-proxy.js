'use strict';

// Docker API 版本改写代理（仅用于 Docker Desktop 开发环境）。
//
// 背景：Fabric 2.5 的 peer 内置 Docker 客户端固定按 API v1.25 调用；Docker 29 虽然
// 通过 daemon.json 的 min-api-version 接受 1.25 请求，但其 1.25 构建响应流在结尾处
// 会提前断开，导致 peer 报 "unexpected EOF" / "broken pipe"，链码镜像无法构建。
// 本代理把请求路径中的 /v1.xx/ 统一改写为 /v1.41/ 后转发给真实 daemon，
// 使 peer 的构建与其他容器操作走新版本语义。
//
// 不用于生产；Linux 主机可直接使用 unix socket 端点。

const http = require('http');

const UPSTREAM_HOST = process.env.UPSTREAM_HOST || 'host.docker.internal';
const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT || 2375);
const UPSTREAM_VERSION = process.env.UPSTREAM_VERSION || 'v1.41';
const LISTEN_PORT = Number(process.env.LISTEN_PORT || 2375);

function rewrite(url) {
  const match = /^\/v\d+\.\d+(?=\/)/.exec(url);
  if (!match) return url;
  return `/${UPSTREAM_VERSION}${url.slice(match[0].length)}`;
}

const server = http.createServer((req, res) => {
  const path = rewrite(req.url);
  const headers = Object.assign({}, req.headers, { host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` });
  delete headers['accept-encoding'];

  const started = Date.now();
  if (process.env.LOG_REQUESTS === 'true') {
    console.log(
      `> ${req.method} ${req.url} -> ${path} cl=${req.headers['content-length'] || '-'} te=${req.headers['transfer-encoding'] || '-'}`,
    );
  }

  const upstream = http.request(
    { host: UPSTREAM_HOST, port: UPSTREAM_PORT, method: req.method, path, headers },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      upstreamRes.pipe(res);
      upstreamRes.on('end', () => {
        if (process.env.LOG_REQUESTS === 'true') {
          console.log(`< ${upstreamRes.statusCode} ${req.url} (${Date.now() - started}ms)`);
        }
      });
    },
  );

  upstream.on('error', (err) => {
    console.error(`! ${req.method} ${req.url}: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
    }
    res.end(JSON.stringify({ message: `docker-api-proxy: ${err.message}` }));
  });

  req.on('error', (err) => {
    console.error(`! client ${req.method} ${req.url}: ${err.message}`);
    upstream.destroy();
  });

  req.pipe(upstream);
});

server.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log(`docker-api-proxy listening on :${LISTEN_PORT} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT} (${UPSTREAM_VERSION})`);
});

// Docker 的 attach 等接口使用 HTTP Upgrade（hijack）拿到裸流；必须按原样透传，
// 否则 peer 会一直等待构建容器的日志流。
server.on('upgrade', (req, clientSocket, head) => {
  const path = rewrite(req.url);
  const headers = Object.assign({}, req.headers, { host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` });
  delete headers['accept-encoding'];

  const upstreamReq = http.request({
    host: UPSTREAM_HOST,
    port: UPSTREAM_PORT,
    method: req.method,
    path,
    headers,
  });

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    const lines = [`HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage || 'Switching Protocols'}`];
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) lines.push(`${key}: ${item}`);
      } else if (value !== undefined) {
        lines.push(`${key}: ${value}`);
      }
    }
    clientSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (upstreamHead && upstreamHead.length) clientSocket.write(upstreamHead);
    if (head && head.length) upstreamSocket.write(head);
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
    const destroy = () => {
      upstreamSocket.destroy();
      clientSocket.destroy();
    };
    upstreamSocket.on('error', destroy);
    clientSocket.on('error', destroy);
    upstreamSocket.on('close', () => clientSocket.destroy());
    clientSocket.on('close', () => upstreamSocket.destroy());
  });

  upstreamReq.on('error', (err) => {
    console.error(`! upgrade ${req.url}: ${err.message}`);
    clientSocket.destroy();
  });

  upstreamReq.end();
});
