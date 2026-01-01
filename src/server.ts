import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { evaluationWorkflow } from "./evaluation.js";
import { InMemoryRunner } from "./runner.js";
import { LocalProcessSandbox } from "./sandbox.js";

const sandbox = new LocalProcessSandbox();
const runner = new InMemoryRunner(evaluationWorkflow(sandbox));
const port = Number(process.env.PORT ?? 8080);

serve({ fetch: createApp(sandbox, runner).fetch, port, hostname: "0.0.0.0" }, (info) => {
  console.log(`listening on ${info.port}`);
});
