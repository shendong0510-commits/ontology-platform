import {
  AnchorButton,
  Button,
  Callout,
  Checkbox,
  FormGroup,
  Icon,
  InputGroup,
  Radio,
  RadioCard,
} from '@blueprintjs/core';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, useLoad } from '@/lib/api/api';
import {
  loadModelSettings,
  routeMissing,
  saveModelSettings,
  testModelSettings,
  type ModelCheckStatus,
  type ModelProviderKind,
  type ModelSettings,
  type ModelTestResult,
} from '@/lib/api/agentModelApi';
import { ErrorView, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { route } from '@/lib/state/router';
import { agentModelText as text } from '@/lib/text/agentModelText';
import { showTime } from '@/lib/text/time';
import { copy, ui } from '@/lib/text/uiText';
import '@/areas/agent/agentModels.css';

/**
 * 接入 Agent → 问答模型：选服务、测试、保存为 Ontology Agent 的默认模型。
 * 与辅助建模的模型配置相互独立。API Key 只留在这个表单的内存里，保存后即清空。
 */
export function AgentModels() {
  const { identity, profile } = useWorkspace();
  if (!identity.operations.includes('providers:manage'))
    return (
      <State
        icon="lock"
        title={ui.noPermission}
        description={text.denied}
        action={<a href={route(profile, 'assistant')}>{text.openAgent}</a>}
      />
    );
  return <SettingsLoader />;
}

function SettingsLoader() {
  const { profile, token, identity } = useWorkspace();
  const [generation, setGeneration] = useState(0);
  const loader = useCallback((signal: AbortSignal) => loadModelSettings(profile, token, signal), [profile, token]);
  const load = useLoad(`agent-model-settings:${profile}:${identity.tokenId}:${generation}`, loader);
  if (load.error) return <ErrorView error={load.error} retry={load.retry} />;
  if (!load.data) return <Loading />;
  if (!load.data.available) return <State icon="offline" title={text.missingTitle} description={text.missingHint} />;
  return <SettingsForm key={generation} initial={load.data.data} onReload={() => setGeneration(n => n + 1)} />;
}

interface Row {
  id: string;
  modelId: string;
  label: string;
  enabled: boolean;
  /** DeepSeek 候选来自后端，模型 ID 和显示名不在这里改。 */
  preset: boolean;
}
interface Draft {
  baseUrl: string;
  rows: Row[];
  defaultRow?: string;
}
interface TestRecord {
  /** 测试时的服务、地址和密钥。与当前表单不一致时，整组结果失效。 */
  connection: string;
  result: ModelTestResult;
  models: Map<string, ModelTestResult['models'][number]>;
}

let rowSeed = 0;
const rowId = () => 'model-row-' + ++rowSeed;
const blankRow = (): Row => ({ id: rowId(), modelId: '', label: '', enabled: true, preset: false });
const kinds: ModelProviderKind[] = ['deepseek', 'openaiCompatible'];
const cleanUrl = (value: string) => value.trim().replace(/\/+$/, '');
const validUrl = (value: string) => /^https?:\/\/[^\s/]+\S*$/i.test(value.trim());

function draftsFrom(settings: ModelSettings): Record<ModelProviderKind, Draft> {
  const make = (kind: ModelProviderKind): Draft => {
    const preset = settings.presets.find(item => item.kind === kind);
    const saved = settings.provider?.kind === kind ? settings.models : undefined;
    const rows: Row[] =
      kind === 'deepseek'
        ? (preset?.models ?? []).map(model => {
            const stored = saved?.find(item => item.modelId === model.modelId);
            // 第一次配置时候选全部勾上，管理员只需取消不要的。
            return {
              id: rowId(),
              modelId: model.modelId,
              label: stored?.label ?? model.label,
              enabled: saved ? !!stored?.enabled : true,
              preset: true,
            };
          })
        : [];
    for (const model of saved ?? [])
      if (!rows.some(row => row.modelId === model.modelId))
        rows.push({
          id: rowId(),
          modelId: model.modelId,
          label: model.label,
          enabled: model.enabled,
          preset: kind === 'deepseek',
        });
    if (kind === 'openaiCompatible' && !rows.length) rows.push(blankRow());
    const savedDefault = saved?.find(model => model.ref === settings.defaultModelRef)?.modelId;
    return {
      baseUrl: settings.provider?.kind === kind ? settings.provider.baseUrl : (preset?.baseUrl ?? ''),
      rows,
      defaultRow: (rows.find(row => row.modelId === savedDefault) ?? rows.find(row => row.enabled))?.id,
    };
  };
  return { deepseek: make('deepseek'), openaiCompatible: make('openaiCompatible') };
}

/** 生效的配置只看启用的模型、显示名和默认模型；没启用的候选不影响业务页面。 */
function effectiveShape(
  kind: ModelProviderKind,
  baseUrl: string,
  models: { modelId: string; label: string; enabled: boolean }[],
  dflt = '',
) {
  const enabled = models
    .filter(model => model.enabled && model.modelId.trim())
    .map(model => `${model.modelId.trim()}|${model.label.trim() || model.modelId.trim()}`)
    .sort();
  return JSON.stringify([kind, cleanUrl(baseUrl), enabled, dflt]);
}

function SettingsForm({ initial, onReload }: { initial: ModelSettings; onReload: () => void }) {
  const { profile, token } = useWorkspace();
  const [saved, setSaved] = useState(initial);
  const [kind, setKind] = useState<ModelProviderKind>(initial.provider?.kind ?? 'deepseek');
  const [drafts, setDrafts] = useState(() => draftsFrom(initial));
  const [key, setKey] = useState('');
  const [keyRevision, setKeyRevision] = useState(0);
  const [replacing, setReplacing] = useState(false);
  const [test, setTest] = useState<TestRecord>();
  const [busy, setBusy] = useState<'test' | 'save'>();
  const [failure, setFailure] = useState<{ error: ApiError; during: 'test' | 'save' }>();
  const [testMissing, setTestMissing] = useState(false);
  const [checked, setChecked] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const keyRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLButtonElement>(null);
  const testRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const doneRef = useRef<HTMLAnchorElement>(null);
  /** 按钮在请求中会禁用并失去焦点；请求结束后把焦点放到下一步。 */
  const focusNext = useRef<'actions' | 'key' | 'url' | null>(null);

  useEffect(() => {
    const flight = inFlight;
    return () => flight.current?.abort();
  }, []);
  useEffect(() => {
    if (justSaved) doneRef.current?.focus();
  }, [justSaved]);

  const draft = drafts[kind];
  const preset = saved.presets.find(item => item.kind === kind);
  const fixedUrl = kind === 'deepseek' && !!preset?.baseUrl;
  const keySaved =
    !!saved.provider?.apiKeyConfigured &&
    saved.provider.kind === kind &&
    cleanUrl(saved.provider.baseUrl) === cleanUrl(draft.baseUrl);
  const keyTyped = key.trim() !== '';
  const keyToken = keyTyped ? 'typed:' + keyRevision : keySaved ? 'saved' : 'none';
  const connection = JSON.stringify([kind, cleanUrl(draft.baseUrl), keyToken]);
  const enabledRows = draft.rows.filter(row => row.enabled);
  const defaultRow = draft.rows.find(row => row.id === draft.defaultRow && row.enabled);
  const label = (row: Row) => row.label.trim() || row.modelId.trim();

  // 表单校验：点过测试或保存后才把问题标出来。
  const ids = draft.rows.map(row => row.modelId.trim()).filter(Boolean);
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
  const urlProblem = validUrl(draft.baseUrl) ? undefined : text.baseUrlInvalid;
  const keyProblem = keySaved || keyTyped ? undefined : text.keyRequired;
  const modelProblem = !enabledRows.length
    ? text.needEnabled
    : enabledRows.some(row => !row.modelId.trim())
      ? text.needModelId
      : duplicate
        ? text.duplicate(duplicate)
        : undefined;
  const defaultProblem = defaultRow ? undefined : text.needDefault;

  const applies = !!test && test.connection === connection;
  const connectionOk = applies && test.result.connection.status === 'ok';
  const resultFor = (row: Row) => (applies ? test.models.get(row.modelId.trim()) : undefined);
  const savedIds = new Set(saved.models.filter(model => model.enabled).map(model => model.modelId));
  const savedConnection =
    !!saved.provider &&
    saved.provider.kind === kind &&
    cleanUrl(saved.provider.baseUrl) === cleanUrl(draft.baseUrl) &&
    keyToken === 'saved';
  const verified = (row: Row) =>
    (connectionOk && resultFor(row)?.status === 'ok') || (savedConnection && savedIds.has(row.modelId.trim()));
  const savedDefault = saved.models.find(model => model.ref === saved.defaultModelRef)?.modelId ?? '';
  const dirty =
    !saved.provider ||
    keyTyped ||
    (kind === 'openaiCompatible' &&
      enabledRows.some(row => {
        const discovered = connectionOk && resultFor(row)?.reasoning;
        const previous = saved.models.find(model => model.modelId === row.modelId.trim())?.reasoning;
        return discovered && JSON.stringify(discovered) !== JSON.stringify(previous ?? { levels: [] });
      })) ||
    effectiveShape(kind, draft.baseUrl, draft.rows, defaultRow?.modelId.trim()) !==
      effectiveShape(saved.provider.kind, saved.provider.baseUrl, saved.models, savedDefault);
  const valid = !urlProblem && !keyProblem && !modelProblem && !defaultProblem;
  const canSave = valid && dirty && enabledRows.every(verified);
  const testFailed =
    applies &&
    (!connectionOk ||
      enabledRows.some(row => {
        const result = resultFor(row);
        return !!result && result.status !== 'ok';
      }));
  const stale = !!test && (!applies || enabledRows.some(row => row.modelId.trim() && !resultFor(row)));

  const status: { message: string; tone?: 'success' | 'danger' } | undefined = busy
    ? { message: busy === 'test' ? text.testing : text.saving }
    : testMissing
      ? { message: text.testMissing, tone: 'danger' }
      : !dirty
        ? justSaved
          ? undefined
          : { message: text.unchanged }
        : testFailed
          ? { message: text.failed, tone: 'danger' }
          : canSave && applies && !stale
            ? { message: text.passed(showTime(test.result.testedAt)), tone: 'success' }
            : canSave
              ? { message: text.directSave }
              : stale
                ? { message: text.stale }
                : { message: text.needTest };

  useEffect(() => {
    if (busy || !focusNext.current) return;
    const target = focusNext.current;
    focusNext.current = null;
    if (target === 'url') urlRef.current?.focus();
    else if (target === 'key') (keyRef.current ?? replaceRef.current)?.focus();
    else (canSave ? saveRef : testRef).current?.focus();
  }, [busy, canSave]);

  const patchDraft = (patch: Partial<Draft>) => {
    setJustSaved(false);
    setDrafts(current => ({ ...current, [kind]: { ...current[kind], ...patch } }));
  };
  const patchRow = (id: string, patch: Partial<Row>) =>
    patchDraft({ rows: draft.rows.map(row => (row.id === id ? { ...row, ...patch } : row)) });
  const changeKey = (value: string) => {
    setJustSaved(false);
    setKey(value);
    setKeyRevision(n => n + 1);
  };

  function chooseKind(next: ModelProviderKind) {
    if (next === kind) return;
    setJustSaved(false);
    setKind(next);
    // 换了服务就换了密钥的归属，已填的密钥不跟过去。
    setKey('');
    setKeyRevision(n => n + 1);
    setReplacing(false);
  }

  function focusProblem() {
    if (urlProblem) urlRef.current?.focus();
    else if (keyProblem) keyRef.current?.focus();
    else document.querySelector<HTMLElement>('.model-table [aria-invalid="true"], .model-table input')?.focus();
  }

  async function runTest() {
    setChecked(true);
    if (urlProblem || keyProblem || modelProblem) {
      focusProblem();
      return;
    }
    const controller = new AbortController();
    inFlight.current = controller;
    const tested = connection;
    setBusy('test');
    setFailure(undefined);
    setTestMissing(false);
    try {
      const { result } = await testModelSettings(
        profile,
        token,
        {
          provider: { kind, baseUrl: draft.baseUrl.trim(), ...(keyTyped ? { apiKey: key.trim() } : {}) },
          models: enabledRows.map(row => ({ modelId: row.modelId.trim() })),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setTest({
        connection: tested,
        result,
        models: new Map(result.models.map(model => [model.modelId, model])),
      });
      focusNext.current =
        result.connection.status === 'authFailed' ? 'key' : result.connection.status === 'ok' ? 'actions' : 'url';
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (routeMissing(cause)) setTestMissing(true);
      else setFailure({ error: asError(cause), during: 'test' });
      focusNext.current = 'actions';
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setBusy(undefined);
      }
    }
  }

  async function save() {
    setChecked(true);
    if (!canSave || !defaultRow) return;
    setBusy('save');
    setFailure(undefined);
    try {
      const { settings } = await saveModelSettings(profile, token, {
        revision: saved.revision,
        provider: { kind, baseUrl: draft.baseUrl.trim(), ...(keyTyped ? { apiKey: key.trim() } : {}) },
        models: draft.rows
          .filter(row => row.modelId.trim())
          .map(row => ({
            modelId: row.modelId.trim(),
            label: label(row),
            enabled: row.enabled,
            ...(kind === 'openaiCompatible' && connectionOk && resultFor(row)?.status === 'ok'
              ? { reasoning: resultFor(row)?.reasoning }
              : {}),
          })),
        defaultModelId: defaultRow.modelId.trim(),
      });
      // 测过的配置就是刚保存的配置：密钥从表单清掉后，测试结果改记在「已保存的密钥」名下。
      if (applies) setTest({ ...test, connection: JSON.stringify([kind, cleanUrl(draft.baseUrl), 'saved']) });
      setSaved(settings);
      setKey('');
      setKeyRevision(n => n + 1);
      setReplacing(false);
      setChecked(false);
      setJustSaved(true);
    } catch (cause) {
      setFailure({ error: asError(cause), during: 'save' });
      focusNext.current = 'actions';
    } finally {
      setBusy(undefined);
    }
  }

  const savedDefaultModel = saved.models.find(model => model.ref === saved.defaultModelRef);
  const urlTest = applies && ['unreachable', 'failed'].includes(test.result.connection.status) ? test : undefined;
  const keyTest = applies && test.result.connection.status === 'authFailed';
  const conflict = failure?.during === 'save' && failure.error.status === 409;

  return (
    <div className="agent-models">
      {saved.provider ? (
        <section className="model-current" aria-labelledby="model-current-title">
          <header>
            <h2 id="model-current-title">{text.current}</h2>
            {saved.updatedAt && (
              <small>
                {text.lastSaved} {showTime(saved.updatedAt)}
                {saved.updatedBy ? ` · ${saved.updatedBy}` : ''}
              </small>
            )}
          </header>
          <dl>
            <div>
              <dt>{text.provider}</dt>
              <dd>
                <strong>{text.kinds[saved.provider.kind].label}</strong>
                <small title={saved.provider.baseUrl}>{saved.provider.baseUrl}</small>
              </dd>
            </div>
            <div>
              <dt>{text.defaultModel}</dt>
              <dd>
                <strong>{savedDefaultModel?.label ?? '—'}</strong>
                {savedDefaultModel && <small>{savedDefaultModel.modelId}</small>}
              </dd>
            </div>
            <div>
              <dt>{text.selectable}</dt>
              <dd>
                <strong>{text.modelCount(saved.models.filter(model => model.enabled).length)}</strong>
                <small>
                  {saved.models
                    .filter(model => model.enabled)
                    .map(model => model.label)
                    .join('、')}
                </small>
              </dd>
            </div>
            <div>
              <dt>{text.apiKey}</dt>
              <dd className={saved.provider.apiKeyConfigured ? 'is-ok' : 'is-missing'}>
                <strong>
                  <Icon icon={saved.provider.apiKeyConfigured ? 'tick-circle' : 'warning-sign'} size={14} />
                  {saved.provider.apiKeyConfigured ? text.keyConfigured : text.keyMissing}
                </strong>
                <small>{text.keyStored}</small>
              </dd>
            </div>
          </dl>
        </section>
      ) : (
        <Callout icon="info-sign" intent="primary" className="model-first">
          {text.notConfigured}
        </Callout>
      )}

      <form
        className="model-form"
        aria-label={text.tab}
        onSubmit={event => {
          event.preventDefault();
          if (canSave) void save();
          else void runTest();
        }}
      >
        <Step number={1} title={text.stepProvider}>
          <div className="model-kinds" role="radiogroup" aria-label={text.provider}>
            {kinds.map(item => (
              <RadioCard
                key={item}
                compact
                alignIndicator="start"
                value={item}
                checked={kind === item}
                inputProps={{ name: 'agent-model-kind' }}
                onChange={() => chooseKind(item)}
              >
                <strong>{text.kinds[item].label}</strong>
                <small>{text.kinds[item].hint}</small>
              </RadioCard>
            ))}
          </div>
          <FormGroup
            label={text.baseUrl}
            labelFor="agent-model-url"
            intent={(checked && urlProblem) || urlTest ? 'danger' : 'none'}
            helperText={
              checked && urlProblem
                ? urlProblem
                : urlTest
                  ? ((urlTest.result.connection.status === 'unreachable'
                      ? text.connectionNext.unreachable
                      : urlTest.result.connection.message) ?? text.connection.failed)
                  : fixedUrl
                    ? text.baseUrlFixed
                    : text.baseUrlHint
            }
          >
            <InputGroup
              id="agent-model-url"
              inputRef={urlRef}
              value={draft.baseUrl}
              readOnly={fixedUrl}
              placeholder="https://"
              spellCheck={false}
              autoComplete="off"
              intent={(checked && urlProblem) || urlTest ? 'danger' : 'none'}
              aria-invalid={(checked && !!urlProblem) || !!urlTest || undefined}
              onChange={event => patchDraft({ baseUrl: event.target.value })}
            />
          </FormGroup>
          <FormGroup
            label={text.apiKey}
            labelFor="agent-model-key"
            intent={(checked && keyProblem) || keyTest ? 'danger' : 'none'}
            helperText={
              checked && keyProblem
                ? keyProblem
                : keyTest
                  ? text.connectionNext.authFailed
                  : !keySaved && saved.provider?.apiKeyConfigured && !keyTyped
                    ? text.keyChanged
                    : text.keyHint
            }
          >
            {keySaved && !replacing ? (
              <div className="model-key-saved">
                <span className={keyTest ? 'is-failed' : undefined}>
                  <Icon icon={keyTest ? 'error' : 'tick-circle'} size={14} />
                  {keyTest ? text.connection.authFailed : text.keyConfigured}
                </span>
                <Button
                  ref={replaceRef}
                  small
                  variant="outlined"
                  icon="key"
                  onClick={() => {
                    setReplacing(true);
                    requestAnimationFrame(() => keyRef.current?.focus());
                  }}
                >
                  {text.replaceKey}
                </Button>
              </div>
            ) : (
              <div className="model-key-input">
                <InputGroup
                  id="agent-model-key"
                  inputRef={keyRef}
                  type="password"
                  value={key}
                  placeholder={keySaved ? text.keyKeepPlaceholder : text.keyPlaceholder}
                  spellCheck={false}
                  autoComplete="off"
                  data-1p-ignore=""
                  data-lpignore="true"
                  intent={(checked && keyProblem) || keyTest ? 'danger' : 'none'}
                  aria-invalid={(checked && !!keyProblem) || keyTest || undefined}
                  onChange={event => changeKey(event.target.value)}
                />
                {keySaved && (
                  <Button
                    small
                    variant="minimal"
                    onClick={() => {
                      changeKey('');
                      setReplacing(false);
                    }}
                  >
                    {text.keepKey}
                  </Button>
                )}
              </div>
            )}
          </FormGroup>
        </Step>

        <Step number={2} title={text.stepModels} hint={text.stepModelsHint}>
          {kind === 'deepseek' && !draft.rows.length ? (
            <Callout intent="warning" icon="warning-sign">
              {text.noPresetModels}
            </Callout>
          ) : (
            <table className="data-table model-table" aria-label={text.stepModels}>
              <thead>
                <tr>
                  <th className="model-col-check">{text.columns.enabled}</th>
                  <th className="model-col-label">{text.columns.label}</th>
                  <th className="model-col-id">{text.columns.modelId}</th>
                  <th className="model-col-default">{text.columns.default}</th>
                  <th className="model-col-test">{text.columns.test}</th>
                  {kind === 'openaiCompatible' && (
                    <th className="model-col-remove">
                      <span className="model-sr">{text.columns.remove}</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody>
                {draft.rows.map((row, index) => {
                  const name = label(row) || text.modelIdFor(index + 1);
                  const result = resultFor(row);
                  const missingId = checked && row.enabled && !row.modelId.trim();
                  return (
                    <tr key={row.id} className={row.enabled ? undefined : 'is-off'}>
                      <td className="model-col-check">
                        <Checkbox
                          checked={row.enabled}
                          aria-label={text.enableModel(name)}
                          onChange={event => {
                            const enabled = event.currentTarget.checked;
                            const rows = draft.rows.map(item => (item.id === row.id ? { ...item, enabled } : item));
                            const keepDefault = rows.find(item => item.id === draft.defaultRow && item.enabled);
                            patchDraft({ rows, defaultRow: (keepDefault ?? rows.find(item => item.enabled))?.id });
                          }}
                        />
                      </td>
                      <td>
                        {row.preset ? (
                          <span className="model-label">{row.label}</span>
                        ) : (
                          <InputGroup
                            small
                            value={row.label}
                            placeholder={text.labelPlaceholder}
                            aria-label={text.labelFor(index + 1)}
                            onChange={event => patchRow(row.id, { label: event.target.value })}
                          />
                        )}
                      </td>
                      <td>
                        {row.preset ? (
                          <code className="model-id">{row.modelId}</code>
                        ) : (
                          <InputGroup
                            small
                            value={row.modelId}
                            placeholder={text.modelIdPlaceholder}
                            spellCheck={false}
                            autoComplete="off"
                            aria-label={text.modelIdFor(index + 1)}
                            aria-invalid={missingId || undefined}
                            intent={missingId || (result && result.status !== 'ok') ? 'danger' : 'none'}
                            className="model-id-input"
                            onChange={event => patchRow(row.id, { modelId: event.target.value })}
                          />
                        )}
                      </td>
                      <td className="model-col-default">
                        <Radio
                          name="agent-model-default"
                          checked={draft.defaultRow === row.id && row.enabled}
                          disabled={!row.enabled}
                          aria-label={text.defaultFor(name)}
                          onChange={() => patchDraft({ defaultRow: row.id })}
                        />
                      </td>
                      <td className="model-col-test">
                        <ModelResult enabled={row.enabled} result={result} connectionOk={connectionOk} />
                      </td>
                      {kind === 'openaiCompatible' && (
                        <td className="model-col-remove">
                          <Button
                            small
                            variant="minimal"
                            icon="cross"
                            aria-label={text.removeRow(index + 1)}
                            disabled={draft.rows.length === 1}
                            onClick={() => {
                              const rows = draft.rows.filter(item => item.id !== row.id);
                              patchDraft({
                                rows,
                                defaultRow:
                                  draft.defaultRow === row.id ? rows.find(item => item.enabled)?.id : draft.defaultRow,
                              });
                            }}
                          />
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {kind === 'openaiCompatible' && (
            <Button
              small
              variant="minimal"
              icon="add"
              className="model-add"
              onClick={() => {
                const row = blankRow();
                patchDraft({ rows: [...draft.rows, row], defaultRow: draft.defaultRow ?? row.id });
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLInputElement>(`[aria-label="${text.labelFor(draft.rows.length + 1)}"]`)
                    ?.focus(),
                );
              }}
            >
              {text.addModel}
            </Button>
          )}
          {checked && (modelProblem || defaultProblem) && (
            <p className="model-problem" role="alert">
              <Icon icon="error" size={14} />
              {modelProblem ?? defaultProblem}
            </p>
          )}
        </Step>

        <Step number={3} title={text.stepTest} hint={text.stepTestHint}>
          {applies && <ConnectionLine result={test.result} />}
          <div className="model-actions">
            <Button
              ref={testRef}
              type={canSave ? 'button' : 'submit'}
              intent={dirty && !canSave ? 'primary' : 'none'}
              icon="data-connection"
              loading={busy === 'test'}
              disabled={!!busy}
              onClick={canSave ? () => void runTest() : undefined}
            >
              {text.test}
            </Button>
            <Button
              ref={saveRef}
              type={canSave ? 'submit' : 'button'}
              intent={canSave ? 'primary' : 'none'}
              icon="floppy-disk"
              loading={busy === 'save'}
              disabled={!!busy || !canSave}
            >
              {text.save}
            </Button>
            {status && (
              <span className={`model-status${status.tone ? ' is-' + status.tone : ''}`} role="status">
                {status.tone && <Icon icon={status.tone === 'success' ? 'tick-circle' : 'error'} size={14} />}
                {status.message}
              </span>
            )}
          </div>
          {justSaved && !dirty && savedDefaultModel && (
            <div className="model-done" role="status">
              <Icon icon="tick-circle" size={16} />
              <div>
                <strong>{text.saved}</strong>
                <span>{text.savedDefault(savedDefaultModel.label)}</span>
              </div>
              <AnchorButton
                ref={doneRef}
                role="link"
                intent="primary"
                variant="outlined"
                endIcon="arrow-right"
                href={route(profile, 'assistant')}
              >
                {text.ask}
              </AnchorButton>
            </div>
          )}
          {conflict ? (
            <Callout intent="warning" icon="warning-sign" className="model-failure">
              <p>{text.conflict}</p>
              <Button small onClick={onReload}>
                {text.reload}
              </Button>
            </Callout>
          ) : (
            failure && (
              <ErrorView error={failure.error} retry={() => void (failure.during === 'save' ? save() : runTest())} />
            )
          )}
        </Step>
      </form>
    </div>
  );
}

function Step({
  number,
  title,
  hint,
  children,
}: {
  number: number;
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="model-step" aria-labelledby={`model-step-${number}`}>
      <header>
        <span className="model-step-number" aria-hidden="true">
          {number}
        </span>
        <div>
          <h3 id={`model-step-${number}`}>{title}</h3>
          {hint && <p>{hint}</p>}
        </div>
      </header>
      <div className="model-step-body">{children}</div>
    </section>
  );
}

function ConnectionLine({ result }: { result: ModelTestResult }) {
  const ok = result.connection.status === 'ok';
  return (
    <p className={`model-connection ${ok ? 'is-ok' : 'is-failed'}`}>
      <Icon icon={ok ? 'tick-circle' : 'error'} size={14} />
      <strong>{text.connection[result.connection.status]}</strong>
      {result.connection.latencyMs !== undefined && <span>{text.latency(result.connection.latencyMs)}</span>}
      <span>{showTime(result.testedAt)}</span>
    </p>
  );
}

function ModelResult({
  enabled,
  result,
  connectionOk,
}: {
  enabled: boolean;
  result?: { status: ModelCheckStatus; message?: string };
  connectionOk: boolean;
}) {
  if (!enabled) return <span className="model-result is-muted">—</span>;
  if (!result) return <span className="model-result is-muted">{text.untested}</span>;
  const ok = result.status === 'ok';
  const next =
    result.status === 'notFound' || result.status === 'toolsUnsupported' || result.status === 'skipped'
      ? text.modelNext[result.status]
      : result.status === 'failed'
        ? result.message
        : undefined;
  return (
    <span className={`model-result ${ok ? 'is-ok' : result.status === 'skipped' ? 'is-muted' : 'is-failed'}`}>
      <span className="model-result-status">
        <Icon
          icon={ok ? 'tick-circle' : result.status === 'skipped' || !connectionOk ? 'disable' : 'error'}
          size={14}
        />
        {text.model[result.status]}
      </span>
      {next && <small>{next}</small>}
    </span>
  );
}

function asError(cause: unknown) {
  return cause instanceof ApiError ? cause : new ApiError('UNEXPECTED', copy.c001, copy.c002);
}
