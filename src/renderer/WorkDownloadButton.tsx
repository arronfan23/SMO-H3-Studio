import { useState } from 'react';
import { Download } from 'lucide-react';
import { errorMessage } from './ui';

type DownloadState =
  | { kind: 'idle' | 'saving' }
  | { kind: 'success'; path: string }
  | { kind: 'cancelled' }
  | { kind: 'error'; message: string };

export function WorkDownloadButton({
  workId,
  iconSize = 16,
}: {
  workId: string;
  iconSize?: number;
}) {
  const [state, setState] = useState<DownloadState>({ kind: 'idle' });
  const saving = state.kind === 'saving';

  const download = async (): Promise<void> => {
    if (saving) return;
    setState({ kind: 'saving' });
    try {
      const savedPath = await window.smo.works.download(workId);
      setState(savedPath === null
        ? { kind: 'cancelled' }
        : { kind: 'success', path: savedPath });
    } catch (error) {
      setState({ kind: 'error', message: errorMessage(error) });
    }
  };

  return (
    <>
      <button
        className="button button-secondary"
        type="button"
        disabled={saving}
        aria-busy={saving}
        onClick={() => void download()}
      >
        <Download size={iconSize} aria-hidden="true" />
        {saving ? '正在保存…' : '下载'}
      </button>
      {state.kind === 'success' && (
        <span role="status" title={state.path}>下载完成</span>
      )}
      {state.kind === 'cancelled' && <span role="status">已取消下载</span>}
      {state.kind === 'error' && (
        <p className="form-error" role="alert">下载失败：{state.message}</p>
      )}
    </>
  );
}
