import { Button, Icon } from '@blueprintjs/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, useLoad } from '@/lib/api/api';
import type { AgentStep } from '@/lib/api/agentChatApi';
import { failureKind, loadAgentExamples, streamAgentChat } from '@/lib/api/agentChatApi';
import { loadAgentModels } from '@/lib/api/agentModelApi';
import { Heading } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { preference, setPreference } from '@/lib/state/storage';
import { route } from '@/lib/state/router';
import { agentText as text } from '@/lib/text/agentText';
import { copy } from '@/lib/text/uiText';
import { asOfFromInput } from './answerText';
import { Composer } from './Composer';
import { ConversationRail } from './ConversationRail';
import { chatFromHistory, emptyChat, readChat, writeChat, type Chat, type ChatModel, type Turn } from './conversation';
import { EvidencePanel } from './EvidencePanel';
import { ModelPicker, ReasoningPicker, type ModelsState } from './ModelPicker';
import { ReplayPanel } from './ReplayPanel';
import { callOf } from './replayModel';
import { TurnView, type OpenEvidence } from './TurnView';
import '@/areas/assistant/assistant.css';

const timeZone = 'Asia/Shanghai';

/**
 * Ontology Agent：业务人员用业务话提问，回答以结论为主，凭证按需在右侧打开。
 * 每次新建对话换一代；上一代晚到的回答直接丢弃，不会混进新对话。
 */
export function Assistant() {
  const { profile, token, identity } = useWorkspace();
  const loadExamples = useCallback(
    (signal: AbortSignal) => loadAgentExamples(profile, token, signal),
    [profile, token],
  );
  const { data: examples } = useLoad(profile + ':' + identity.tokenId, loadExamples);
  const [chat, setChat] = useState<Chat>(() => readChat(profile, identity.tokenId));
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState<OpenEvidence>();
  const [railOpen, setRailOpen] = useState(() => preference('agent.rail', true));
  const generation = useRef(0);
  const inFlight = useRef<{ controller: AbortController; turnId: string; question: string; startedAt: number } | null>(
    null,
  );
  const draftRef = useRef('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const lastTurnRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const loadModels = useCallback((signal: AbortSignal) => loadAgentModels(profile, token, signal), [profile, token]);
  const modelsLoad = useLoad(`agent-models:${profile}:${identity.tokenId}`, loadModels);
  const modelsFailure = modelsLoad.error ? failureKind(modelsLoad.error) : undefined;
  const models: ModelsState = modelsLoad.error
    ? modelsFailure === 'permission' || modelsFailure === 'expired'
      ? { status: 'refused', kind: modelsFailure, error: modelsLoad.error }
      : { status: 'error', error: modelsLoad.error }
    : !modelsLoad.data
      ? { status: 'loading' }
      : modelsLoad.data.available
        ? { status: 'ready', list: modelsLoad.data.data }
        : { status: 'legacy' };

  const { turns } = chat;
  const last = turns.at(-1);
  const pending = last?.state === 'pending';
  const nextAsOf = chat.timeMode === 'history' ? asOfFromInput(chat.timeInput) : undefined;
  const timeInvalid = chat.timeMode === 'history' && !nextAsOf;
  const timeChanged = !!last && !timeInvalid && last.asOf !== nextAsOf;
  const openIndex = open ? turns.findIndex(turn => turn.id === open.turnId) : -1;
  const openTurn = openIndex >= 0 ? turns[openIndex] : undefined;
  const list = models.status === 'ready' ? models.list : undefined;
  const savedModel = chat.model ?? turns.findLast(turn => turn.state === 'answered' && turn.model)?.model;
  // Older conversations may have no stored route. Let the server inherit it until the user chooses one.
  const chosenRef = savedModel?.ref ?? (chat.conversationId ? undefined : list?.defaultModelRef);
  const chosen = list?.models.find(model => model.ref === chosenRef);
  const selection = chosen ?? savedModel;
  const nextModel: ChatModel | undefined =
    selection && models.status !== 'legacy' ? { ref: selection.ref, label: selection.label } : undefined;
  const reasoning = chosen?.reasoning;
  const effort =
    chat.reasoningEffort && reasoning?.levels.includes(chat.reasoningEffort)
      ? chat.reasoningEffort
      : reasoning?.defaultLevel;
  let modelBlock: string | undefined;
  if (list) {
    if (!list.models.length) modelBlock = text.model.emptyNotice;
    else if (!chosen && (savedModel || !chat.conversationId)) modelBlock = text.model.chooseAvailable;
  } else if (!chat.conversationId) {
    if (models.status === 'refused') modelBlock = text.model.refused[models.kind];
    if (models.status === 'loading') modelBlock = text.model.loadingNotice;
    if (models.status === 'error') modelBlock = text.model.loadFailed;
  }

  useEffect(() => writeChat(profile, identity.tokenId, chat), [profile, identity.tokenId, chat]);
  useEffect(() => {
    const counter = generation;
    const flight = inFlight;
    return () => {
      counter.current += 1;
      flight.current?.controller.abort();
      flight.current = null;
    };
  }, []);
  const lastState = last?.state;
  useEffect(() => {
    lastTurnRef.current?.scrollIntoView({ block: 'start' });
  }, [turns.length, lastState]);
  useEffect(() => {
    if (open) panelRef.current?.focus({ preventScroll: true });
  }, [open]);

  const changeDraft = (value: string) => {
    draftRef.current = value;
    setDraft(value);
  };
  /** 失败或停止时把问题放回输入框；用户已经在写别的就不覆盖。 */
  const restore = (question: string) => {
    if (draftRef.current.trim()) return false;
    changeDraft(question);
    return true;
  };
  const seconds = (startedAt: number) => Math.max(0, Math.round((Date.now() - startedAt) / 1000));

  function run(turn: Turn, conversationId: string | undefined, replace: boolean) {
    const controller = new AbortController();
    const epoch = generation.current;
    // Only an acknowledged reply tells us which route the service kept.
    const inheritModel = conversationId && last?.state === 'answered' && last.model?.ref === turn.model?.ref;
    inFlight.current = { controller, turnId: turn.id, question: turn.question, startedAt: turn.startedAt };
    setChat(current => ({
      ...current,
      model: turn.model ?? current.model,
      turns: replace ? current.turns.map(item => (item.id === turn.id ? turn : item)) : [...current.turns, turn],
    }));
    const settle = (patch: Partial<Turn>, conversation?: string) =>
      setChat(current => ({
        ...current,
        conversationId: conversation ?? current.conversationId,
        turns: current.turns.map(item =>
          item.id === turn.id ? { ...item, ...patch, progress: undefined, seconds: seconds(turn.startedAt) } : item,
        ),
      }));
    const advance = (step: AgentStep) => {
      if (epoch !== generation.current || controller.signal.aborted) return;
      setChat(current => ({
        ...current,
        turns: current.turns.map(item =>
          item.id === turn.id && item.state === 'pending'
            ? { ...item, progress: [...(item.progress ?? []), step] }
            : item,
        ),
      }));
    };
    streamAgentChat(
      profile,
      token,
      {
        question: turn.question,
        ...(conversationId ? { conversationId } : {}),
        ...(turn.asOf ? { asOf: turn.asOf } : {}),
        timeZone,
        ...(turn.model && !inheritModel && { modelRef: turn.model.ref }),
        ...(turn.reasoningEffort && { reasoningEffort: turn.reasoningEffort }),
      },
      controller.signal,
      advance,
    )
      .then(({ reply, requestId }) => {
        if (epoch !== generation.current || controller.signal.aborted) return;
        inFlight.current = null;
        settle({ state: 'answered', reply, requestId }, reply.conversationId);
      })
      .catch((cause: unknown) => {
        if (epoch !== generation.current || controller.signal.aborted) return;
        inFlight.current = null;
        const error = cause instanceof ApiError ? cause : new ApiError('UNEXPECTED', copy.c001, copy.c002);
        if (error.code === 'AGENT_MODEL_UNAVAILABLE') modelsLoad.retry();
        settle({
          state: 'failed',
          error: { code: error.code, message: error.message, requestId: error.requestId, status: error.status },
          restored: restore(turn.question),
        });
      });
  }

  function ask(question: string, fromComposer: boolean) {
    const value = question.trim();
    // 同一时间只查一问；连按 Enter 也不会重复发送。
    if (!value || inFlight.current || timeInvalid || modelBlock) return;
    run(
      {
        id: crypto.randomUUID(),
        question: value,
        asOf: nextAsOf,
        inherited: !nextAsOf && !!chat.conversationId,
        state: 'pending',
        startedAt: Date.now(),
        model: nextModel,
        reasoningEffort: effort,
      },
      chat.conversationId,
      false,
    );
    if (fromComposer) changeDraft('');
  }

  function stop() {
    const flight = inFlight.current;
    if (!flight) return;
    flight.controller.abort();
    inFlight.current = null;
    const restored = restore(flight.question);
    setChat(current => ({
      ...current,
      turns: current.turns.map(item =>
        item.id === flight.turnId
          ? { ...item, state: 'stopped', restored, progress: undefined, seconds: seconds(flight.startedAt) }
          : item,
      ),
    }));
    inputRef.current?.focus();
  }

  function retry() {
    if (!last || last.state !== 'failed' || inFlight.current || modelBlock) return;
    if (draftRef.current.trim() === last.question) changeDraft('');
    run(
      {
        ...last,
        model: nextModel,
        reasoningEffort: effort,
        state: 'pending',
        startedAt: Date.now(),
        error: undefined,
        restored: undefined,
        seconds: undefined,
      },
      chat.conversationId,
      true,
    );
  }

  function reset() {
    generation.current += 1;
    inFlight.current?.controller.abort();
    inFlight.current = null;
    triggerRef.current = null;
    setOpen(undefined);
    setChat(emptyChat());
    inputRef.current?.focus();
  }

  function toggleRail() {
    setRailOpen(!railOpen);
    setPreference('agent.rail', !railOpen);
  }

  /** 窄屏上打开右侧面板时先收起对话栏，给回答留出宽度；用户还可以再展开。 */
  function makeRoom() {
    if (window.matchMedia('(max-width: 1499px)').matches) setRailOpen(false);
  }

  function openSaved(saved: Parameters<typeof chatFromHistory>[0]) {
    generation.current += 1;
    inFlight.current = null;
    triggerRef.current = null;
    setOpen(undefined);
    setChat(chatFromHistory(saved));
    inputRef.current?.focus();
  }

  function showEvidence(turnId: string, refs: string[] | undefined, trigger: HTMLElement) {
    // 回放开着时，点引用号定位到产生这行记录的那次调用。
    if (open?.view === 'replay' && open.turnId === turnId && refs?.length) {
      setOpen({ turnId, view: 'replay', call: callOf(refs[0]) });
      return;
    }
    const same = open?.turnId === turnId && open.refs?.join(',') === refs?.join(',');
    if (same) {
      closeEvidence();
      return;
    }
    triggerRef.current = trigger;
    makeRoom();
    setOpen({ turnId, refs });
  }

  function showReplay(turnId: string, trigger: HTMLElement) {
    if (open?.view === 'replay' && open.turnId === turnId) {
      closeEvidence();
      return;
    }
    triggerRef.current = trigger;
    makeRoom();
    setOpen({ turnId, view: 'replay' });
  }

  function closeEvidence() {
    setOpen(undefined);
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger?.isConnected) trigger.focus();
  }

  return (
    <div
      className={`assistant${openTurn?.reply ? ' has-evidence' : ''}${openTurn?.reply && open?.view === 'replay' ? ' has-replay' : ''}${turns.length ? '' : ' is-empty'}`}
    >
      <ConversationRail
        open={railOpen}
        activeId={chat.conversationId}
        version={`${chat.conversationId ?? ''}:${turns.filter(turn => turn.state !== 'pending').length}`}
        busy={pending}
        canNew={!!turns.length}
        onToggle={toggleRail}
        onNew={reset}
        onLoaded={openSaved}
        onRemoved={conversationId => {
          if (conversationId === chat.conversationId) reset();
        }}
      />
      <Heading title={text.title} />
      <section className="assistant-thread" aria-label={text.title}>
        <div className="assistant-scroll">
          <div className="assistant-column">
            {turns.length ? (
              <div className="assistant-log" role="log" aria-label={text.log}>
                {turns.map((turn, index) => (
                  <TurnView
                    key={turn.id}
                    ref={index === turns.length - 1 ? lastTurnRef : undefined}
                    turn={turn}
                    number={index + 1}
                    last={index === turns.length - 1}
                    busy={pending || !!modelBlock}
                    open={open}
                    onEvidence={(refs, trigger) => showEvidence(turn.id, refs, trigger)}
                    onReplay={trigger => showReplay(turn.id, trigger)}
                    onChoose={choice => ask(text.choice(choice), false)}
                    onRetry={retry}
                  />
                ))}
              </div>
            ) : models.status === 'refused' ? (
              // 没有问答权限时，开场就说明原因，不让人先写好问题再被拒绝。
              <div className="assistant-intro is-refused">
                <h2>
                  <Icon icon={models.kind === 'permission' ? 'lock' : 'time'} size={16} />
                  {text[models.kind].title}
                </h2>
                <p>{text[models.kind].description}</p>
                {models.error.message && <p className="assistant-intro-reason">{models.error.message}</p>}
                <small>
                  <code>{models.error.code}</code> {text.requestId(models.error.requestId)}
                </small>
              </div>
            ) : (
              <div className="assistant-intro">
                <h2>{text.intro}</h2>
                <p>{text.introHint}</p>
              </div>
            )}
          </div>
        </div>
        <div className="assistant-dock">
          <div className="assistant-column">
            <Composer
              value={draft}
              onChange={changeDraft}
              onSubmit={() => ask(draft, true)}
              onStop={stop}
              pending={pending}
              timeMode={chat.timeMode}
              timeInput={chat.timeInput}
              onTime={(timeMode, timeInput) => setChat(current => ({ ...current, timeMode, timeInput }))}
              timeInvalid={timeInvalid}
              notice={timeChanged ? text.timeChanged : undefined}
              blockReason={modelBlock}
              model={
                <>
                  <ModelPicker
                    state={models}
                    current={chosen}
                    disabled={pending}
                    fallbackLabel={savedModel?.label ?? (chat.conversationId ? text.model.inherited : undefined)}
                    configureHref={
                      identity.operations.includes('providers:manage')
                        ? route(profile, 'integrations', { tab: 'agent-models' })
                        : undefined
                    }
                    onSelect={model =>
                      setChat(current => ({
                        ...current,
                        model: { ref: model.ref, label: model.label },
                        reasoningEffort:
                          current.reasoningEffort && model.reasoning?.levels.includes(current.reasoningEffort)
                            ? current.reasoningEffort
                            : undefined,
                      }))
                    }
                    onRetry={modelsLoad.retry}
                  />
                  {!!reasoning?.levels.length && (
                    <ReasoningPicker
                      options={reasoning}
                      value={effort}
                      disabled={pending}
                      onSelect={reasoningEffort =>
                        setChat(current => ({ ...current, model: current.model ?? nextModel, reasoningEffort }))
                      }
                    />
                  )}
                </>
              }
              inputRef={inputRef}
            />
            {!turns.length && !!examples?.length && models.status !== 'refused' && (
              <div className="assistant-examples" aria-label={text.examplesLabel}>
                {examples.map(example => (
                  <Button
                    key={example.question}
                    small
                    variant="outlined"
                    icon="search"
                    title={example.question}
                    onClick={() => {
                      changeDraft(example.question);
                      inputRef.current?.focus();
                    }}
                  >
                    {example.label}
                  </Button>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>
      {openTurn?.reply &&
        (open?.view === 'replay' ? (
          <ReplayPanel
            ref={panelRef}
            turn={openTurn}
            number={openIndex + 1}
            call={open.call}
            onEvidence={refs => setOpen({ turnId: openTurn.id, refs })}
            onClose={closeEvidence}
          />
        ) : (
          <EvidencePanel
            ref={panelRef}
            turn={openTurn}
            number={openIndex + 1}
            refs={open?.refs}
            onReplay={
              openTurn.reply.receiptId ? call => setOpen({ turnId: openTurn.id, view: 'replay', call }) : undefined
            }
            onClose={closeEvidence}
          />
        ))}
    </div>
  );
}
