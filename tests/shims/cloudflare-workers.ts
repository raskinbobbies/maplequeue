export class DurableObject<TEnv = unknown> {
  protected readonly ctx: DurableObjectState;
  protected readonly env: TEnv;

  constructor(ctx: DurableObjectState, env: TEnv) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(_request: Request): Promise<Response> {
    return new Response("Not Implemented", { status: 501 });
  }

  async alarm(): Promise<void> {}
}
