// lab/openui-lang.js
//
// A teaching parser and evaluator for a subset of OpenUI Lang 1.0
// (openui.com/docs/openui-lang/specification). Written for the /lab/openui demo;
// this is not the @openuidev parser. It covers:
//
//   one statement per line:   name = Expression
//   state:                    $view = "chart"
//   components:               Card([title, chart])      positional arguments
//   literals:                 "text", 12.5, true, false, null, [..], {key: value}
//   references:               forward references allowed, last definition wins
//   expressions:              a ? b : c, + - * /, == != > < >= <=, && || !, member.access
//   functions:                @Count @Sum @Avg @Min @Max @Round
//   actions:                  @ToAssistant @OpenUrl @Set @Reset, Action([...]), custom @Name(...)
//
// Not covered: Query and Mutation (no tools here), @Each/@Filter/@Sort, input bindings.
//
// Loaded by the page as a plain script (attaches to window.OpenUILang) and by Node for tests.
(function (root) {
  'use strict';

  // The component library: the only things a program may draw. Positional arguments map to these
  // names in order, which is why the language needs no property names on the wire.
  const LIBRARY = {
    Stack: ['children', 'direction'],
    Card: ['children'],
    Header: ['title', 'subtitle'],
    TextContent: ['text', 'style'],
    Metric: ['label', 'value', 'delta', 'tone'],
    Table: ['columns', 'rows'],
    BarChart: ['labels', 'values', 'title'],
    Callout: ['tone', 'title', 'text'],
    Tag: ['text', 'tone'],
    List: ['items'],
    Buttons: ['children'],
    Button: ['label', 'action', 'variant'],
  };

  const num = (x) => { const n = typeof x === 'number' ? x : parseFloat(x); return Number.isFinite(n) ? n : 0; };
  const list = (x) => (Array.isArray(x) ? x : []);
  const FUNCTIONS = {
    Count: (a) => list(a).length,
    Sum: (a) => list(a).reduce((n, x) => n + num(x), 0),
    Avg: (a) => (list(a).length ? list(a).reduce((n, x) => n + num(x), 0) / list(a).length : 0),
    Min: (a) => (list(a).length ? Math.min(...list(a).map(num)) : null),
    Max: (a) => (list(a).length ? Math.max(...list(a).map(num)) : null),
    Round: (n, d) => { const f = Math.pow(10, num(d)); return Math.round(num(n) * f) / f; },
  };

  // ---- splitting a (possibly unfinished) stream into statements
  function balanced(s) {
    let depth = 0, str = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (str) { if (c === '\\') i++; else if (c === '"') str = false; continue; }
      if (c === '"') str = true;
      else if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
    }
    return depth <= 0 && !str;
  }
  const STARTS = /^\s*\$?[A-Za-z_]\w*\s*=(?!=)/;
  // Returns the statements that are complete. While streaming, the last line has no newline yet and is held back.
  function split(text, final) {
    const lines = text.split('\n');
    const tail = final ? null : lines.pop();
    const out = []; let buf = null;
    for (const line of lines) {
      if (buf !== null) {
        if (STARTS.test(line)) { out.push(buf); buf = null; }       // an unclosed bracket: give up on it and start again
        else { buf += ' ' + line.trim(); if (balanced(buf)) { out.push(buf); buf = null; } continue; }
      }
      if (!line.trim()) continue;
      if (balanced(line)) out.push(line); else buf = line;
    }
    if (buf !== null && final) out.push(buf);
    return { statements: out, pending: tail === null ? (buf || '') : (buf !== null ? buf + ' ' : '') + tail };
  }

  // ---- tokens
  const PUNCT = ['==', '!=', '>=', '<=', '&&', '||', '(', ')', '[', ']', '{', '}', ',', ':', '?', '.', '+', '-', '*', '/', '>', '<', '!'];
  function tokenize(src) {
    const t = []; let i = 0;
    while (i < src.length) {
      const c = src[i];
      if (/\s/.test(c)) { i++; continue; }
      if (c === '"') {
        let j = i + 1, s = '';
        for (; j < src.length && src[j] !== '"'; j++) {
          if (src[j] === '\\' && j + 1 < src.length) { j++; s += src[j] === 'n' ? '\n' : src[j] === 't' ? '\t' : src[j]; } else s += src[j];
        }
        if (j >= src.length) throw new Error('Unclosed string');
        t.push({ k: 'str', v: s }); i = j + 1; continue;
      }
      const n = /^\d+(\.\d+)?/.exec(src.slice(i));
      if (n) { t.push({ k: 'num', v: parseFloat(n[0]) }); i += n[0].length; continue; }
      const id = /^[@$]?[A-Za-z_]\w*/.exec(src.slice(i));
      if (id) { t.push({ k: 'id', v: id[0] }); i += id[0].length; continue; }
      const p = PUNCT.find((x) => src.startsWith(x, i));
      if (!p) throw new Error('Unexpected character ' + c);
      t.push({ k: 'p', v: p }); i += p.length;
    }
    return t;
  }

  // ---- expressions (recursive descent)
  function parseExpression(src) {
    const t = tokenize(src); let i = 0;
    const peek = (v) => t[i] && t[i].k === 'p' && t[i].v === v;
    const eat = (v) => { if (!peek(v)) throw new Error('Expected ' + v); i++; };
    const args = (close) => {
      const a = [];
      while (!peek(close)) { a.push(ternary()); if (peek(',')) i++; else break; }
      eat(close); return a;
    };
    const binary = (next, ops) => () => {
      let l = next();
      while (t[i] && t[i].k === 'p' && ops.includes(t[i].v)) { const op = t[i++].v; l = { t: 'bin', op, l, r: next() }; }
      return l;
    };
    function primary() {
      const tok = t[i++];
      if (!tok) throw new Error('Unexpected end of statement');
      if (tok.k === 'str' || tok.k === 'num') return { t: 'lit', v: tok.v };
      if (tok.k === 'id') {
        const v = tok.v;
        if (v === 'true' || v === 'false') return { t: 'lit', v: v === 'true' };
        if (v === 'null') return { t: 'lit', v: null };
        if (v[0] === '@') { eat('('); return { t: 'fn', name: v.slice(1), args: args(')') }; }
        if (v[0] === '$') return { t: 'var', name: v.slice(1) };
        if (peek('(')) { i++; return { t: v === 'Action' ? 'action' : 'call', name: v, args: args(')') }; }
        return { t: 'ref', name: v };
      }
      if (tok.v === '[') return { t: 'arr', items: args(']') };
      if (tok.v === '(') { const e = ternary(); eat(')'); return e; }
      if (tok.v === '{') {
        const pairs = [];
        while (!peek('}')) {
          const k = t[i++]; if (!k || (k.k !== 'id' && k.k !== 'str')) throw new Error('Bad object key');
          eat(':'); pairs.push([String(k.v), ternary()]); if (peek(',')) i++; else break;
        }
        eat('}'); return { t: 'obj', pairs };
      }
      throw new Error('Unexpected ' + tok.v);
    }
    function postfix() {
      let e = primary();
      while (peek('.')) { i++; const k = t[i++]; if (!k || k.k !== 'id') throw new Error('Bad member name'); e = { t: 'member', obj: e, prop: k.v }; }
      return e;
    }
    function unary() {
      if (peek('!')) { i++; return { t: 'not', e: unary() }; }
      if (peek('-')) { i++; return { t: 'bin', op: '-', l: { t: 'lit', v: 0 }, r: unary() }; }
      return postfix();
    }
    const mul = binary(unary, ['*', '/']);
    const add = binary(mul, ['+', '-']);
    const cmp = binary(add, ['>=', '<=', '>', '<']);
    const eq = binary(cmp, ['==', '!=']);
    const and = binary(eq, ['&&']);
    const or = binary(and, ['||']);
    function ternary() {
      const c = or();
      if (!peek('?')) return c;
      i++; const a = ternary(); eat(':'); return { t: 'tern', c, a, b: ternary() };
    }
    const e = ternary();
    if (i < t.length) throw new Error('Unexpected ' + t[i].v);
    return e;
  }

  // ---- compiling the text received so far into a program
  function compile(text, final) {
    const { statements, pending } = split(text, final);
    const stmts = new Map(), defaults = {}, errors = [], order = [];
    for (const raw of statements) {
      const line = raw.trim();
      if (!line || line.startsWith('```') || line.startsWith('//') || line.startsWith('#')) continue;
      const m = /^(\$?[A-Za-z_]\w*)\s*=(?!=)\s*([\s\S]*)$/.exec(line);
      if (!m) { errors.push({ code: 'parse-failed', message: 'Not a statement: ' + line.slice(0, 60) }); continue; }
      try { stmts.set(m[1], parseExpression(m[2])); order.push(m[1]); }
      catch (e) { errors.push({ code: 'parse-failed', statement: m[1], message: m[1] + ': ' + e.message }); }
    }
    let entry = stmts.has('root') ? 'root' : null;
    if (!entry) {
      entry = order.find((n) => n[0] !== '$' && stmts.get(n).t === 'call') || null;
      if (entry && final) errors.push({ code: 'no-root', message: 'No statement named root; using ' + entry });
    }
    const program = { stmts, defaults, errors, order, entry, pending };
    for (const n of order) if (n[0] === '$') defaults[n.slice(1)] = evaluate(stmts.get(n), { program, vars: {}, pending: new Set(), errors: [] }, 0);
    return program;
  }

  // ---- evaluation. Components come back as {$c, args}, actions as {$a: [steps]}.
  const UNRESOLVED = Symbol('unresolved');
  const isComp = (v) => v && typeof v === 'object' && typeof v.$c === 'string';
  const isAction = (v) => v && typeof v === 'object' && Array.isArray(v.$a);
  const text = (v) => (v == null || v === UNRESOLVED ? '' : typeof v === 'object' ? '' : String(v));

  function evaluate(node, ctx, depth) {
    if (!node || depth > 40) return null;
    const ev = (n) => evaluate(n, ctx, depth + 1);
    const settle = (v) => (v === UNRESOLVED ? null : v);
    switch (node.t) {
      case 'lit': return node.v;
      case 'var': return ctx.vars[node.name] === undefined ? null : ctx.vars[node.name];
      case 'ref': {
        if (!ctx.program.stmts.has(node.name)) { ctx.pending.add(node.name); return UNRESOLVED; }
        return ev(ctx.program.stmts.get(node.name));
      }
      case 'arr': return node.items.map(ev).filter((v) => v !== UNRESOLVED);      // unresolved references are dropped, not left as holes
      case 'obj': return Object.fromEntries(node.pairs.map(([k, v]) => [k, settle(ev(v))]));
      case 'member': {
        const o = settle(ev(node.obj));
        if (Array.isArray(o)) return o.map((x) => (x && typeof x === 'object' ? x[node.prop] : null));
        return o && typeof o === 'object' && !isComp(o) && !isAction(o) && node.prop in o ? o[node.prop] : null;
      }
      case 'not': return !settle(ev(node.e));
      case 'tern': return settle(ev(node.c)) ? ev(node.a) : ev(node.b);
      case 'bin': {
        const l = settle(ev(node.l)), r = settle(ev(node.r));
        switch (node.op) {
          case '+': return typeof l === 'string' || typeof r === 'string' ? text(l) + text(r) : num(l) + num(r);
          case '-': return num(l) - num(r);
          case '*': return num(l) * num(r);
          case '/': return num(r) === 0 ? null : num(l) / num(r);
          case '==': return l === r;
          case '!=': return l !== r;
          case '>': return num(l) > num(r);
          case '<': return num(l) < num(r);
          case '>=': return num(l) >= num(r);
          case '<=': return num(l) <= num(r);
          case '&&': return l && r;
          case '||': return l || r;
        }
        return null;
      }
      case 'call': {
        if (!LIBRARY[node.name]) { note(ctx, 'unknown-component', node.name + ' is not in the library, so it was dropped'); return UNRESOLVED; }
        const max = LIBRARY[node.name].length;
        if (node.args.length > max) note(ctx, 'excess-args', node.name + ' takes ' + max + ' arguments; the extras were dropped');
        return { $c: node.name, args: node.args.slice(0, max).map((a) => settle(ev(a))) };
      }
      case 'fn': {
        if (FUNCTIONS[node.name]) return FUNCTIONS[node.name](...node.args.map((a) => settle(ev(a))));
        return { $a: [{ name: node.name, args: node.args }] };                      // an action: its arguments are evaluated when it runs
      }
      case 'action': {
        const inner = node.args[0] ? settle(ev(node.args[0])) : [];
        return { $a: list(inner).filter(isAction).flatMap((a) => a.$a) };
      }
    }
    return null;
  }
  function note(ctx, code, message) { if (!ctx.errors.some((e) => e.message === message)) ctx.errors.push({ code, message }); }

  // Evaluate the entry statement with the current state. Returns { tree, pending, errors }.
  function run(program, vars) {
    const ctx = { program, vars: { ...program.defaults, ...vars }, pending: new Set(), errors: [] };
    const v = program.entry ? evaluate(program.stmts.get(program.entry), ctx, 0) : UNRESOLVED;
    return { tree: v === UNRESOLVED ? null : v, pending: [...ctx.pending], errors: ctx.errors, vars: ctx.vars };
  }

  // Run an action. State changes are applied to `vars`; everything else is handed to the host as an event.
  function perform(action, program, vars, emit) {
    const ctx = { program, vars: { ...program.defaults, ...vars }, pending: new Set(), errors: [] };
    const val = (n) => { const v = evaluate(n, ctx, 0); return v === UNRESOLVED ? null : v; };
    let changed = false;
    for (const step of action.$a) {
      const a = step.args;
      if (step.name === 'Set') {
        if (a[0] && a[0].t === 'var') { vars[a[0].name] = val(a[1]); ctx.vars[a[0].name] = vars[a[0].name]; changed = true; }
      } else if (step.name === 'Reset') {
        a.forEach((x) => { if (x.t === 'var') { delete vars[x.name]; ctx.vars[x.name] = program.defaults[x.name]; changed = true; } });
      } else if (step.name === 'ToAssistant') {
        const context = a[1] ? val(a[1]) : null;
        emit({ type: 'continue_conversation', humanFriendlyMessage: text(val(a[0])), params: context == null ? {} : { context }, formState: {} });
      } else if (step.name === 'OpenUrl') {
        emit({ type: 'open_url', humanFriendlyMessage: '', params: { url: text(val(a[0])) }, formState: {} });
      } else if (step.name === 'Run') {
        emit({ type: 'skipped', humanFriendlyMessage: '', params: { reason: '@Run needs a Query or Mutation, which this demo does not have' }, formState: {} });
      } else {
        emit({ type: step.name, humanFriendlyMessage: '', params: { args: a.map(val) }, formState: {} });
      }
    }
    return changed;
  }

  // The same screen as a conventional JSON component tree with named properties, for the size comparison.
  function toJSON(v) {
    if (Array.isArray(v)) return v.map(toJSON);
    if (isComp(v)) {
      const props = {};
      LIBRARY[v.$c].forEach((name, i) => { if (v.args[i] != null) props[name] = toJSON(v.args[i]); });
      return { type: v.$c, props };
    }
    if (isAction(v)) return { actions: v.$a.map((s) => ({ type: s.name, args: s.args.map((a) => (a.t === 'var' ? '$' + a.name : a.t === 'lit' ? a.v : toJSON(evaluateLoose(a)))) })) };
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJSON(x)]));
    return v;
  }
  // Literal-only evaluation for action arguments shown in the JSON view (objects and arrays of literals).
  function evaluateLoose(node) {
    const v = evaluate(node, { program: { stmts: new Map() }, vars: {}, pending: new Set(), errors: [] }, 0);
    return v === UNRESOLVED ? null : v;
  }

  const api = { LIBRARY, FUNCTIONS, split, parseExpression, compile, run, perform, toJSON, isComp, isAction, text };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.OpenUILang = api;
})(typeof window !== 'undefined' ? window : globalThis);
