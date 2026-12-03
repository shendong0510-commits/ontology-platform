import { Button } from '@blueprintjs/core';
import { BindingStatus } from '@/areas/data/BindingReports';
import { ErrorView, Heading, Status } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { memberships, orderedGroups } from '@/lib/model/explorerModel';
import { project } from '@/lib/model/model';
import { recentResources } from '@/lib/state/recentResources';
import { navigate, route } from '@/lib/state/router';
import { TypeMark } from '@/kit/TypeMark';
import { typeColor } from '@/lib/model/typeColor';
import { catalogText, homeText as text, kinds } from '@/lib/text/uiText';
import '@/app/home.css';

const usable = new Set(['healthy', 'empty']);

/** 概览：空档案给出搭建顺序，有内容后显示待处理、未发布改动和最近编辑。 */
export function Home() {
  const {
    profile,
    version,
    changesets,
    workError,
    refresh,
    diagnostics,
    resources,
    selectedDraft,
    identity,
    openSave,
  } = useWorkspace();
  const all = project(resources ?? [], selectedDraft);
  const open = changesets?.filter(cs => !['merged', 'closed'].includes(cs.state)) ?? [];
  const objectTypes = all.filter(doc => doc.kind === 'objectType');
  const links = all.filter(doc => doc.kind === 'linkType');
  const groups = orderedGroups(all);
  const stateOf = (rid: string) => diagnostics?.types.find(type => type.rid === rid)?.state ?? 'unbound';
  const bound = objectTypes.filter(type => usable.has(stateOf(type.rid))).length;
  const problems = objectTypes
    .concat(links)
    .filter(doc => !usable.has(stateOf(doc.rid)) && stateOf(doc.rid) !== 'unbound');
  const recent = recentResources(profile)
    .flatMap(entry => all.find(doc => doc.rid === entry.rid) ?? [])
    .slice(0, 8);
  const editable = identity.operations.includes('models:propose');
  const steps = [
    {
      title: text.stepTypes,
      detail: text.stepTypesDetail,
      done: objectTypes.length > 0,
      actions: editable
        ? [
            {
              label: catalogText.create('对象类型'),
              href: route(profile, 'catalog', { kind: 'objectType', new: 'objectType', step: '0' }),
            },
            { label: text.importYaml, href: route(profile, 'catalog', { exchange: 'import', importSource: 'file' }) },
          ]
        : [],
    },
    {
      title: text.stepLinks,
      detail: text.stepLinksDetail,
      done: links.length > 0,
      actions:
        editable && objectTypes.length > 1
          ? [
              {
                label: catalogText.create('链接类型'),
                href: route(profile, 'catalog', { kind: 'linkType', new: 'linkType', step: '0' }),
              },
            ]
          : [],
    },
    {
      title: text.stepPublish,
      detail: open.length && version > 0 ? text.stepPublishAgain(open.length) : text.stepPublishDetail,
      done: version > 0 && !open.length,
      actions: selectedDraft?.operations.length
        ? [{ label: text.save, href: '', save: true }]
        : open.length
          ? [{ label: text.review, href: route(profile, 'reviews', selectedDraft ? { id: selectedDraft.id } : {}) }]
          : [],
    },
    {
      title: text.stepData,
      detail: text.stepDataDetail,
      done: bound > 0,
      actions: version > 0 ? [{ label: text.bind, href: route(profile, 'bindings') }] : [],
    },
    {
      title: text.stepUse,
      detail: text.stepUseDetail,
      done: false,
      actions:
        bound > 0
          ? [
              { label: text.browse, href: route(profile, 'objects') },
              { label: text.connect, href: route(profile, 'integrations') },
            ]
          : [],
    },
  ];
  const next = steps.findIndex(step => !step.done);
  const building = bound === 0;
  return (
    <div className="home">
      <Heading
        title={text.title}
        actions={
          <Button icon="refresh" variant="minimal" onClick={refresh}>
            {text.refresh}
          </Button>
        }
      />
      {workError && <ErrorView error={workError} retry={refresh} />}
      {building && (
        <ol className="home-steps" aria-label={text.steps}>
          {steps.map((step, index) => (
            <li key={step.title} className={step.done ? 'is-done' : undefined}>
              <span className="home-step-mark" aria-hidden="true">
                {step.done ? '✓' : index + 1}
              </span>
              <div>
                <strong>{step.title}</strong>
                <small>{step.detail}</small>
              </div>
              <div>
                {step.actions.map((action, order) => (
                  <Button
                    key={action.label}
                    intent={index === next && order === 0 ? 'primary' : 'none'}
                    variant={index === next ? undefined : 'minimal'}
                    onClick={() => ('save' in action ? openSave('save') : navigate(action.href))}
                  >
                    {action.label}
                  </Button>
                ))}
              </div>
            </li>
          ))}
        </ol>
      )}
      <div className="home-columns">
        {(!building || problems.length > 0) && (
          <section className="home-block">
            <h2>
              {text.problems}
              <span>{problems.length || ''}</span>
            </h2>
            {problems.length ? (
              <ul className="home-list">
                {problems.slice(0, 8).map(doc => (
                  <li key={doc.rid}>
                    <TypeMark kind={doc.kind} icon={doc.icon} color={typeColor(doc.apiName, all)} />
                    <a href={route(profile, 'bindings', { target: doc.apiName, panel: 'checks' })}>
                      {resourceLabel(doc)}
                    </a>
                    <BindingStatus value={stateOf(doc.rid)} />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="home-empty">{text.noProblems}</p>
            )}
          </section>
        )}
        {open.length > 0 && (
          <section className="home-block">
            <h2>
              {text.pending}
              <span>{open.length}</span>
            </h2>
            <ul className="home-list">
              {open.slice(0, 8).map(cs => (
                <li key={cs.id}>
                  <a href={route(profile, 'reviews', { id: cs.id })}>{cs.summary}</a>
                  <Status value={cs.state} />
                </li>
              ))}
            </ul>
          </section>
        )}
        {recent.length > 0 && (
          <section className="home-block">
            <h2>{text.recent}</h2>
            <ul className="home-list">
              {recent.map(doc => (
                <li key={doc.rid}>
                  <TypeMark
                    kind={doc.kind}
                    icon={doc.icon}
                    color={doc.kind === 'objectType' ? typeColor(doc.apiName, all) : undefined}
                  />
                  <a href={route(profile, 'catalog', { kind: doc.kind, rid: doc.rid })}>{resourceLabel(doc)}</a>
                  <span>{kinds.find(kind => kind.id === doc.kind)?.label}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {groups.length > 0 && (
          <section className="home-block">
            <h2>
              {text.groups}
              <span>{groups.length}</span>
            </h2>
            <ul className="home-list">
              {groups.map(group => {
                const members = objectTypes.filter(type =>
                  memberships(type.apiName, all).some(item => item.rid === group.rid),
                );
                return (
                  <li key={group.rid}>
                    <TypeMark kind="typeGroup" color={members[0] ? typeColor(members[0].apiName, all) : undefined} />
                    <a href={route(profile, 'catalog', { kind: 'objectType', group: group.apiName })}>
                      {resourceLabel(group)}
                    </a>
                    <span>
                      {text.groupSummary(members.length, members.filter(type => usable.has(stateOf(type.rid))).length)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
