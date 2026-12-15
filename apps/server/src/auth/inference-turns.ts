import { randomBytes } from "node:crypto";

export class InferenceTurns<T> {
  private readonly turns = new Map<string, { value: T; signal: AbortSignal }>();

  get(request: Request) {
    const auth = request.headers.get("authorization");
    const turn = auth?.startsWith("Bearer ") ? this.turns.get(auth.slice(7)) : undefined;
    return turn && !turn.signal.aborted ? turn : undefined;
  }

  async run<Result>(
    value: T,
    lifetimeMs: number,
    taskSignal: AbortSignal,
    run: (token: string) => Promise<Result>,
  ): Promise<Result> {
    taskSignal.throwIfAborted();
    const token = randomBytes(32).toString("hex");
    const controller = new AbortController();
    const signal = AbortSignal.any([taskSignal, controller.signal]);
    signal.addEventListener("abort", () => this.turns.delete(token), { once: true });
    this.turns.set(token, { value, signal });
    const timer = setTimeout(() => controller.abort(), lifetimeMs);
    timer.unref();
    try {
      return await run(token);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}
