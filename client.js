/**
 * plan-approval-model — Client half.
 *
 * Injects a model + reasoning-effort picker into the plan-review approval card
 * (`conversation.plan-review.actions`).
 *
 * Timing rationale: DSH locks the model for a step at the step's pre-step. When
 * an approval settles, the plan projection flips active->inactive in that very
 * pre-step, so reacting to the flip is too late (the request may already carry
 * the old model). Therefore the primary switch happens at PICK time: the card
 * is open while exit_plan_mode's tool call awaits the answer, the current
 * request is already locked, and the next step has not started yet. Switching
 * through the shared model directory then guarantees the implementation step
 * reads the chosen model.
 *
 * A deferred, no-op-guarded commit on approval is kept as a fallback.
 * No Host-side logic; exit_plan_mode / tools/result are untouched.
 */
window.__ModuleLoader__.load({
  id: 'plan-approval-model',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = React;

    const NS = 'plan-approval-model';

    // Deferred picks keyed by requestKey (`question:<sessionId>:<callId>`),
    // unique per approval card. Used only as the approval-time fallback.
    const pendingByRequest = new Map();

    const ZH = {
      'label': '执行模型',
      'model.label': '模型',
      'effort.label': '思维强度',
      'effort.default': '默认',
      'hint.idle': '选定后立即切换；点“同意执行”即以此模型实施。不选则保持现状。',
      'hint.loading': '模型目录加载中…',
      'hint.unavailable': '模型目录不可用，无法选择',
      'hint.noSession': '未绑定会话，无法选择模型',
      'hint.switching': '正在切换模型…',
      'error.switch': '切换失败：{message}',
      'aria.model': '选择审批通过后的执行模型',
      'aria.effort': '选择执行模型的思维强度',
      'aria.pick': '选择执行模型与思维强度',
      'current.prefix': '当前：',
    };
    const EN = {
      'label': 'Execution model',
      'model.label': 'Model',
      'effort.label': 'Reasoning',
      'effort.default': 'Default',
      'hint.idle': 'Switching happens as soon as you pick; Approve implements with it. No pick keeps the current model.',
      'hint.loading': 'Loading model catalog…',
      'hint.unavailable': 'Model catalog unavailable',
      'hint.noSession': 'No session bound; cannot select a model',
      'hint.switching': 'Switching model…',
      'error.switch': 'Switch failed: {message}',
      'aria.model': 'Execution model after approval',
      'aria.effort': 'Reasoning effort for the execution model',
      'aria.pick': 'Execution model and reasoning effort',
      'current.prefix': 'Current: ',
    };
    const TABLES = { zh: ZH, en: EN };

    function translate(t, key, variables) {
      let text;
      if (typeof t === 'function') {
        try { text = t(key, variables); } catch (_error) { text = undefined; }
      }
      if (typeof text !== 'string' || text === '' || text === key) {
        text = ZH[key] || EN[key] || key;
      }
      if (variables) {
        for (const [name, value] of Object.entries(variables)) {
          text = text.split('{' + name + '}').join(String(value));
        }
      }
      return text;
    }

    function errorMessage(error) {
      return error instanceof Error ? error.message : String(error);
    }

    function keyOf(selection) {
      if (!selection) return '';
      return String(selection.provider) + '/' + String(selection.model);
    }

    function lookupSelection(state, route) {
      if (!state || !Array.isArray(state.groups)) return undefined;
      const slash = route.indexOf('/');
      if (slash < 0) return undefined;
      const provider = route.slice(0, slash);
      const model = route.slice(slash + 1);
      for (const group of state.groups) {
        if (group.id !== provider) continue;
        for (const m of group.models || []) {
          if (m.id === model) return { provider, model };
        }
      }
      return undefined;
    }

    function buildSelection(state, route, effort) {
      const base = lookupSelection(state, route);
      if (!base) return undefined;
      const selection = { provider: base.provider, model: base.model };
      if (effort !== '') selection.reasoningEffort = effort;
      return selection;
    }

    /** Full catalog model record (with reasoning metadata) for one route. */
    function lookupModelMeta(state, route) {
      if (!state || !Array.isArray(state.groups)) return undefined;
      const slash = route.indexOf('/');
      if (slash < 0) return undefined;
      const provider = route.slice(0, slash);
      const model = route.slice(slash + 1);
      for (const group of state.groups) {
        if (group.id !== provider) continue;
        for (const m of group.models || []) {
          if (m.id === model) return m;
        }
      }
      return undefined;
    }

    function sameTarget(state, target) {
      if (!state || !state.current) return false;
      if (keyOf(state.current) !== keyOf(target)) return false;
      const currentEffort = state.current.reasoningEffort;
      if (currentEffort === target.reasoningEffort) return true;
      const base = lookupSelection(state, keyOf(target));
      const def = base && base.model.reasoning ? base.model.reasoning.defaultEffort : undefined;
      return (!currentEffort || currentEffort === def) && target.reasoningEffort === def;
    }

    function usePlanActive(useProjection) {
      let plan;
      try { plan = useProjection('plan'); } catch (_error) { plan = undefined; }
      if (!plan || typeof plan !== 'object') return undefined;
      return Boolean(plan.active);
    }

    function ApprovalModelPicker(props) {
      const { sessionId, requestKey, useProjection, t } = props;
      const models = props.models; // { directoryFor(sessionId), available(sessionId) }

      const directory = useMemo(() => {
        if (!models || !sessionId) return undefined;
        try { return models.directoryFor(sessionId); } catch (_error) { return undefined; }
      }, [models, sessionId]);

      const state = useSyncExternalStore(
        directory ? (fn) => directory.store.subscribe(fn) : () => () => {},
        directory ? () => directory.store.getSnapshot() : () => null,
      );

      const planActive = usePlanActive(useProjection);
      const currentRoute = state && state.current ? keyOf(state.current) : '';
      const [pickedRoute, setPickedRoute] = useState(currentRoute);
      const [pickedEffort, setPickedEffort] = useState('');
      const [error, setError] = useState(null);
      const [switching, setSwitching] = useState(false);
      const wasActive = useRef(planActive);
      const settled = useRef(false);
      const skipFallback = useRef(false);

      // The shared catalog is loaded lazily by the official model selector
      // when its menu opens; this card has no menu, so trigger the load once on
      // mount. The resolver deduplicates loads across every consumer.
      useEffect(() => {
        if (!directory) return;
        Promise.resolve(directory.load()).catch(() => { /* surfaced on the store */ });
      }, [directory]);

      // NOTE: the session's current model is shown as the select's default at
      // render time (see displayRoute/displayEffort below). We deliberately do
      // NOT copy it into pickedRoute here: only a real user pick populates
      // pickedRoute, which is what the commit effect gates on. This keeps the
      // default display side-effect free.

      // PRIMARY: commit every pick immediately through the shared directory.
      // The approval card's tool call is already in flight and its request
      // header locked; the implementation step has not begun. A change here
      // therefore lands before the next pre-step reads the model.
      useEffect(() => {
        if (!directory || pickedRoute === '') return;
        const target = buildSelection(state, pickedRoute, pickedEffort);
        if (!target) return;
        if (sameTarget(state, target)) { skipFallback.current = true; return; }

        pendingByRequest.set(requestKey, target);
        let cancelled = false;
        setSwitching(true);
        Promise.resolve(directory.select(target))
          .then((result) => {
            if (cancelled) return;
            if (result && result.ok === false) {
              const message = result.error && result.error.message ? result.error.message : 'unknown';
              setError(translate(t, 'error.switch', { message }));
            } else {
              setError(null);
              skipFallback.current = true;
            }
          })
          .catch((failure) => {
            if (!cancelled) setError(translate(t, 'error.switch', { message: errorMessage(failure) }));
          })
          .finally(() => { if (!cancelled) setSwitching(false); });

        return () => { cancelled = true; };
      // `state` is intentionally excluded: it changes on every directory event
      // and would re-run the commit. Picks drive the commit, not snapshots.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [directory, pickedRoute, pickedEffort, requestKey, t]);

      // FALLBACK: if the pick-time commit never landed (e.g. transient failure),
      // try once more on approval. No-op guarded so a successful primary switch
      // does nothing here.
      useEffect(() => {
        const prev = wasActive.current;
        wasActive.current = planActive;
        if (prev !== true || planActive !== false || settled.current) return;
        settled.current = true;
        const target = pendingByRequest.get(requestKey);
        pendingByRequest.delete(requestKey);
        if (!target || !directory || skipFallback.current) return;
        if (sameTarget(directory.store.getSnapshot(), target)) return;
        Promise.resolve(directory.select(target)).catch(() => { /* primary surfaced the error */ });
      }, [planActive, requestKey, directory]);

      // Drop a stale deferred pick when the card closes without approval.
      useEffect(() => () => { pendingByRequest.delete(requestKey); }, [requestKey]);

      const groups = state && Array.isArray(state.groups) ? state.groups : [];

      let hint = translate(t, 'hint.idle');
      if (!sessionId) hint = translate(t, 'hint.noSession');
      else if (!directory) hint = translate(t, 'hint.unavailable');
      else if (state && (state.status === 'loading' || state.status === 'idle')) hint = translate(t, 'hint.loading');
      else if (state && state.status === 'error') hint = translate(t, 'hint.unavailable');
      if (switching) hint = translate(t, 'hint.switching');

      // ONE compact select: provider groups (optgroup) hold a row per
      // model x effort combination. The value encodes all three parts so a
      // single pick carries the complete selection.
      const groupsView = groups.map((group) => {
        const rows = [];
        for (const model of group.models || []) {
          const route = group.id + '/' + model.id;
          const reasoning = model.reasoning;
          const efforts = reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : [];
          if (efforts.length === 0) {
            rows.push({
              value: route + '#',
              label: model.name || model.id,
            });
            continue;
          }
          const def = reasoning && reasoning.defaultEffort ? reasoning.defaultEffort : '';
          for (const effort of efforts) {
            const effortId = effort.id;
            const suffix = effort.name || effortId;
            const isDefault = effortId === def || effortId === '';
            rows.push({
              value: route + '#' + effortId,
              label: (model.name || model.id) + ' · ' + suffix + (isDefault ? '' : ''),
            });
          }
        }
        return { id: group.id, label: group.name || group.id, rows };
      });

      // Resolve an effort id to its human-friendly catalog name.
      function effortName(meta, id) {
        if (!id) return '';
        if (meta && meta.reasoning && Array.isArray(meta.reasoning.efforts)) {
          const found = meta.reasoning.efforts.find(e => e.id === id || e.name === id);
          if (found) return found.name || found.id;
        }
        return id;
      }

      // Render-time derivation: while the user has not picked anything, the
      // select shows the session's CURRENT model + effective effort directly.
      // The host resolves state.current to `projected.next ?? catalog.default`,
      // so it is the authoritative "currently in use" selection.
      const displayRoute = pickedRoute === '' ? currentRoute : pickedRoute;
      let displayEffort = pickedEffort;
      if (pickedRoute === '') {
        const current = state && state.current;
        const declared = current && current.reasoningEffort ? current.reasoningEffort : '';
        if (declared !== '') {
          displayEffort = declared;
        } else {
          const meta = lookupModelMeta(state, currentRoute);
          let def = meta && meta.reasoning && meta.reasoning.defaultEffort
            ? meta.reasoning.defaultEffort
            : '';
          // The host keeps the effective effort's display name in
          // `retainedEffort`. If no id was declared, recover the id by matching
          // that name against the catalog so the strength is not lost.
          if (def === '' && state && state.retainedEffort && meta && meta.reasoning && Array.isArray(meta.reasoning.efforts)) {
            const byName = meta.reasoning.efforts.find(e => (e.name || e.id) === state.retainedEffort || e.id === state.retainedEffort);
            if (byName) def = byName.id;
          }
          displayEffort = def;
        }
      }
      let selectValue = displayRoute === '' ? '' : displayRoute + '#' + displayEffort;

      // A controlled <select> whose value matches no option renders the first
      // option (our "—" placeholder). The catalog's effort ids may differ from
      // the projection's, or the current model may be absent from the groups,
      // so guarantee a matching option. If none exists, synthesize one that
      // shows the real current model name instead of a bare dash.
      const allValues = new Set();
      for (const group of groupsView) for (const row of group.rows) allValues.add(row.value);
      let syntheticCurrent = null;
      if (selectValue !== '' && !allValues.has(selectValue)) {
        const meta = lookupModelMeta(state, displayRoute);
        const modelLabel = meta && (meta.name || meta.id)
          ? (meta.name || meta.id)
          : displayRoute.slice(displayRoute.indexOf('/') + 1) || displayRoute;
        // Prefer the host's retained effort caption (human name), then the
        // catalog's name for the effort id, then the raw id as a last resort.
        const retained = state && state.retainedEffort ? state.retainedEffort : '';
        const name = retained || effortName(meta, displayEffort);
        const label = translate(t, 'current.prefix') + modelLabel + (name ? ' · ' + name : '');
        syntheticCurrent = { value: selectValue, label };
      }

      const compactSelectStyle = {
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '0.5px solid var(--dsw-alias-border-l3)',
        borderRadius: 'var(--dsw-radius-sm)',
        padding: '2px 4px',
        fontSize: '12px',
        lineHeight: '18px',
        maxWidth: '150px',
        minWidth: '0',
        flexShrink: 0,
      };

      return h('div', {
        'data-plan-approval-model': '1',
        title: hint,
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '4px',
          minWidth: '0',
          flexShrink: 0,
          whiteSpace: 'nowrap',
        },
      }, [
        h('select', {
          key: 'pick',
          'aria-label': translate(t, 'aria.pick'),
          title: hint,
          style: compactSelectStyle,
          value: selectValue,
          disabled: !directory || switching || groupsView.length === 0,
          onChange: (event) => {
            const raw = event.target.value;
            if (raw === '') { setPickedRoute(''); setPickedEffort(''); setError(null); return; }
            const hash = raw.lastIndexOf('#');
            const route = hash < 0 ? raw : raw.slice(0, hash);
            const effort = hash < 0 ? '' : raw.slice(hash + 1);
            setPickedRoute(route);
            setPickedEffort(effort);
            setError(null);
          },
        }, [
          h('option', { key: 'placeholder', value: '' }, '—'),
          ...(syntheticCurrent
            ? [h('option', { key: 'current', value: syntheticCurrent.value }, syntheticCurrent.label)]
            : []),
          ...groupsView.map(group => h('optgroup', { key: group.id, label: group.label },
            group.rows.map(row => h('option', { key: row.value, value: row.value }, row.label))
          )),
        ]),
        error ? h('span', {
          key: 'error', role: 'status', 'aria-label': error,
          style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', fontWeight: 700 },
        }, '⚠') : null,
      ]);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'plan-approval-model: dictionaries');

        // Resolve optional services LAZILY, inside the slot's inject callback
        // (runs when a card mounts, long after every plugin has booted).
        // Reading them here in apply() could capture `undefined` if the
        // model-selection plugin has not registered its resolver yet.
        ctx.slots.inject('conversation.plan-review.actions', () => ctx.slots.register({
          name: 'conversation.plan-review.actions',
          id: 'plan-approval-model-picker',
          order: 50,
          locale: NS,
          inject: () => {
            const models = ctx.get('modelDirectories');
            const sessions = ctx.get('sessions');
            return {
              models: models ? {
                directoryFor: (sessionId) => models.directoryFor(sessionId),
                available: (sessionId) => !sessions || sessions.subagentAddress(sessionId) === undefined,
              } : undefined,
            };
          },
        }, ApprovalModelPicker));
      },
      __test: { keyOf, lookupSelection, buildSelection, sameTarget, pendingByRequest, ZH, EN },
    };
  },
});
