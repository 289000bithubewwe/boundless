// DeepSeek Harness `@deepseek-ai/dsh-tools` compatibility shim.
// Normalizes tool definitions into boundlss' runtime format.

function normalizeProperty(spec) {
  if (!spec || typeof spec !== 'object') return { type: 'string' };
  const out = { ...spec };
  if (out.type === 'object' && out.properties) {
    out.properties = Object.fromEntries(Object.entries(out.properties).map(([k, v]) => [k, normalizeProperty(v)]));
    if (out.additionalProperties === undefined) out.additionalProperties = false;
    if (Array.isArray(out.required) && out.required.length === 0) delete out.required;
  } else if (out.type === 'array' && out.items) {
    out.items = normalizeProperty(out.items);
  }
  if (out.required === false) delete out.required;
  return out;
}

/** Convert a DSH parameter DSL object into standard JSON Schema. */
export function toJsonSchema(params) {
  if (!params || typeof params !== 'object') return { type: 'object', properties: {}, additionalProperties: false };
  if (params.type === 'object' || params.properties) {
    const props = {};
    const required = Array.isArray(params.required) ? [...params.required] : [];
    for (const [key, raw] of Object.entries(params.properties || {})) {
      if (!raw || typeof raw !== 'object') continue;
      const spec = normalizeProperty(raw);
      if (spec.required === true) {
        if (!required.includes(key)) required.push(key);
        delete spec.required;
      }
      props[key] = spec;
    }
    const out = {
      type: 'object',
      properties: props,
      additionalProperties: params.additionalProperties === true,
    };
    if (required.length) out.required = required;
    if (params.description) out.description = String(params.description);
    return out;
  }
  // DSL map: { text: { type: 'string', required: true } }
  const props = {};
  const required = [];
  for (const [key, raw] of Object.entries(params)) {
    if (!raw || typeof raw !== 'object') continue;
    const spec = normalizeProperty(raw);
    if (spec.required === true) {
      required.push(key);
      delete spec.required;
    } else {
      delete spec.required;
    }
    props[key] = spec;
  }
  const out = { type: 'object', properties: props, additionalProperties: false };
  if (required.length) out.required = required;
  return out;
}

/** DSH's defineTool: mostly an identity wrapper that normalizes parameters. */
export function defineTool(def) {
  if (!def || typeof def !== 'object') throw new Error('defineTool 需要一个工具定义对象');
  if (!def.name || typeof def.name !== 'string') throw new Error('插件工具缺少 name');
  if (typeof def.execute !== 'function') throw new Error(`插件工具 ${def.name} 缺少 execute(args, exec)`);
  const parameters = toJsonSchema(def.parameters);
  return {
    ...def,
    name: def.name,
    description: String(def.description || ''),
    parameters,
    output: def.output || null,
    execute: def.execute,
    presentCall: def.presentCall || null,
  };
}

export default { defineTool, toJsonSchema };