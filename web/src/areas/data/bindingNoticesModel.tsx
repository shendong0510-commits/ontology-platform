import { ApiError } from '@/lib/api/api';
import type { BindingNotice } from './BindingNotices';
import { errors, bindingText as text } from '@/lib/text/uiText';

export function bindingReadNotice(error: ApiError): BindingNotice {
  return {
    key: 'request',
    message: (
      <>
        {errors[error.code] ?? error.message} <code>{error.code}</code> · requestId：{error.requestId}
      </>
    ),
  };
}
export function diagnosticNotice(error?: ApiError, allowed = true): BindingNotice {
  return {
    key: 'diagnostics',
    className: 'binding-diagnostic-missing',
    message: (
      <>
        <strong>{text.partial}</strong> · <span>{text.diagnosticsUnavailable}</span>
        {error ? <> requestId：{error.requestId}</> : !allowed ? <> {text.diagnosticPermission}</> : null}
      </>
    ),
  };
}
