import http from 'node:http';

const DEFAULT_METADATA = {
  ideName: 'antigravity',
  extensionName: 'antigravity',
  locale: 'zh-cn',
};

export function getLsConnectionInfo() {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '127.0.0.1:5387';
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const idx = lsAddress.lastIndexOf(':');
  const host = idx > 0 ? lsAddress.slice(0, idx) : lsAddress || '127.0.0.1';
  const port = idx > 0 ? Number(lsAddress.slice(idx + 1)) || 5387 : 5387;
  return { lsAddress, host, port, csrfToken };
}

export function postLocalRpc(path, bodyObj, options = {}) {
  const { host, port, csrfToken } = getLsConnectionInfo();
  const timeoutMs = options.timeoutMs ?? 4500;
  const body = JSON.stringify(bodyObj ?? {});

  const headers = {
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'Content-Length': Buffer.byteLength(body),
  };
  if (csrfToken) {
    headers['x-codeium-csrf-token'] = csrfToken;
    headers['x-antigravity-csrf-token'] = csrfToken;
  }

  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path,
        method: 'POST',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = data ? JSON.parse(data) : {};
          } catch {
            return resolve({
              ok: false,
              status: res.statusCode || 0,
              error: `Invalid JSON response (${res.statusCode}): ${data.slice(0, 200)}`,
            });
          }
          if (res.statusCode === 200) {
            return resolve({ ok: true, status: 200, data: parsed });
          }
          const msg = parsed?.message || parsed?.error || `HTTP ${res.statusCode}`;
          return resolve({
            ok: false,
            status: res.statusCode || 0,
            code: parsed?.code || null,
            error: msg,
            data: parsed,
          });
        });
      }
    );

    req.on('error', (err) => {
      resolve({ ok: false, status: 0, error: err.message });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, error: `RPC timeout after ${timeoutMs}ms (${path})` });
    });

    req.end(body);
  });
}

export function fetchQuotaSummary(options = {}) {
  return postLocalRpc(
    '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
    { metadata: DEFAULT_METADATA },
    options
  );
}

export function fetchUserStatus(options = {}) {
  return postLocalRpc(
    '/exa.language_server_pb.LanguageServerService/GetUserStatus',
    { metadata: DEFAULT_METADATA },
    options
  );
}

export function getConversation(conversationId, options = {}) {
  return postLocalRpc(
    '/product.v1.ConversationService/GetConversation',
    { conversationId },
    options
  );
}

export function listConversations(params = {}, options = {}) {
  return postLocalRpc(
    '/product.v1.ConversationService/ListConversations',
    { pageSize: 30, includeArchived: false, ...params },
    options
  );
}
