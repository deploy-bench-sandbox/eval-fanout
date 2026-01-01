export type Step = (name: string, body: () => Promise<void>) => Promise<void>;

export type WorkflowFunction = (runId: string, step: Step) => Promise<void>;

export interface StepRunner {
  start(runId: string): Promise<void>;
}

export class InMemoryRunner implements StepRunner {
  constructor(private readonly workflow: WorkflowFunction) {}

  async start(runId: string): Promise<void> {
    const runStep: Step = (_name, body) => body();
    this.workflow(runId, runStep).catch((error) => console.error(`run ${runId} failed:`, (error as Error).message));
  }
}
