/**
 * Simulation ingest routes for pisim replay
 *
 * POST /api/v1/sim/ingest — inject events into the gateway for replay/testing
 * Only available when PIGATEWAY_MODE=simulation
 */

import type { FastifyInstance } from 'fastify';
import type { GatewayEventBroker } from '../events.js';

export async function registerSimulationRoutes(app: FastifyInstance, eventBroker: GatewayEventBroker) {
  // Only available in simulation mode
  if (process.env.PIGATEWAY_MODE !== 'simulation') {
    return;
  }

  app.post('/api/v1/sim/ingest', async (request, reply) => {
    const body = request.body as { type?: string; data?: unknown };

    if (!body.type) {
      return reply.status(400).send({ error: 'Missing event type' });
    }

    if (!body.data) {
      return reply.status(400).send({ error: 'Missing event data' });
    }

    // Inject into the event broker as if it came from a real service
    // The event must match GatewayEvent union type for proper type safety
    // Supported types: 'atem', 'matrix', 'pivoice-activity', 'encoder', 'youtube', etc.
    // See src/events.ts for full list
    const event = {
      type: body.type,
      data: body.data,
    };

    // Emit the event through the broker so all subscribers receive it
    // (SSE clients, internal consumers, etc.)
    eventBroker.emit(event as any);  // Note: cast to 'any' because broker accepts loose types from external sources

    return reply.status(202).send({ injected: true, type: body.type });
  });

  // Health check for simulation mode
  app.get('/api/v1/sim/status', async (request, reply) => {
    return reply.status(200).send({
      mode: 'simulation',
      timestamp: new Date().toISOString(),
      ready: true,
    });
  });
}
