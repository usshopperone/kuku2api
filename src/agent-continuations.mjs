import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { assistantHistory } from './agent.mjs';
import { stableToolDefinitions } from './tool-definitions.mjs';

const prefix = 'call_kuku_native_';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isInstruction = message => message.role === 'system' || message.role === 'developer';
// JSON object key order is not meaningful, but some clients re-encode tool-call
// arguments before echoing them back. Canonicalise argument objects so the same
// call keeps the same digest no matter which client serialised it.
const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
};
const canonicalArguments = value => {
  if (typeof value !== 'string') return value;
  try { return JSON.stringify(canonical(JSON.parse(value))); } catch { return value; }
};
const canonicalMessages = messages => messages.map(message => {
  if (!Array.isArray(message?.tool_calls)) return message;
  return { ...message, tool_calls: message.tool_calls.map(call =>
    call?.function && typeof call.function.arguments === 'string'
      ? { ...call, function: { ...call.function, arguments: canonicalArguments(call.function.arguments) } }
      : call) };
});
const historyDigest = messages => digest(canonicalMessages(messages.filter(m => !isInstruction(m))));
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); promise.catch(() => {}); return { promise, resolve, reject }; };
export const continuationError = message => Object.assign(new Error(message), { status: 409, code: 'agent_continuation_unavailable', retryUnsafe: true });
function tail(agent) {
  let start = agent.messages.length;
  while (start && agent.messages[start - 1].role === 'tool') start--;
  return { start, results: agent.messages.slice(start) };
}
const config = ({ agent, model, think_mode }) => digest({ tools: stableToolDefinitions(agent.tools), choice: agent.choice,
  parallel: agent.parallel, instructions: agent.instructions, caller_instructions: agent.messages.filter(isInstruction), model: model.model_name, think_mode });
const dumpHistory = agent => {
  try { if (existsSync('/tmp/kuku-dump')) console.error(`agent history dump: total=${agent.messages.length} head=${JSON.stringify(agent.messages.slice(0, 3)).slice(0, 1800)}`); } catch {}
};

// Live connections cannot survive a process restart. Reserved call IDs fail closed
// when their owner disappears instead of silently replaying a possibly active task.
// Only a turn that already ended with an error is recoverable for a short while: the
// caller's retry carries the complete answered history, so it can continue as a
// fresh turn instead of being rejected until the user starts a new conversation.
export class AgentContinuations {
  constructor({ enabled = false, idleMs = 300_000, maxMs = 30 * 60_000, maxSessions = 32, recoveryMs = 30 * 60_000 } = {}) {
    this.enabled = enabled; this.idleMs = idleMs; this.maxMs = maxMs; this.maxSessions = maxSessions; this.recoveryMs = recoveryMs;
    this.calls = new Map(); this.sessions = new Set(); this.stopped = false; this.failed = new Map();
  }
  rememberFailure(ids) {
    if (!ids.length) return;
    const now = Date.now();
    for (const id of this.failed.keys()) if (now - this.failed.get(id) > this.recoveryMs) this.failed.delete(id);
    for (const id of ids) this.failed.set(id, now);
  }
  lookup(agent, scope) {
    if (!agent) return null;
    const ids = tail(agent).results.map(r => r.tool_call_id).filter(id => id.startsWith(prefix));
    if (!ids.length) return null;
    const state = this.calls.get(ids[0]);
    if (!state) {
      const now = Date.now();
      const recoverable = ids.every(id => this.failed.has(id) && now - this.failed.get(id) <= this.recoveryMs);
      console.error(`agent continuation lookup miss: known=false caller_match=false ids=${ids.length} matched=0 recoverable=${recoverable}`);
      // The original turn already ended with an error (or the process restarted).
      // Nothing is left to resume, so fall through to a fresh turn over the full history.
      if (recoverable) return null;
      throw continuationError('Native tool continuation expired or belongs to another caller; start a new conversation');
    }
    if (state.scope !== scope || ids.some(id => this.calls.get(id) !== state)) {
      console.error(`agent continuation lookup miss: known=true caller_match=${state.scope === scope} ids=${ids.length} matched=${ids.filter(id => this.calls.get(id) === state).length}`);
      throw continuationError('Native tool continuation expired or belongs to another caller; start a new conversation');
    }
    return state;
  }
  async run(options, start) {
    const { agent, scope, account, signal } = options;
    dumpHistory(agent);
    const state = this.lookup(agent, scope);
    if (state) {
      const { start: boundary, results } = tail(agent);
      const busy = state.busy;
      const accountMismatch = account.id !== state.account.id || account.upstream_user_id !== state.account.upstream_user_id;
      let credentialsMismatch = true;
      try { credentialsMismatch = digest([account.client.bduss, account.client.stoken]) !== state.credentials; } catch { credentialsMismatch = true; }
      const currentHistory = historyDigest(agent.messages.slice(0, boundary));
      const historyMismatch = currentHistory !== state.history;
      const countMismatch = results.length !== state.ids.length;
      const unknownIds = results.filter(r => !state.ids.includes(r.tool_call_id)).map(r => r.tool_call_id);
      const badContent = results.filter(r => typeof r.content !== 'string' && !Array.isArray(r.content)).map(r => r.tool_call_id);
      if (busy || accountMismatch || credentialsMismatch || historyMismatch || countMismatch || unknownIds.length || badContent.length) {
        const reasons = [busy && 'busy', accountMismatch && 'account', credentialsMismatch && 'credentials', historyMismatch && 'history',
          countMismatch && 'result_count', unknownIds.length && 'result_ids', badContent.length && 'result_content'].filter(Boolean).join(',');
        console.error(`agent continuation rejected: reasons=${reasons} messages=${agent.messages.length} boundary=${boundary}`
          + ` expected_results=${state.ids.length} got_results=${results.length}`
          + ` expected_ids=${state.ids.join('|')} got_ids=${results.map(r => r.tool_call_id).join('|')}`
          + ` unknown_ids=${unknownIds.join('|')} history=${currentHistory.slice(0, 16)} state_history=${String(state.history).slice(0, 16)}`);
        if (historyMismatch) {
          const currentJson = JSON.stringify(canonicalMessages(agent.messages.slice(0, boundary).filter(m => !isInstruction(m))));
          let firstDiff = -1;
          try {
            const stored = JSON.parse(state.historyJson || '[]');
            const current = JSON.parse(currentJson);
            firstDiff = current.findIndex((m, i) => JSON.stringify(m) !== JSON.stringify(stored[i]));
            if (firstDiff < 0 && current.length !== stored.length) firstDiff = Math.min(current.length, stored.length);
          } catch { firstDiff = -2; }
          console.error(`agent continuation history diff: first_diff=${firstDiff} current_len=${currentJson.length} stored_len=${String(state.historyJson).length}`
            + `\n  current=${currentJson.slice(0, 1200)}\n  stored=${String(state.historyJson).slice(0, 1200)}`);
        }
        throw continuationError('Native continuation requires the original account, history and all tool results');
      }
      if (signal?.aborted) throw continuationError('Native continuation request was cancelled');
      state.busy = true; clearTimeout(state.timer);
      state.detach(); state.output = deferred(); state.watch(signal);
      if (config(options) !== state.config || results.some(r => typeof r.content !== 'string')) {
        // Valid results with new tools/settings or images cannot be injected into
        // a model already using the old definitions. Close that turn first; only
        // a confirmed close permits a new turn with the complete answered history.
        state.resume.resolve({ ...options, retire: true });
        const retired = await state.output.promise;
        if (retired?.native_retired !== true) {
          console.error(`agent continuation retire failed: retired=${JSON.stringify(retired ?? null).slice(0, 200)}`);
          throw continuationError('Native turn did not confirm retirement');
        }
        await state.task;
        return this.startNew(options, start);
      }
      const callbacks = state.ids.map(id => ({ content: [{ type: 'text', text: results.find(r => r.tool_call_id === id).content }], isError: false }));
      state.resume.resolve({ ...options, results: callbacks });
      return state.output.promise;
    }
    return this.startNew(options, start);
  }
  async startNew(options, start) {
    const { agent, scope, account, signal } = options;
    dumpHistory(agent);
    // Only auto choice can safely stay in one model turn across multiple API calls.
    if (this.stopped) throw continuationError('Server is shutting down');
    if (!this.enabled || agent.choice !== 'auto' || !agent.tools.length
        || agent.messages.some(m => typeof m.content !== 'string') || this.sessions.size >= this.maxSessions) return start(null);
    const current = { account: { ...account }, credentials: digest([account.client.bduss, account.client.stoken]), scope, config: config(options), ids: [], busy: true, output: deferred(),
      abort: new AbortController(), detach() {}, watch: requestSignal => {
        const cancel = () => current.abort.abort(continuationError('Native continuation request was cancelled'));
        if (requestSignal?.aborted) cancel(); else requestSignal?.addEventListener('abort', cancel, { once: true });
        current.detach = () => requestSignal?.removeEventListener('abort', cancel);
      } };
    this.sessions.add(current); current.watch(signal);
    const bridge = { signal: current.abort.signal, maxMs: this.maxMs, exchange: async (turn, context) => {
      if (current.abort.signal.aborted) throw current.abort.signal.reason;
      for (const id of current.ids) this.calls.delete(id);
      turn.tool_calls = turn.tool_calls.map(call => ({ ...call, id: prefix + randomUUID().replaceAll('-', '') }));
      current.ids = turn.tool_calls.map(call => call.id);
      const historyMessages = [...context.agent.messages, assistantHistory(turn)].filter(m => !isInstruction(m));
      current.history = historyDigest(historyMessages);
      current.historyJson = JSON.stringify(canonicalMessages(historyMessages)).slice(0, 6000);
      current.resume = deferred(); current.busy = false; current.detach();
      for (const id of current.ids) this.calls.set(id, current);
      current.timer = setTimeout(() => current.abort.abort(continuationError('Native tool continuation timed out')), this.idleMs);
      current.timer.unref?.();
      current.output.resolve(turn);
      const cancel = () => current.resume.reject(current.abort.signal.reason);
      current.abort.signal.addEventListener('abort', cancel, { once: true });
      try { return await current.resume.promise; }
      finally { current.abort.signal.removeEventListener('abort', cancel); }
    } };
    current.task = Promise.resolve().then(() => start(bridge)).then(value => current.output.resolve(value), error => { current.failed = true; return current.output.reject(error); }).finally(() => {
      current.abort.abort(continuationError('Native turn ended'));
      clearTimeout(current.timer); current.detach();
      if (current.failed) this.rememberFailure(current.ids);
      for (const id of current.ids) this.calls.delete(id);
      this.sessions.delete(current);
    });
    return current.output.promise;
  }
  async close() {
    this.stopped = true;
    const states = [...this.sessions];
    for (const state of states) state.abort.abort(continuationError('Server is shutting down'));
    await Promise.allSettled(states.map(s => s.task));
  }
  async cancelTurn(turn) {
    const states = new Set((turn?.tool_calls ?? []).map(call => this.calls.get(call.id)).filter(Boolean));
    for (const state of states) state.abort.abort(continuationError('Native handoff could not be saved'));
    await Promise.allSettled([...states].map(s => s.task));
  }
}
