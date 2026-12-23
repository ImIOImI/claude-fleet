import { createPortal } from 'react-dom';
import { ModalBackdrop } from './ModalBackdrop';

/** null: superseded by a newer prompt. */
export type StartChoice = 'recreate' | 'as-is' | null;

export function EnvStaleStartDialog({ name, reason = 'env', onChoose }: { name: string; reason?: 'env' | 'aws'; onChoose: (c: StartChoice) => void }) {
  return createPortal(
    <ModalBackdrop>
      <div className="modal env-stale-start" role="dialog" aria-label={`Start ${name}`} onClick={(e) => e.stopPropagation()}>
        <h2>Start {name}</h2>
        <p className="muted">
          {reason === 'aws' ? 'This container was created before AWS roles. Its roles work after a recreate.' : 'Env changed since this container was created.'}
        </p>
        <p className="muted">Recreating rebuilds the container; /workspace, /shared and .claude are kept.</p>
        <div className="modal-footer">
          <button className="btn" onClick={() => onChoose('as-is')}>
            Start as-is
          </button>
          <button className="btn primary" onClick={() => onChoose('recreate')} autoFocus>
            Recreate &amp; start
          </button>
        </div>
      </div>
    </ModalBackdrop>,
    document.body
  );
}
