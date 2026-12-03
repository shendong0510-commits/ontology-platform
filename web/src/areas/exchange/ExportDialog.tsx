import {
  Button,
  Callout,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  FormGroup,
  Radio,
  RadioGroup,
} from '@blueprintjs/core';
import { useRef, useState } from 'react';
import { ApiError, prefix, request } from '@/lib/api/api';
import { ErrorView } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { downloadBlob } from '@/lib/state/downloads';
import type { SearchQuery } from '@/lib/api/explorerApi';
import { exportText as text } from '@/lib/text/explorerText';
import type { Property, Resource } from '@/lib/model/types';

/** 后端公布的完整导出上限（行）；超过时不发请求，直接说明。 */
const fullRowLimit = 500;

/**
 * 按当前表格的筛选条件导出所选页或全部结果。文件同时记录版本、数据时点和执行身份。
 * 结果超过导出上限时返回错误，避免让截断的数据被当作完整结果。
 */
export function ExportDialog({
  type,
  columns,
  query,
  total,
  pageRows,
  fingerprint,
  onClose,
}: {
  type: Resource;
  columns: Property[];
  query: SearchQuery;
  total: number;
  pageRows: number;
  fingerprint?: string;
  onClose: () => void;
}) {
  const { profile, token, notify } = useWorkspace();
  const [mode, setMode] = useState<'currentPage' | 'full'>('currentPage');
  const [format, setFormat] = useState<'csv' | 'json'>('csv');
  const [fields, setFields] = useState<string[]>(() => columns.map(prop => prop.apiName));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const controller = useRef<AbortController | null>(null);
  const overLimit = mode === 'full' && total > fullRowLimit;

  async function run() {
    controller.current?.abort();
    const active = new AbortController();
    controller.current = active;
    setBusy(true);
    setError(undefined);
    const { cursor, ...rest } = query;
    try {
      const body = {
        mode,
        format,
        fields: columns.map(prop => prop.apiName).filter(name => fields.includes(name)),
        query: mode === 'full' ? rest : { ...rest, ...(cursor ? { cursor } : {}) },
        ...(fingerprint ? { expectedDependencyFingerprint: fingerprint } : {}),
      };
      const file = (
        await request<{ filename: string; mediaType: string; content: string }>(
          `${prefix(profile)}/objects/${encodeURIComponent(type.apiName)}/export`,
          token,
          'POST',
          body,
          active.signal,
        )
      ).data;
      downloadBlob(new Blob([file.content], { type: file.mediaType }), file.filename);
      notify(text.done(file.filename));
      onClose();
    } catch (caught) {
      if (!active.signal.aborted)
        setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      if (controller.current === active) {
        controller.current = null;
        setBusy(false);
      }
    }
  }
  const close = () => {
    controller.current?.abort();
    onClose();
  };
  return (
    <Dialog isOpen title={text.title(resourceLabel(type))} onClose={close} className="export-dialog">
      <DialogBody>
        <RadioGroup
          label={text.scope}
          selectedValue={mode}
          onChange={event => setMode(event.currentTarget.value as 'currentPage' | 'full')}
        >
          <Radio value="currentPage" label={text.currentPage(pageRows)} />
          <Radio value="full" label={text.full(total)} />
        </RadioGroup>
        {overLimit && (
          <Callout intent="warning" icon="warning-sign">
            {text.overLimit(total, fullRowLimit)}
          </Callout>
        )}
        <FormGroup
          label={
            <span>
              {text.fields}
              <Button small variant="minimal" onClick={() => setFields(columns.map(prop => prop.apiName))}>
                {text.all}
              </Button>
              <Button small variant="minimal" onClick={() => setFields([])}>
                {text.none}
              </Button>
            </span>
          }
        >
          <div className="export-fields">
            {columns.map(prop => (
              <Checkbox
                key={prop.apiName}
                checked={fields.includes(prop.apiName)}
                onChange={event =>
                  setFields(previous =>
                    event.currentTarget.checked
                      ? [...previous, prop.apiName]
                      : previous.filter(name => name !== prop.apiName),
                  )
                }
              >
                {resourceLabel(prop)} <code>{prop.apiName}</code>
                {prop.derived && <small>{text.derived}</small>}
              </Checkbox>
            ))}
          </div>
        </FormGroup>
        <RadioGroup
          label={text.format}
          inline
          selectedValue={format}
          onChange={event => setFormat(event.currentTarget.value as 'csv' | 'json')}
        >
          <Radio value="csv" label="CSV" />
          <Radio value="json" label="JSON" />
        </RadioGroup>
        <p className="muted export-note">{format === 'csv' ? text.csvNote : text.jsonNote}</p>
        <p className="muted export-note">{text.trace}</p>
        {error && <ErrorView error={error} retry={() => void run()} />}
      </DialogBody>
      <DialogFooter
        actions={
          <>
            <Button onClick={close}>{text.cancel}</Button>
            <Button
              intent="primary"
              icon="download"
              loading={busy}
              disabled={busy || !fields.length || overLimit}
              onClick={() => void run()}
            >
              {busy ? text.running : text.run}
            </Button>
          </>
        }
      />
    </Dialog>
  );
}
