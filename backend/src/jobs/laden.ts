import { InvocationContext } from '../http/types';
import { getDependencies } from '../config/dependencies';
import { getSettings } from '../config/settings';
import { HouseholdService } from '../services/household-service';

/**
 * One step of the laadsturing (run every minute by server/scheduler.ts when Home Assistant is configured).
 * Errors are logged and rethrown so GET /api/health reports the failed step.
 */
export async function ladenOnce(context: InvocationContext): Promise<void> {
  const { householdService, laadService } = getDependencies();
  if (!laadService) return;
  const apiKeyHash = HouseholdService.hashApiKey(getSettings().householdApiKey);
  if (!(await householdService.getHousehold(apiKeyHash))) {
    context.log('[LADEN] No household registered yet; skipping');
    return;
  }
  try {
    await laadService.tick(apiKeyHash);
  } catch (error: any) {
    context.error(`[LADEN] Error: ${error?.message ?? error}`);
    throw error;
  }
}
