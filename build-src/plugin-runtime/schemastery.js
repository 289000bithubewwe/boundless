// Minimal `@deepseek-ai/schemastery` compatibility shim for plugin configs.

function makeSchema(spec) {
  const node = { ...spec };
  const api = {
    type: spec.type || 'any',
    _schema: node,
    default(value) {
      node.default = value;
      node.hasDefault = true;
      return api;
    },
    description(text) {
      node.description = String(text || '');
      return api;
    },
    required(value = true) {
      node.required = !!value;
      return api;
    },
    min(value) {
      node.min = value;
      return api;
    },
    max(value) {
      node.max = value;
      return api;
    },
    role(text) {
      node.role = String(text || '');
      return api;
    },
    hidden(value = true) {
      node.hidden = !!value;
      return api;
    },
  };
  node.hidden = !!spec.hidden;
  if (spec.type === 'object') {
    api.toUI = () => {
      const fields = [];
      for (const [key, child] of Object.entries(spec.fields || {})) {
        const cs = child && child._schema ? child._schema : {};
        fields.push({
          key,
          type: cs.type || 'any',
          default: cs.default,
          hasDefault: !!cs.hasDefault,
          description: cs.description || '',
          required: cs.required !== false && !cs.hasDefault,
          enumOptions: cs.enumOptions || null,
          hidden: !!cs.hidden,
        });
      }
      return { type: 'object', fields };
    };
    api.resolve = (raw) => resolveConfig(api, raw);
  }
  return api;
}

export function Schema(spec) {
  return makeSchema(spec);
}

const z = {
  object(fields) {
    const spec = { type: 'object', fields: fields || {} };
    const api = makeSchema(spec);
    api.default = (value) => {
      // Support z.object({...}).default({...}) as defaults map.
      for (const [k, v] of Object.entries(value || {})) {
        if (spec.fields[k]) {
          spec.fields[k]._schema.default = v;
          spec.fields[k]._schema.hasDefault = true;
        }
      }
      return api;
    };
    return api;
  },
  string() {
    return makeSchema({ type: 'string', default: '', hasDefault: false });
  },
  number() {
    return makeSchema({ type: 'number', default: 0, hasDefault: false });
  },
  boolean() {
    return makeSchema({ type: 'boolean', default: false, hasDefault: false });
  },
  array(inner) {
    return makeSchema({ type: 'array', items: inner && inner._schema ? inner._schema : { type: 'string' }, default: [], hasDefault: true });
  },
  dict(inner) {
    return makeSchema({ type: 'dict', values: inner && inner._schema ? inner._schema : { type: 'string' }, default: {}, hasDefault: true });
  },
  any() {
    return makeSchema({ type: 'any' });
  },
  union(options) {
    return makeSchema({ type: 'union', options: (options || []).map((o) => (o && o._schema ? o._schema : o)), enumOptions: (options || []).map((o) => (o && o._schema ? o._schema.constValue : o)) });
  },
  const(value) {
    const s = makeSchema({ type: typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string', constValue: value, default: value, hasDefault: true });
    return s;
  },
  literal(value) {
    return z.const(value);
  },
  natural() {
    return makeSchema({ type: 'number', default: 0, hasDefault: false, min: 0 });
  },
};

/** Eval a schema into a plain config object, filling defaults. */
export function resolveConfig(schema, raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const spec = schema && schema._schema ? schema._schema : null;
  if (!spec || spec.type !== 'object') return { ...src };
  const out = {};
  for (const [key, child] of Object.entries(spec.fields || {})) {
    const cs = child && child._schema ? child._schema : {};
    if (Object.prototype.hasOwnProperty.call(src, key) && src[key] !== undefined && src[key] !== null) {
      out[key] = src[key];
    } else if (cs.hasDefault) {
      out[key] = cs.default;
    }
  }
  for (const [key, val] of Object.entries(src)) {
    if (!(key in out)) out[key] = val;
  }
  return out;
}

export default z;