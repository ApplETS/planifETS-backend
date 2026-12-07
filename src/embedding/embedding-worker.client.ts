import type { ChildProcess } from 'node:child_process';
import { fork } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';

type PendingRequest = {
  resolve: (vectors: number[][]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type EmbedWorkerSuccessMessage = {
  id: number;
  ok: true;
  vectors: number[][];
};

type EmbedWorkerFailureMessage = {
  id: number;
  ok: false;
  error: string;
};

type EmbedWorkerMessage = EmbedWorkerSuccessMessage | EmbedWorkerFailureMessage;

@Injectable()
export class EmbeddingWorkerClient implements OnModuleDestroy {
  private readonly logger = new Logger(EmbeddingWorkerClient.name);
  private worker: ChildProcess | null = null;
  private workerTerminating = false;
  private readonly pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;

  private getWorkerPath(): string {
    const workerPath = path.join(__dirname, 'workers', 'bge-m3.worker.js');

    if (!fs.existsSync(workerPath)) {
      throw new Error(`Embedding worker not found at ${workerPath}`);
    }

    return workerPath;
  }

  private createWorker(): ChildProcess {
    const workerPath = this.getWorkerPath();
    this.logger.log(`Starting embedding worker from: ${workerPath}`);

    const child = fork(workerPath, [], {
      env: process.env as NodeJS.ProcessEnv
    });

    child.on('message', (message: unknown) => {
      this.handleWorkerMessage(message);
    });

    child.on('error', (error: Error) => {
      this.logger.error(
        `Embedding worker error: ${error.message}`,
        error.stack
      );
      this.rejectAll(error);
      this.worker = null;
    });

    child.on('exit', (code, signal) => {
      if (code !== 0 && !this.workerTerminating) {
        const error = new Error(`Embedding worker exited with code ${code}`);
        this.logger.error(
          `${error.message} (signal=${signal ?? 'none'}, worker PID=${child.pid}, pending requests=${this.pending.size})`
        );
        this.rejectAll(error);
      }
      this.workerTerminating = false;
      this.worker = null;
    });

    return child;
  }

  private getWorker(): ChildProcess {
    if (!this.worker) {
      this.worker = this.createWorker();
    }

    return this.worker;
  }

  public embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return Promise.resolve([]);
    }

    const id = this.nextRequestId++;
    const model = process.env.EMBEDDING_MODEL ?? 'Xenova/bge-m3';
    const dtype = process.env.EMBEDDING_DTYPE ?? 'q4';
    const timeoutMs = Number.parseInt(
      process.env.EMBEDDING_WORKER_TIMEOUT_MS ?? '300000',
      10
    );

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) {
          return;
        }
        this.pending.delete(id);

        const error = new Error(
          `Embedding worker timed out after ${timeoutMs}ms (request ${id}).`
        );
        this.logger.error(error.message + ' Terminating worker.');
        this.worker?.kill();
        this.worker = null;

        reject(error);
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      this.logger.debug(
        `Posting embed request ${id}: ${texts.length} texts, model=${model}, dtype=${dtype}, timeout=${timeoutMs}ms`
      );
      this.getWorker().send({ id, texts, model, dtype });
    });
  }

  public onModuleDestroy(): void {
    if (!this.worker) {
      return;
    }

    this.workerTerminating = true;
    this.worker.kill();
    this.worker = null;
  }

  private handleWorkerMessage(message: unknown): void {
    const parsedMessage = parseEmbedWorkerMessage(message);

    if (!parsedMessage) {
      this.logger.warn('Received invalid message from embedding worker.');
      return;
    }

    const pendingRequest = this.pending.get(parsedMessage.id);

    if (!pendingRequest) {
      this.logger.warn(
        `Received embedding worker response for unknown request id: ${parsedMessage.id}`
      );
      return;
    }

    clearTimeout(pendingRequest.timer);
    this.pending.delete(parsedMessage.id);

    if (parsedMessage.ok) {
      pendingRequest.resolve(parsedMessage.vectors);
      return;
    }

    pendingRequest.reject(new Error(parsedMessage.error));
  }

  private rejectAll(error: Error): void {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }

    this.pending.clear();
  }
}

function parseEmbedWorkerMessage(message: unknown): EmbedWorkerMessage | null {
  if (!isRecord(message)) {
    return null;
  }

  const id = message.id;
  const ok = message.ok;

  if (typeof id !== 'number' || !Number.isInteger(id)) {
    return null;
  }

  if (ok === true) {
    const vectors = message.vectors;

    if (!isNumberMatrix(vectors)) {
      return null;
    }

    return {
      id,
      ok: true,
      vectors
    };
  }

  if (ok === false) {
    const error = message.error;

    if (typeof error !== 'string') {
      return null;
    }

    return {
      id,
      ok: false,
      error
    };
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNumberMatrix(value: unknown): value is number[][] {
  return Array.isArray(value) && value.every(isNumberVector);
}

function isNumberVector(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === 'number' && Number.isFinite(item))
  );
}
