/**
 * plan-approval-model — Client half.
 *
 * Injects a model + reasoning-effort picker into the plan-review approval card
 * (`conversation.plan-review.actions`).
 *
 * The picker records the chosen target through this plugin's Host RPC channel
 * for the exact review card. No model switch happens at pick time. When the
 * user approves the plan, the Host half switches the session model before the
 * approval answer returns to `exit_plan_mode`; DSH then delivers its ordinary
 * execution tool result and `plan:status` update to the new model.
 */
window.__ModuleLoader__.load({
  id: 'plan-approval-model',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = React

    const NS = 'plan-approval-model'
    const CHANNEL = '/plan-approval-model'

    const ZH = {
      'label': '执行模型',
      'model.label': '模型',
      'effort.label': '思维强度',
      'effort.default': '默认',
      'hint.idle': '选定后点“同意执行”时切换并按该模型实施；点“继续规划”不会切换。不选则保持现状。',
      'hint.loading': '模型目录加载中…',
      'hint.unavailable': '模型目录不可用，无法选择',
      'hint.noSession': '未绑定会话，无法选择模型',
      'hint.noConnection': '审批通道不可用，无法记录执行模型',
      'hint.noCallId': '审批卡缺少调用标识，无法切换执行模型',
      'hint.switching': '正在保存执行模型…',
      'error.switch': '设置执行模型失败：{message}',
      'error.invalid': '所选模型不可用',
      'error.response': '审批通道返回无效响应',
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
      'hint.idle': 'Pick a model here; it switches when you approve and implements with it. Keep planning does not switch. No pick keeps the current model.',
      'hint.loading': 'Loading model catalog…',
      'hint.unavailable': 'Model catalog unavailable',
      'hint.noSession': 'No session bound; cannot select a model',
      'hint.noConnection': 'Approval channel unavailable; cannot record an execution model',
      'hint.noCallId': 'Approval card has no call identity; cannot switch the execution model',
      'hint.switching': 'Saving execution model…',
      'error.switch': 'Failed to set the execution model: {message}',
      'error.invalid': 'The selected model is unavailable',
      'error.response': 'The approval channel returned an invalid response',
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

    /**
     * Resolve the review call identity from the slot's review prop, or from
     * `question:<sessionId>:<callId>` when only the request key is supplied.
     */
    function resolveCallId(review, requestKey, sessionId) {
      if (review && typeof review.callId === 'string' && review.callId !== '') return review.callId;
      if (typeof requestKey === 'string' && typeof sessionId === 'string' && sessionId !== '') {
        const prefix = 'question:' + sessionId + ':';
        if (requestKey.startsWith(prefix)) {
          const callId = requestKey.slice(prefix.length);
          if (callId !== '') return callId;
        }
      }
      return undefined;
    }

    /** Translate a Connection RPC result into an error message, or null on success. */
    function rpcFailureText(result, t) {
      if (result && result.ok === true) return null;
      if (result && result.ok === false) {
        const error = result.error;
        const message = error && typeof error.message === 'string' && error.message !== ''
          ? error.message
          : translate(t, 'error.response');
        return translate(t, 'error.switch', { message });
      }
      return translate(t, 'error.switch', { message: translate(t, 'error.response') });
    }

    function ApprovalModelPicker(props) {
      const { sessionId, requestKey, review, t } = props;
      const models = props.models; // { directoryFor(sessionId) }
      const connection = props.connection; // { call(endpoint, payload) }

      const directory = useMemo(() => {
        if (!models || !sessionId) return undefined;
        try { return models.directoryFor(sessionId); } catch (_error) { return undefined; }
      }, [models, sessionId]);

      const state = useSyncExternalStore(
        directory ? (fn) => directory.store.subscribe(fn) : () => () => {},
        directory ? () => directory.store.getSnapshot() : () => null,
      );

      const currentRoute = state && state.current ? keyOf(state.current) : '';
      const callId = resolveCallId(review, requestKey, sessionId);
      const canRecord = Boolean(sessionId) && Boolean(callId) && Boolean(connection) && Boolean(directory);

      const [pickedRoute, setPickedRoute] = useState('');
      const [pickedEffort, setPickedEffort] = useState('');
      const [error, setError] = useState(null);
      const [saving, setSaving] = useState(false);
      const saveSeq = useRef(0);

      // The shared catalog is loaded lazily by the official model selector
      // when its menu opens; this card has no menu, so trigger the load once on
      // mount. The resolver deduplicates loads across every consumer.
      useEffect(() => {
        if (!directory) return;
        Promise.resolve(directory.load()).catch(() => { /* surfaced on the store */ });
      }, [directory]);

      // A new approval card starts with no recorded choice; invalidate any
      // in-flight save from the previous card.
      useEffect(() => {
        saveSeq.current += 1;
        setPickedRoute('');
        setPickedEffort('');
        setError(null);
        setSaving(false);
      }, [requestKey]);

      // Record the choice for this exact review card. The Host applies it only
      // when the plan is approved; picking (or keeping the placeholder) never
      // switches the session model by itself.
      async function recordChoice(raw) {
        const seq = ++saveSeq.current;
        setError(null);

        if (raw === '') {
          if (!connection || !sessionId || !callId) {
            setPickedRoute('');
            setPickedEffort('');
            return;
          }
          setSaving(true);
          try {
            const result = await connection.call('clear', { sessionId, callId });
            if (seq !== saveSeq.current) return;
            const failure = rpcFailureText(result, t);
            if (failure !== null) { setError(failure); return; }
            setPickedRoute('');
            setPickedEffort('');
          } catch (failure) {
            if (seq !== saveSeq.current) return;
            setError(translate(t, 'error.switch', { message: errorMessage(failure) }));
          } finally {
            if (seq === saveSeq.current) setSaving(false);
          }
          return;
        }

        const hash = raw.lastIndexOf('#');
        const route = hash < 0 ? raw : raw.slice(0, hash);
        const effort = hash < 0 ? '' : raw.slice(hash + 1);
        const target = buildSelection(state, route, effort);
        if (!target || !connection || !sessionId || !callId) {
          setError(translate(t, 'error.switch', {
            message: target ? 'approval channel unavailable' : translate(t, 'error.invalid'),
          }));
          return;
        }

        setSaving(true);
        try {
          const result = await connection.call('set', { sessionId, callId, selection: target });
          if (seq !== saveSeq.current) return;
          const failure = rpcFailureText(result, t);
          if (failure !== null) { setError(failure); return; }
          setPickedRoute(route);
          setPickedEffort(effort);
        } catch (failure) {
          if (seq !== saveSeq.current) return;
          setError(translate(t, 'error.switch', { message: errorMessage(failure) }));
        } finally {
          if (seq === saveSeq.current) setSaving(false);
        }
      }

      const groups = state && Array.isArray(state.groups) ? state.groups : [];

      let hint = translate(t, 'hint.idle');
      if (!sessionId) hint = translate(t, 'hint.noSession');
      else if (!directory) hint = translate(t, 'hint.unavailable');
      else if (!connection) hint = translate(t, 'hint.noConnection');
      else if (!callId) hint = translate(t, 'hint.noCallId');
      else if (state && (state.status === 'loading' || state.status === 'idle')) hint = translate(t, 'hint.loading');
      else if (state && state.status === 'error') hint = translate(t, 'hint.unavailable');
      if (saving) hint = translate(t, 'hint.switching');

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
          disabled: !canRecord || saving || groupsView.length === 0,
          onChange: (event) => { void recordChoice(event.target.value); },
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
          key: 'error', role: 'status', 'aria-label': error, title: error,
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
        ctx.slots.inject('conversation.plan-review.actions', () => ctx.slots.register({
          name: 'conversation.plan-review.actions',
          id: 'plan-approval-model-picker',
          order: 50,
          locale: NS,
          inject: () => {
            const models = ctx.get('modelDirectories');
            const connection = ctx.get('connection');
            return {
              models: models ? {
                directoryFor: (sessionId) => models.directoryFor(sessionId),
              } : undefined,
              connection: connection && connection.rpc && typeof connection.rpc.call === 'function' ? {
                call: (endpoint, payload) => connection.rpc.call(CHANNEL, endpoint, payload),
              } : undefined,
            };
          },
        }, ApprovalModelPicker));
      },
      __test: { keyOf, lookupSelection, buildSelection, resolveCallId, ZH, EN, TABLES },
    };
  },
});
