import { expect, it, vi } from 'vitest';
import { saveStitchResource } from '../electron/main/db/designs';
import { generateStitchDesign } from '../electron/main/providers/stitch';

vi.mock('../electron/main/db/designs', () => ({ saveStitchResource: vi.fn() }));

it('uses the Google SDK protocol and retrieves the selected screen assets without sending credentials to download hosts', async () => {
  const html = '<html><body><main>Candidate screen</main></body></html>';
  const calls: string[] = [];
  const requests: string[] = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFyoAAAAASUVORK5CYII=', 'base64');
  vi.stubGlobal('fetch', async (url: URL | Request | string, init?: RequestInit) => {
    const req = new Request(url, init);
    const location = new URL(req.url);
    requests.push(location.hostname);
    if (location.hostname === 'lh3.googleusercontent.com') {
      expect(req.headers.has('x-goog-api-key')).toBe(false);
      expect(req.headers.has('authorization')).toBe(false);
      return location.pathname === '/design.html' ? new Response(html) : new Response(png);
    }
    expect(req.url).toBe('https://stitch.googleapis.com/mcp');
    expect(req.headers.get('x-goog-api-key')).toBe('fixture');
    if (req.method !== 'POST') return new Response(null, { status: 405 });
    const rpc = await req.json() as { id?: number; method: string; params: { name?: string; arguments?: Record<string,string> } };
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const response = (result: unknown) => Response.json({ jsonrpc: '2.0', id: rpc.id, result });
    if (rpc.method === 'initialize') return response({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
    expect(rpc.method).toBe('tools/call');
    calls.push(rpc.params.name!);
    const payload = rpc.params.name === 'create_project' ? { name: 'projects/123' } :
      { outputComponents: [{ design: { screens: [{ id: 'screen1', htmlCode: { downloadUrl: 'https://lh3.googleusercontent.com/design.html' },
        screenshot: { downloadUrl: 'https://lh3.googleusercontent.com/design.png' } }] } }] };
    if (rpc.params.name === 'generate_screen_from_text') expect(rpc.params.arguments).toMatchObject({ projectId: '123', deviceType: 'DESKTOP' });
    return response({ content: [{ type: 'text', text: JSON.stringify(payload) }] });
  });
  try {
    const result = await generateStitchDesign({ key: 'fixture', runId: 'run1', brief: 'A simple intake page',
      projectId: null, screenId: null, signal: new AbortController().signal });
    expect(calls).toEqual(['create_project','generate_screen_from_text']);
    expect(result.html).toBe(html);
    expect(result.screenshot).toBe('data:image/png;base64,' + png.toString('base64'));
    expect(saveStitchResource).toHaveBeenCalledWith('run1', 'screen', 'screen1');
    expect(requests.filter(host => host === 'lh3.googleusercontent.com')).toHaveLength(2);
  } finally {
    vi.unstubAllGlobals();
  }
}, 30000);
