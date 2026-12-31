import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLocalPersonaStore, parseLocalPersonaInput } from '../core/local-personas.js';
import { loadPersonas, mergePersonaRegistries } from '../core/personas.js';
import { blank, record, requireArgument, validate } from '../core/validation.js';
import { runFriendCli } from '../drivers/index.js';
import { createSeatExecutor } from '../drivers/remote.js';
import { assertCliCommandsResolvable, cliSeatKindAvailability, createExecutorHealthCache, resolveCliConfigs, runnerCliConfigs } from './cli-config.js';
import { HostRunner, isCliSeatKind } from './host-runner.js';
import { createMeetingViews } from './meeting-views.js';
import { createPairing, isClaimRequestAllowed, pairingBaseUrl } from './pairing.js';
import { NuwaService } from '../nuwa-service.js';
function sendJson(response, status, body) {
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify(body));
}
const errorStatuses = {
    invalid_argument: 400,
    // The core uses unauthorized for both missing and inaccessible meetings.
    unauthorized: 404,
    not_found: 404,
    invalid_state: 409,
    runner_active: 409,
    seat_kind_unavailable: 422,
};
async function readJson(request, allowEmpty = false) {
    const chunks = [];
    for await (const chunk of request)
        chunks.push(chunk);
    if (allowEmpty && chunks.length === 0)
        return {};
    let body;
    try {
        body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    }
    catch {
        throw { code: 'invalid_argument' };
    }
    requireArgument(record(body));
    return body;
}
function createArgs(body, principal) {
    const { topic, seats, mode } = body;
    requireArgument(Object.keys(body).every(key => key === 'topic' || key === 'seats' || key === 'mode') && typeof topic === 'string' && !blank(topic) &&
        Array.isArray(seats) && seats.length > 0);
    const configuredSeats = seats.map(seat => {
        requireArgument(record(seat) && Object.keys(seat).every(key => key === 'seat_id' || key === 'kind' || key === 'persona_id') &&
            typeof seat.seat_id === 'string');
        const { seat_id, kind, persona_id } = seat;
        requireArgument(isCliSeatKind(kind) || kind === 'api' || kind === 'local');
        return {
            seat_id, principal: `agent:${seat_id}`, driver_principals: [principal],
            ...(persona_id === undefined ? {} : { persona_id }),
            connection: isCliSeatKind(kind) ? 'cli' : kind, role: kind,
        };
    });
    const args = validate('create_meeting', {
        topic, ...(mode === undefined ? {} : { mode }), chair: { principal }, human_participants: [principal], seats: configuredSeats,
    });
    if (configuredSeats.some(seat => seat.connection !== 'cli'))
        throw { code: 'seat_kind_unavailable' };
    return args;
}
export function createConfiguredHttpServer(env = process.env, options = {}) {
    const token = env.COUNCIL_HTTP_TOKEN;
    if (!token?.trim())
        throw new Error('COUNCIL_HTTP_TOKEN must be set');
    const expectedAuthorization = Buffer.from(`Bearer ${token}`);
    const localPersonas = createLocalPersonaStore(env);
    const personas = mergePersonaRegistries(loadPersonas(env), localPersonas.registry());
    const views = createMeetingViews(env, personas);
    const cliConfigs = resolveCliConfigs(env);
    const nuwa = new NuwaService(env.NUWA_DRAFTS_PATH ?? resolve(env.COUNCIL_HOME ?? process.cwd(), 'nuwa-drafts'), cliConfigs);
    const executorHealth = createExecutorHealthCache(env);
    const runner = new HostRunner(views.getCore, views.principal, options.runCli ?? createSeatExecutor(env), runnerCliConfigs(env, cliConfigs), options.runCli ?? runFriendCli);
    const pairing = createPairing(env, token);
    const server = createServer(async (request, response) => {
        const path = request.url?.split('?', 1)[0] ?? '';
        if (request.method === 'GET' && path === '/health') {
            // CLI seat kinds only (codex / claude); api and local kinds are not claimed here.
            return sendJson(response, 200, { ok: true, cli_seat_kinds: cliSeatKindAvailability(env, cliConfigs, executorHealth()) });
        }
        // Requests that fail the claim guards use the same auth and routing as an unknown path.
        if (request.method === 'POST' && path === '/pairing/claim' && isClaimRequestAllowed(request)) {
            if (!pairing.claim()) {
                return sendJson(response, 404, { code: 'not_found' });
            }
            const address = server.address();
            const bound = address !== null && typeof address === 'object' ? address : null;
            return sendJson(response, 200, { baseUrl: pairingBaseUrl(bound, env), token });
        }
        const authorization = Buffer.from(request.headers.authorization ?? '');
        if (authorization.length !== expectedAuthorization.length || !timingSafeEqual(authorization, expectedAuthorization)) {
            response.setHeader('WWW-Authenticate', 'Bearer');
            return sendJson(response, 401, { code: 'unauthorized' });
        }
        try {
            if (path === '/personas' && request.method === 'GET')
                return sendJson(response, 200, { personas: personas.list() });
            if (path === '/personas/local' && request.method === 'POST') {
                // Upsert of a user-created persona (the app is the editor; the facade only stores it
                // on-device so friend/group meetings can run it). No credentials are involved.
                const record = localPersonas.upsert(parseLocalPersonaInput(await readJson(request)));
                return sendJson(response, 200, { persona: localPersonas.registry().get(record.id)?.display });
            }
            if (path.startsWith('/nuwa/drafts/')) {
                const parts = path.split('/').filter(Boolean);
                const id = decodeURIComponent(parts[2] ?? '');
                if (parts.length === 3 && request.method === 'GET')
                    return sendJson(response, 200, nuwa.status(id));
                if (parts.length === 3 && request.method === 'POST') {
                    const body = await readJson(request);
                    requireArgument(typeof body.name === 'string' && typeof body.focus === 'string' &&
                        (body.tier === '快速' || body.tier === '标准' || body.tier === '深度') && Array.isArray(body.materials) &&
                        (body.cross_distill === undefined || body.cross_distill === false) &&
                        (body.web_research === undefined || typeof body.web_research === 'boolean') &&
                        (body.subject === undefined || body.subject === 'historical' || body.subject === 'living') &&
                        (body.mode === undefined || body.mode === 'dual-verification'));
                    const materials = body.materials.map(value => { requireArgument(record(value) && typeof value.name === 'string' && typeof value.text === 'string'); return value; });
                    // Without web research, a persona is distilled only from materials the user supplied.
                    const webResearch = body.web_research === true;
                    requireArgument(webResearch || materials.some(material => material.text.trim()));
                    return sendJson(response, 202, nuwa.create(id, {
                        name: body.name, focus: body.focus, tier: body.tier,
                        ...(webResearch ? { webResearch, subject: body.subject === 'living' ? 'living' : 'historical' } : {}),
                    }, materials, body.mode === 'dual-verification' ? { mode: body.mode } : {}));
                }
                if (parts.length === 4 && parts[3] === 'run' && request.method === 'POST') {
                    const body = await readJson(request, true);
                    requireArgument(body.kind === undefined || body.kind === 'codex' || body.kind === 'claude');
                    return sendJson(response, 202, await nuwa.run(id, body.kind, body.resume === true));
                }
                if (parts.length === 4 && parts[3] === 'resume' && request.method === 'POST') {
                    const body = await readJson(request, true);
                    requireArgument(body.kind === undefined || body.kind === 'codex' || body.kind === 'claude');
                    return sendJson(response, 202, await nuwa.resume(id, body.kind));
                }
                if (parts.length === 4 && parts[3] === 'retry' && request.method === 'POST') {
                    const body = await readJson(request, true);
                    requireArgument(body.kind === undefined || body.kind === 'codex' || body.kind === 'claude');
                    return sendJson(response, 202, await nuwa.retry(id, body.kind));
                }
                if (parts.length === 4 && parts[3] === 'cancel' && request.method === 'POST') {
                    requireArgument(Object.keys(await readJson(request, true)).length === 0);
                    return sendJson(response, 202, nuwa.cancel(id));
                }
                if (parts.length === 4 && parts[3] === 'fallback' && request.method === 'POST') {
                    const body = await readJson(request);
                    requireArgument(body.provider === 'codex' || body.provider === 'claude');
                    return sendJson(response, 202, await nuwa.selectFallback(id, body.provider));
                }
                if (parts.length === 4 && parts[3] === 'feedback' && request.method === 'POST') {
                    const body = await readJson(request);
                    requireArgument(typeof body.targetExcerpt === 'string' && typeof body.comment === 'string' && body.comment.trim() !== '');
                    return sendJson(response, 202, await nuwa.appendFeedback(id, { targetExcerpt: body.targetExcerpt, comment: body.comment }));
                }
                if (parts.length === 4 && parts[3] === 'redistill' && request.method === 'POST') {
                    const body = await readJson(request, true);
                    requireArgument(body.kind === undefined || body.kind === 'codex' || body.kind === 'claude');
                    return sendJson(response, 202, await nuwa.redistill(id, body.kind));
                }
                if (parts.length === 4 && parts[3] === 'output' && request.method === 'GET')
                    return sendJson(response, 200, nuwa.output(id));
            }
            const localPersonaRoute = /^\/personas\/local\/([^/]+)$/.exec(path);
            if (localPersonaRoute && request.method === 'DELETE') {
                let localId;
                try {
                    localId = decodeURIComponent(localPersonaRoute[1]);
                }
                catch {
                    return sendJson(response, 404, { code: 'not_found' });
                }
                if (localId.includes('/') || !localPersonas.remove(localId)) {
                    return sendJson(response, 404, { code: 'not_found' });
                }
                await nuwa.deleteCorrectionData(localId);
                return sendJson(response, 200, { deleted: true });
            }
            if (path === '/meetings') {
                if (request.method === 'GET') {
                    const personaId = new URLSearchParams(request.url?.split('?')[1]).get('persona_id');
                    const meetings = views.list();
                    return sendJson(response, 200, personaId === null ? meetings :
                        meetings.filter(meeting => meeting.persona_id === personaId ||
                            meeting.persona_ids?.includes(personaId)));
                }
                if (request.method === 'POST') {
                    const args = createArgs(await readJson(request), views.principal);
                    const { meeting_id } = await views.getCore().create_meeting(views.principal, args);
                    return sendJson(response, 201, { meeting_id });
                }
            }
            const route = /^\/meetings\/([^/]+)(?:\/(state|packets|runner|start|resume|mention|approve|stop))?$/.exec(path);
            if (!route)
                return sendJson(response, 404, { code: 'not_found' });
            let meetingId;
            try {
                meetingId = decodeURIComponent(route[1]);
            }
            catch {
                return sendJson(response, 404, { code: 'not_found' });
            }
            if (meetingId.includes('/'))
                return sendJson(response, 404, { code: 'not_found' });
            const action = route[2];
            if (request.method === 'DELETE' && action === undefined) {
                return sendJson(response, 200, await runner.deleteMeeting(meetingId));
            }
            if (request.method === 'GET') {
                if (action === 'state')
                    return sendJson(response, 200, await views.state(meetingId));
                if (action === 'packets')
                    return sendJson(response, 200, await views.packets(meetingId));
                if (action === 'runner')
                    return sendJson(response, 200, await runner.status(meetingId));
            }
            if (request.method === 'POST') {
                if (action === 'start' || action === 'resume') {
                    requireArgument(Object.keys(await readJson(request, true)).length === 0);
                    const { phase } = await runner[action](meetingId);
                    return sendJson(response, 202, { runner: { phase } });
                }
                if (action === 'stop') {
                    requireArgument(Object.keys(await readJson(request, true)).length === 0);
                    return sendJson(response, 202, await runner.stop(meetingId));
                }
                if (action === 'mention') {
                    const body = await readJson(request);
                    const args = validate('open_round', { meeting_id: meetingId, mention: body });
                    requireArgument('mention' in args);
                    const { runner: runnerState, packet_id } = await runner.mention(meetingId, args.mention);
                    return sendJson(response, 202, { runner: runnerState, packet_id });
                }
                if (action === 'approve') {
                    const body = await readJson(request);
                    const { decision } = body;
                    requireArgument(Object.keys(body).length === 1 && (decision === 'approve' || decision === 'reject'));
                    const { meeting_state } = await views.getCore().approve(views.principal, { meeting_id: meetingId, decision });
                    return sendJson(response, 200, { meeting_state });
                }
            }
            return sendJson(response, 404, { code: 'not_found' });
        }
        catch (error) {
            if (record(error) && typeof error.code === 'string' && Object.hasOwn(errorStatuses, error.code)) {
                const { code, detail } = error;
                return sendJson(response, errorStatuses[code], { code, ...(detail === undefined ? {} : { detail }) });
            }
            return sendJson(response, 500, { code: 'internal_error' });
        }
    });
    server.once('close', views.close);
    return Object.assign(server, {
        reconcile: () => runner.reconcile(views.list().map(({ meeting_id }) => meeting_id)),
    });
}
async function main() {
    assertCliCommandsResolvable(process.env, resolveCliConfigs(process.env));
    const server = createConfiguredHttpServer();
    const host = process.env.COUNCIL_HTTP_HOST || '127.0.0.1';
    const port = Number(process.env.COUNCIL_HTTP_PORT || 8790);
    try {
        await server.reconcile();
        server.listen(port, host);
        await once(server, 'listening');
    }
    catch (error) {
        server.close();
        throw error;
    }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    });
}
