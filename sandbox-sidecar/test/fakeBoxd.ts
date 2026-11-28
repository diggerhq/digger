import type { BoxdClient } from "../src/runners/boxdRunner.js";

export interface ExecCall {
  id: string;
  command: string | string[];
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
}

export interface ExecReply {
  /** One chunk, or several; `gate` is awaited before every chunk after the first. */
  stdout?: string | string[];
  gate?: Promise<void>;
  stderr?: string;
  exitCode?: number;
}

type Handler = (call: ExecCall) => ExecReply | undefined;

const encoder = new TextEncoder();

class Queue implements AsyncIterable<Uint8Array> {
  constructor(
    private readonly chunks: string[],
    private readonly hang: Promise<void>,
    private readonly gate?: Promise<void>,
  ) {}
  async *[Symbol.asyncIterator]() {
    for (const [i, chunk] of this.chunks.entries()) {
      if (i > 0 && this.gate) await this.gate;
      yield encoder.encode(chunk);
    }
    await this.hang;
  }
}

/** A fake boxd client: records every call and answers from handlers. */
export class FakeBoxd {
  readonly calls: { op: string; args: unknown[] }[] = [];
  readonly files = new Map<string, Uint8Array>();
  execHandlers: Handler[] = [];
  streamHandlers: Handler[] = [];
  /** Commands whose stream never ends. */
  hangingStreams = new Set<string>();
  closedStreams: string[] = [];
  uploadShortBy = 0;
  /** How many delete calls fail before one succeeds. */
  deleteFailures = 0;
  failCreate?: Error;
  nextId = 1;

  ops(): string[] {
    return this.calls.map((c) => c.op);
  }

  private reply(handlers: Handler[], call: ExecCall): ExecReply & { stdout: string | string[]; stderr: string; exitCode: number } {
    for (const h of handlers) {
      const r = h(call);
      if (r) return { ...r, stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.exitCode ?? 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }

  client(): BoxdClient {
    const self = this;
    const machines = {
      async create(params: unknown) {
        self.calls.push({ op: "create", args: [params] });
        if (self.failCreate) throw self.failCreate;
        const id = `machine-${self.nextId++}`;
        return { id, name: (params as { name?: string }).name ?? id };
      },
      async setAutoHibernateTimeout(id: string, seconds: number, opts: unknown) {
        self.calls.push({ op: "setAutoHibernateTimeout", args: [id, seconds, opts] });
      },
      async waitUntilReady(id: string, params: unknown) {
        self.calls.push({ op: "waitUntilReady", args: [id, params] });
        return { id };
      },
      async exec(id: string, params: ExecCall) {
        const call = { ...params, id };
        self.calls.push({ op: "exec", args: [id, params] });
        const r = self.reply(self.execHandlers, call);
        const stdout = Array.isArray(r.stdout) ? r.stdout.join("") : r.stdout;
        return { stdout, stderr: r.stderr, exitCode: r.exitCode, success: r.exitCode === 0 };
      },
      streamExec(id: string, params: ExecCall) {
        const call = { ...params, id };
        self.calls.push({ op: "streamExec", args: [id, params] });
        const r = self.reply(self.streamHandlers, call);
        const key = Array.isArray(params.command) ? params.command.join(" ") : params.command;
        let release!: () => void;
        const hang = self.hangingStreams.has(key)
          ? new Promise<void>((resolve) => (release = resolve))
          : Promise.resolve();
        return {
          stdout: new Queue(Array.isArray(r.stdout) ? r.stdout : r.stdout ? [r.stdout] : [], hang, r.gate),
          stderr: new Queue(r.stderr ? [r.stderr] : [], Promise.resolve()),
          wait: async () => {
            await hang;
            return r.exitCode;
          },
          close: () => {
            self.closedStreams.push(key);
            release?.();
          },
        };
      },
      async delete(id: string, opts: unknown) {
        self.calls.push({ op: "delete", args: [id, opts] });
        if (self.deleteFailures > 0) {
          self.deleteFailures -= 1;
          throw new Error("delete failed");
        }
      },
      files: {
        async upload(id: string, filePath: string, data: Uint8Array) {
          self.calls.push({ op: "upload", args: [id, filePath] });
          self.files.set(filePath, Uint8Array.from(data));
          return data.byteLength - self.uploadShortBy;
        },
        async download(id: string, filePath: string) {
          self.calls.push({ op: "download", args: [id, filePath] });
          const data = self.files.get(filePath);
          if (!data) throw new Error(`no such file ${filePath}`);
          return data;
        },
      },
    };
    return { machines } as unknown as BoxdClient;
  }
}

export const commandText = (command: string | string[]) =>
  Array.isArray(command) ? command.join(" ") : command;
