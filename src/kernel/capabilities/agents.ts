/**
 * Agent capabilities — the control-plane syscalls of the multi-agent runtime.
 * All three are privileged: spawning and steering agents allocates scheduler
 * capacity over possibly-privileged capabilities, so it requires an operator
 * credential. Reads remain open through the REST surface, consistent with the
 * process and pipeline catalogues.
 */

import type { Capability } from '../capability.js';
import type { AgentRuntime, SpawnOptions } from '../agents.js';
import type { PipelineStepSpec } from '../pipeline.js';

export function agentCapabilities(agents: AgentRuntime): Capability[] {
  return [
    {
      name: 'agent.spawn',
      version: '1.0.0',
      description:
        'Spawns a goal-driven agent that runs a bounded pipeline plan across iterations, ' +
        'with inbox messaging between iterations. Returns the terminal agent record.',
      permission: 'privileged',
      timeoutMs: 30_000,
      input: {
        goal: { type: 'string', required: true, minLength: 1, maxLength: 500, description: 'Goal statement.' },
        name: { type: 'string', maxLength: 100, description: 'Optional display name.' },
        steps: {
          type: 'array',
          required: true,
          minItems: 1,
          maxItems: 8,
          description: 'The plan, executed via the pipeline engine each iteration.',
        },
        input: { type: 'object', default: {}, description: 'Base input merged into every iteration.' },
        maxIterations: {
          type: 'integer',
          min: 1,
          max: 8,
          description: 'Iteration budget; defaults to 4.',
        },
      },
      handler: async (input, ctx) => {
        const record = await agents.spawn(
          {
            goal: input.goal as string,
            name: input.name as string | undefined,
            steps: input.steps as unknown as PipelineStepSpec[],
            input: input.input as Record<string, unknown>,
            maxIterations: input.maxIterations as number | undefined,
          } satisfies SpawnOptions,
          { id: ctx.owner, privileged: ctx.privileged },
        );
        ctx.log('agent finished', { agentId: record.id, state: record.state });
        return record;
      },
    },
    {
      name: 'agent.send',
      version: '1.0.0',
      description: 'Delivers a message to a running agent inbox.',
      permission: 'privileged',
      timeoutMs: 3_000,
      input: {
        agentId: { type: 'string', required: true, minLength: 1, maxLength: 64, description: 'Target agent id.' },
        content: { type: 'string', required: true, minLength: 1, maxLength: 4000, description: 'Message body.' },
        from: { type: 'string', maxLength: 64, default: 'api', description: 'Sender label.' },
      },
      handler: async (input) => {
        const message = await agents.sendMessage(input.agentId as string, {
          from: input.from as string,
          content: input.content as string,
        });
        return { delivered: true, message };
      },
    },
    {
      name: 'agent.stop',
      version: '1.0.0',
      description: 'Cooperatively stops a running agent; only its owner may stop it.',
      permission: 'privileged',
      timeoutMs: 3_000,
      input: {
        agentId: { type: 'string', required: true, minLength: 1, maxLength: 64, description: 'Agent to stop.' },
      },
      handler: async (input, ctx) => {
        const record = await agents.stop(input.agentId as string, {
          id: ctx.owner,
          privileged: ctx.privileged,
        });
        return { stopped: true, agent: record };
      },
    },
  ];
}
