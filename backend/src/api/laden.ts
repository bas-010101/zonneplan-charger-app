/**
 * GET /api/laden and PUT /api/laden
 * The laadsturing via Home Assistant: status, and the household's choices (car, mode, Kia percentage, ready time).
 * GET answers { enabled: false } when the instance has no Home Assistant settings, so the app shows the original screens.
 */
import { HttpRequest, HttpResponseInit, InvocationContext } from '../http/types';
import { getDependencies } from '../config/dependencies';
import { authMiddleware, readJsonBody } from '../middleware/auth';
import { handleError } from '../middleware/error-handler';
import { successResponse, errorResponse, ErrorCode } from './response';
import { LaadChoiceError } from '../services/laad-service';

export async function getLaden(req: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  try {
    const { householdService, laadService } = getDependencies();
    const auth = await authMiddleware(context, req, householdService);
    if (!auth.valid || !auth.apiKeyHash) {
      return { status: 401, jsonBody: errorResponse(ErrorCode.INVALID_API_KEY, auth.error || 'Invalid API key') };
    }
    if (!laadService) return { status: 200, jsonBody: successResponse({ enabled: false }) };
    return { status: 200, jsonBody: successResponse(await laadService.view(auth.apiKeyHash)) };
  } catch (error: any) {
    const { statusCode, body } = handleError(context, error);
    return { status: statusCode, jsonBody: body };
  }
}

export async function putLaden(req: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  try {
    const { householdService, laadService, deviceTokenService } = getDependencies();
    const auth = await authMiddleware(context, req, householdService);
    if (!auth.valid || !auth.apiKeyHash) {
      return { status: 401, jsonBody: errorResponse(ErrorCode.INVALID_API_KEY, auth.error || 'Invalid API key') };
    }
    if (!laadService) {
      return { status: 409, jsonBody: errorResponse(ErrorCode.CONFLICT, 'Laadsturing via Home Assistant staat niet aan.') };
    }

    const body = (await readJsonBody(req)) as Record<string, unknown>;
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId : undefined;
    const device = deviceId ? await deviceTokenService.getDeviceToken(auth.apiKeyHash, deviceId) : null;
    try {
      await laadService.choose(auth.apiKeyHash, {
        car: body.car,
        mode: body.mode,
        kiaTargetPct: body.kiaTargetPct,
        readyTime: body.readyTime,
        socPct: body.socPct,
        directCurrentA: body.directCurrentA,
        deviceId,
        deviceName: device?.deviceName
      });
    } catch (error) {
      if (error instanceof LaadChoiceError) {
        return { status: 400, jsonBody: errorResponse(ErrorCode.INVALID_REQUEST, error.message) };
      }
      throw error;
    }
    return { status: 200, jsonBody: successResponse(await laadService.view(auth.apiKeyHash)) };
  } catch (error: any) {
    const { statusCode, body } = handleError(context, error);
    return { status: statusCode, jsonBody: body };
  }
}

/** POST /api/laden/actie: a choice button on a push message. No API key: the session's token from the message proves it. */
export async function postLadenActie(req: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  try {
    const { laadService } = getDependencies();
    if (!laadService) {
      return { status: 409, jsonBody: errorResponse(ErrorCode.CONFLICT, 'Laadsturing via Home Assistant staat niet aan.') };
    }
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    try {
      const sessie = await laadService.chooseByAction(body.token, body.mode);
      return { status: 200, jsonBody: successResponse({ mode: sessie.mode, reason: sessie.lastReason }) };
    } catch (error) {
      if (error instanceof LaadChoiceError) {
        return { status: 400, jsonBody: errorResponse(ErrorCode.INVALID_REQUEST, error.message) };
      }
      throw error;
    }
  } catch (error: any) {
    const { statusCode, body } = handleError(context, error);
    return { status: statusCode, jsonBody: body };
  }
}
