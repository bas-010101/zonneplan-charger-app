/**
 * GET /api/health (no key): is the instance running, is its data writable, and how did the last poll go
 * (spec 004 FR-005). For the self-hoster, Docker's HEALTHCHECK and external monitors; never household data.
 */
import { HttpRequest, HttpResponseInit, InvocationContext } from '../http/types';
import { getDependencies } from '../config/dependencies';
import { successResponse } from './response';
import { pollState } from '../server/scheduler';

export async function getHealth(_req: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  let dataWritable = true;
  try {
    await getDependencies().store.upsertEntity(
      'InstanceSettings',
      { partitionKey: 'instance', rowKey: 'health', checkedAt: new Date().toISOString() },
      'Replace'
    );
  } catch (error: any) {
    dataWritable = false;
    context.error(`[health] data not writable: ${error.message}`);
  }

  return {
    status: dataWritable ? 200 : 503,
    jsonBody: successResponse({
      status: dataWritable ? 'ok' : 'degraded',
      version: process.env.APP_VERSION || 'dev',
      buildTime: process.env.BUILD_TIME || null,
      dataWritable,
      lastPollAt: pollState.lastPollAt,
      lastPollOk: pollState.lastPollOk
    })
  };
}
