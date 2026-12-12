import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({
  PERSISTENCE_DRIVER: 'firestore',
  RESTORE_REHEARSAL: false,
  ASSISTANT_RELEASE_WRITES_PAUSED: false,
  WEB_APP_PREVIEW_ENABLED: false,
  AUTH_URL: '',
}));
vi.mock('@assistant/config', () => ({ loadConfig: () => config }));

import { proxy } from './proxy';

describe.each(['firestore', 'postgres'])('mobile administration in %s mode', (driver) => {
  it('serves public app icons instead of redirecting them to Settings', () => {
    config.PERSISTENCE_DRIVER = driver;
    for (const path of [
      '/icon.svg',
      '/apple-icon.png',
      '/icons/assistant-192.png',
      '/icons/assistant-512.png',
      '/icons/assistant-mark.svg',
      '/icons/assistant-source.svg',
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const response = proxy(new NextRequest(`https://assistant.test${path}`, { method }));
        expect(response.status).toBe(200);
        expect(response.headers.get('location')).toBeNull();
        expect(response.headers.get('x-middleware-next')).toBe('1');
      }
    }
  });
  it('admits only the weekly Improvements read with preview off', () => {
    config.PERSISTENCE_DRIVER = driver;
    const base = 'https://assistant.test';
    expect(
      proxy(new NextRequest(`${base}/improvements/weekly`)).headers.get('x-middleware-next'),
    ).toBe('1');
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      expect(proxy(new NextRequest(`${base}/improvements/weekly`, { method })).status).toBe(405);
    }
    for (const path of ['/improvements', '/improvements/weekly/extra']) {
      expect(proxy(new NextRequest(base + path)).headers.get('location')).toBe(`${base}/settings`);
      expect(proxy(new NextRequest(base + path, { method: 'POST' })).status).toBe(410);
    }
  });

  it('admits only the Firestore POST to the separate renewal audit consent route', () => {
    config.PERSISTENCE_DRIVER = driver;
    const url = 'https://assistant.test/api/weekly-renewal-audit';
    if (driver === 'firestore') {
      expect(proxy(new NextRequest(url, { method: 'POST' })).headers.get('x-middleware-next')).toBe(
        '1',
      );
      expect(proxy(new NextRequest(url)).status).toBe(405);
    } else {
      expect(proxy(new NextRequest(url, { method: 'POST' })).status).toBe(404);
    }
  });

  it('admits the exact Costs page GET and cap-action POST to existing owner checks', () => {
    config.PERSISTENCE_DRIVER = driver;
    for (const path of ['/costs', '/costs?period=2026-10']) {
      for (const method of ['GET', 'POST']) {
        const response = proxy(new NextRequest(`https://assistant.test${path}`, { method }));
        expect(response.status).toBe(200);
        expect(response.headers.get('location')).toBeNull();
        expect(response.headers.get('x-middleware-next')).toBe('1');
      }
    }
  });
  it('preserves unsupported Costs methods and descendant route boundaries', () => {
    config.PERSISTENCE_DRIVER = driver;
    for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const response = proxy(new NextRequest('https://assistant.test/costs', { method }));
      expect(response.status).toBe(410);
      expect(response.headers.get('x-middleware-next')).toBeNull();
    }
    for (const path of ['/costs', '/costs/extra', '/costs-export']) {
      const response = proxy(new NextRequest(`https://assistant.test${path}`, { method: 'HEAD' }));
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('https://assistant.test/settings');
      expect(response.headers.get('x-middleware-next')).toBeNull();
    }
    for (const path of ['/costs/extra', '/costs-export']) {
      expect(proxy(new NextRequest(`https://assistant.test${path}`)).status).toBe(307);
      expect(
        proxy(new NextRequest(`https://assistant.test${path}`, { method: 'POST' })).status,
      ).toBe(410);
    }
  });
  it('admits read-only spending review pages with one valid operation ID', () => {
    config.PERSISTENCE_DRIVER = driver;
    const base = 'https://assistant.test/costs/requests';
    for (const id of ['A', 'request_9-abc', 'x'.repeat(128)]) {
      for (const method of ['GET', 'HEAD']) {
        const response = proxy(new NextRequest(`${base}/${id}`, { method }));
        expect(response.headers.get('x-middleware-next')).toBe('1');
      }
    }
    for (const suffix of ['', '/bad%2Fid', '/bad.id', `/${'x'.repeat(129)}`, '/request-1/extra']) {
      const response = proxy(new NextRequest(`${base}${suffix}`));
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('https://assistant.test/settings');
    }
    for (const method of ['POST', 'PATCH', 'DELETE', 'OPTIONS']) {
      const response = proxy(new NextRequest(`${base}/request-1`, { method }));
      expect(response.status).toBe(410);
      expect(response.headers.get('x-middleware-next')).toBeNull();
    }
  });
  it('admits the declared estimated cost API methods in both client namespaces', () => {
    config.PERSISTENCE_DRIVER = driver;
    for (const prefix of ['/api/chat', '/api/mobile/v1/chat']) {
      const base = `https://assistant.test${prefix}/estimated-cost`;
      for (const [path, methods] of [
        ['/overview', ['GET']],
        ['/quote?operationId=request-1', ['GET', 'POST']],
        ['/decision?operationId=request-1&decisionId=decision-1', ['GET', 'POST']],
      ] as const) {
        for (const method of methods) {
          const response = proxy(new NextRequest(`${base}${path}`, { method }));
          expect(response.headers.get('x-middleware-next')).toBe('1');
        }
      }
      if (driver === 'firestore') {
        for (const [path, method] of [
          ['/overview', 'POST'],
          ['/quote', 'HEAD'],
          ['/decision', 'DELETE'],
          ['/quote/request-1', 'GET'],
          ['/decision/extra', 'POST'],
          ['/overview-extra', 'GET'],
        ]) {
          const response = proxy(new NextRequest(`${base}${path}`, { method }));
          expect(response.status).toBe(503);
          expect(response.headers.get('x-middleware-next')).toBeNull();
        }
      }
    }
  });
  it('keeps Costs behind the earlier release-pause and restore-rehearsal fences', () => {
    config.PERSISTENCE_DRIVER = driver;
    for (const fence of ['pause', 'rehearsal']) {
      config.ASSISTANT_RELEASE_WRITES_PAUSED = fence === 'pause';
      config.RESTORE_REHEARSAL = fence === 'rehearsal';
      try {
        for (const path of [
          '/costs',
          '/costs/requests/request-1',
          '/api/chat/estimated-cost/overview',
          '/api/mobile/v1/chat/estimated-cost/decision',
        ]) {
          for (const method of ['GET', 'POST', 'HEAD', 'DELETE']) {
            const response = proxy(new NextRequest(`https://assistant.test${path}`, { method }));
            expect(response.status).toBe(503);
            expect(response.headers.get('x-middleware-next')).toBeNull();
          }
        }
      } finally {
        config.ASSISTANT_RELEASE_WRITES_PAUSED = false;
        config.RESTORE_REHEARSAL = false;
      }
    }
  });
  it('admits owner chat and Activity routes and preserves other retired-page boundaries', () => {
    config.PERSISTENCE_DRIVER = driver;
    for (const path of [
      '/chat',
      '/chat/all',
      `/chat/${randomUUID()}`,
      '/tasks',
      `/tasks/${randomUUID()}`,
    ]) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        const response = proxy(new NextRequest(`https://assistant.test${path}`, { method }));
        expect(response.status).toBe(200);
        expect(response.headers.get('x-middleware-next')).toBe('1');
      }
      expect(
        proxy(new NextRequest(`https://assistant.test${path}`, { method: 'DELETE' })).status,
      ).toBe(410);
    }
    for (const path of [
      '/',
      '/chat/not-a-conversation-id',
      '/chat/123e4567-e89b-12d3-a456-426614174000/extra',
      '/tasks/not-a-task-id',
      '/documents',
    ]) {
      const result = proxy(new NextRequest(`https://assistant.test${path}`));
      expect(result.status).toBe(307);
      expect(result.headers.get('location')).toBe('https://assistant.test/settings');
      expect(
        proxy(new NextRequest(`https://assistant.test${path}`, { method: 'POST' })).status,
      ).toBe(410);
    }
    const auditApi = `https://assistant.test/api/audit/${randomUUID()}`;
    expect(proxy(new NextRequest(auditApi)).status).toBe(200);
    expect(proxy(new NextRequest(auditApi, { method: 'POST' })).status).toBe(405);
    expect(
      proxy(new NextRequest('https://assistant.test/api/owner/browser-signout', { method: 'POST' }))
        .status,
    ).toBe(200);
    for (const path of [
      '/settings',
      '/audit',
      `/audit/${randomUUID()}`,
      '/signin',
      '/setup',
      '/security',
    ])
      expect(proxy(new NextRequest(`https://assistant.test${path}`)).status).toBe(200);
    expect(
      proxy(new NextRequest('https://assistant.test/settings', { method: 'POST' })).status,
    ).toBe(200);
    expect(proxy(new NextRequest('https://assistant.test/audit', { method: 'POST' })).status).toBe(
      405,
    );
    expect(proxy(new NextRequest('https://assistant.test/api/mobile/v1/bootstrap')).status).toBe(
      200,
    );
    expect(proxy(new NextRequest('https://assistant.test/api/auth/session')).status).toBe(200);
  });

  it('allows exact Activity reads and actions while rejecting unsupported methods', () => {
    config.PERSISTENCE_DRIVER = driver;
    for (const path of ['/tasks', `/tasks/${randomUUID()}`]) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        const response = proxy(new NextRequest(`https://assistant.test${path}`, { method }));
        expect(response.headers.get('x-middleware-next')).toBe('1');
      }
      expect(
        proxy(new NextRequest(`https://assistant.test${path}`, { method: 'PATCH' })).status,
      ).toBe(410);
    }
  });

  it('does not let local preview settings open other retired product routes', () => {
    const request = (path: string, method = 'GET', host = 'localhost') =>
      new NextRequest(`http://${host}${path}`, { method });
    const configure = (options: {
      enabled: boolean;
      nodeEnv?: string;
      authUrl?: string;
      host?: string;
      path?: string;
      method?: string;
    }) => {
      config.PERSISTENCE_DRIVER = 'firestore';
      config.RESTORE_REHEARSAL = false;
      config.WEB_APP_PREVIEW_ENABLED = options.enabled;
      config.AUTH_URL = options.authUrl ?? 'http://localhost:3000';
      vi.stubEnv('NODE_ENV', options.nodeEnv ?? 'development');
      try {
        return proxy(
          request(
            options.path ?? '/documents',
            options.method ?? 'GET',
            options.host ?? 'localhost',
          ),
        );
      } finally {
        vi.unstubAllEnvs();
        config.WEB_APP_PREVIEW_ENABLED = false;
        config.AUTH_URL = '';
      }
    };

    const closedByDefault = configure({ enabled: false });
    expect(closedByDefault.status).toBe(307);
    expect(closedByDefault.headers.get('location')).toBe('http://localhost/settings');
    expect(configure({ enabled: false, method: 'POST' }).status).toBe(410);
    expect(configure({ enabled: true, nodeEnv: 'production' }).status).toBe(307);
    expect(configure({ enabled: true, host: 'preview.example.test' }).status).toBe(307);
    expect(configure({ enabled: true, authUrl: 'https://preview.example.test' }).status).toBe(307);
    expect(configure({ enabled: true, authUrl: 'ftp://localhost:3000' }).status).toBe(307);
    expect(configure({ enabled: true, authUrl: 'http://user:secret@localhost:3000' }).status).toBe(
      307,
    );
    expect(configure({ enabled: true, path: '/chat/not-a-conversation-id' }).status).toBe(307);

    expect(
      configure({ enabled: true, path: '/improvements' }).headers.get('x-middleware-next'),
    ).toBe('1');
    expect(configure({ enabled: false, path: '/improvements' }).status).toBe(307);
    expect(configure({ enabled: true, path: '/improvements', method: 'POST' }).status).toBe(410);
    expect(configure({ enabled: true, path: '/improvements', nodeEnv: 'production' }).status).toBe(
      307,
    );
    expect(
      configure({ enabled: true, path: '/improvements', host: 'preview.example.test' }).status,
    ).toBe(307);

    // The preview setting does not broaden unrelated product routes or API gates.
    config.PERSISTENCE_DRIVER = 'firestore';
    config.WEB_APP_PREVIEW_ENABLED = false;
    vi.stubEnv('NODE_ENV', 'development');
    try {
      expect(proxy(request('/api/chat', 'POST')).status).toBe(200);
      expect(proxy(request('/api/mobile/v1/chat', 'POST')).status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('exposes only health/readiness and static assets during restore rehearsal', () => {
    config.PERSISTENCE_DRIVER = 'postgres';
    config.RESTORE_REHEARSAL = true;
    config.WEB_APP_PREVIEW_ENABLED = true;
    config.AUTH_URL = 'http://localhost:3000';
    vi.stubEnv('NODE_ENV', 'development');
    try {
      for (const path of [
        '/api/health',
        '/api/ready',
        '/_next/static/chunks/app.js',
        '/icon.svg',
      ]) {
        expect(proxy(new NextRequest(`https://assistant.test${path}`)).status).toBe(200);
      }
      for (const path of ['/api/auth/signin', '/api/mobile/v1/chat', '/settings', '/api/files']) {
        expect(proxy(new NextRequest(`https://assistant.test${path}`)).status).toBe(503);
      }
      expect(
        proxy(new NextRequest('https://assistant.test/api/health', { method: 'POST' })).status,
      ).toBe(503);
    } finally {
      config.RESTORE_REHEARSAL = false;
      config.WEB_APP_PREVIEW_ENABLED = false;
      config.AUTH_URL = '';
      vi.unstubAllEnvs();
    }
  });
});
