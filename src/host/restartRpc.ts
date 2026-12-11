// sessions:restart (D187–D193): close a broker session and CREATE it again under the same id.
import { RestartError, type AttachHub, type RestartRefusal } from './attachHub.js';
import { validSessionId } from './frameGate.js';
import { RpcArgError, RpcConflictError, RpcFailedError, RpcForbiddenError, RpcUnavailableError, type RpcChannel } from './rpc.js';

const RPC_ERROR: Record<RestartRefusal, new (message: string) => Error> = {
  draining: RpcUnavailableError,
  gone: RpcArgError,
  headless: RpcForbiddenError,
  'no-conversation': RpcConflictError,
  published: RpcForbiddenError,
  unavailable: RpcUnavailableError,
  failed: RpcFailedError
};

const ARGS = 'args must be [sessionId, { fresh?: boolean }?]';

function parseFresh(opts: unknown): boolean {
  if (opts === undefined) return false;
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new RpcArgError(ARGS);
  const o = opts as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'fresh') || (o.fresh !== undefined && typeof o.fresh !== 'boolean')) throw new RpcArgError(ARGS);
  return o.fresh === true;
}

/** `session`: the tier that may already CREATE and resume any non-published conversation (D188). */
export function restartRpcChannels(hub: Pick<AttachHub, 'restart'>): Map<string, RpcChannel> {
  return new Map<string, RpcChannel>([[
    'sessions:restart',
    {
      tier: 'session',
      handle: async (args, caller) => {
        const [id, opts] = args;
        if (args.length > 2 || !validSessionId(id)) throw new RpcArgError(ARGS);
        const fresh = parseFresh(opts);
        try {
          return await hub.restart(id, caller, { fresh });
        } catch (err) {
          if (err instanceof RestartError) throw new RPC_ERROR[err.code](err.message);
          throw err;
        }
      }
    }
  ]]);
}
