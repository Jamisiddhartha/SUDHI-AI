import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { workerEnvironment } from '../security/policy';
import { redactSecrets } from '../../shared/redactor';

export interface JsonRpcErrorShape {
  code: number;
  message: string;
  data?: unknown;
}

export class JsonRpcClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<
    number | string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private requestHandler:
    | ((method: string, params: unknown, id: number | string) => Promise<unknown>)
    | null = null;
  private stderrLines: string[] = [];

  constructor(
    private readonly executable: string,
    private readonly args: string[],
    private readonly options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
  ) {
    super();
  }

  start(): void {
    if (this.proc) return;
    const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.executable);
    const env = workerEnvironment(this.options.env);
    this.proc = spawn(this.executable, this.args, {
      cwd: this.options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: isCmdShim
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        this.handleLine(line);
      }
    });

    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk: string) => {
      const cleaned = redactSecrets(chunk.trim());
      if (cleaned) {
        this.stderrLines.push(cleaned);
        if (this.stderrLines.length > 50) this.stderrLines.shift();
        this.emit('stderr', cleaned);
      }
    });

    this.proc.on('error', (err) => {
      this.rejectAllPending(new Error(`Failed to spawn "${this.executable}": ${err.message}`));
      this.emit('process-error', err);
    });
    this.proc.stdin.on('error', (err) => this.rejectAllPending(err));

    this.proc.on('exit', (code, signal) => {
      const stderrTail = this.stderrLines.slice(-5).join(' | ');
      const msg = `Process exited (code=${code}, signal=${signal})${stderrTail ? `: ${stderrTail}` : ''}`;
      this.rejectAllPending(new Error(msg));
      this.proc = null;
      this.emit('exit', { code, signal, stderrTail });
    });
  }

  onServerRequest(
    handler: (method: string, params: unknown, id: number | string) => Promise<unknown>
  ): void {
    this.requestHandler = handler;
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.emit('stderr', `Non-JSON stdout: ${redactSecrets(line.slice(0, 300))}`);
      return;
    }

    const id = parsed.id as number | string | undefined;
    const method = parsed.method as string | undefined;

    if (id !== undefined && method !== undefined) {
      // Server-initiated request
      if (!this.requestHandler) {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unhandled server request: ${method}` }
        });
        return;
      }
      this.requestHandler(method, parsed.params, id)
        .then((result) => {
          this.writeFrame({ jsonrpc: '2.0', id, result });
        })
        .catch((err) => {
          this.writeFrame({
            jsonrpc: '2.0',
            id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err)
            }
          });
        });
      return;
    }

    if (id !== undefined && (Object.hasOwn(parsed, 'result') || Object.hasOwn(parsed, 'error'))) {
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (parsed.error) {
        const rpcErr = parsed.error as JsonRpcErrorShape;
        pending.reject(
          new Error(`RPC error (${rpcErr.code ?? -1}): ${rpcErr.message ?? JSON.stringify(rpcErr)}`)
        );
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    if (method) {
      this.emit('notification', method, parsed.params);
    }
  }

  private writeFrame(frame: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error(`Cannot write JSON-RPC frame: process "${this.executable}" is not running.`);
    }
    this.proc.stdin.write(JSON.stringify(frame) + '\n');
  }

  notify(method: string, params?: unknown): void {
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this.writeFrame(payload);
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 120000): Promise<T> {
    if (!this.proc) {
      throw new Error(`JSON-RPC process "${this.executable}" has not been started.`);
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer
      });
      const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method };
      if (params !== undefined) payload.params = params;
      try {
        this.writeFrame(payload);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close(): void {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // Ignore
      }
      this.proc = null;
    }
    this.rejectAllPending(new Error('JSON-RPC client closed.'));
  }
}
