// Deprecation notice for the claude-fleet-state alias (#368). The legacy
// mcpServers entry carries ALIAS_ENV; a bridge that sees it rewrites
// server→client lines so a model using the old prefix is told the new name:
// tools/list descriptions are marked, tools/call results and errors get a
// notice naming mcp__<current>__<tool>, and initialize instructions lead with
// the alias. Embedded verbatim in both bridge scripts (plain ES2017, no
// imports), so it is a source string; mcpAlias.test.ts evaluates the same text.

import { ALIAS_ENV, LEGACY_MCP_SERVER } from './mcpNames.js';

export const ALIAS_REWRITER_SOURCE = `function makeAliasRewriter(current, legacy) {
  const calls = new Map(); // tools/call id -> tool name, until its response
  const tool = (name) => 'mcp__' + current + '__' + name;
  const note = (name) => 'Deprecated: "' + legacy + '" is an alias of the "' + current +
    '" MCP server and goes away in the next release. Call ' + tool(name) + ' instead.';
  return {
    noteRequest(line) {
      try {
        const m = JSON.parse(line);
        if (m && m.method === 'tools/call' && m.id !== undefined && m.id !== null && m.params) calls.set(String(m.id), String(m.params.name));
      } catch (e) { /* not JSON: nothing to note */ }
    },
    rewriteResponse(line) {
      let m;
      try { m = JSON.parse(line); } catch (e) { return line; }
      if (!m || typeof m !== 'object' || m.id === undefined || m.id === null) return line;
      const key = String(m.id);
      const r = m.result;
      if (calls.has(key)) {
        const name = calls.get(key);
        calls.delete(key);
        if (r && Array.isArray(r.content)) r.content.push({ type: 'text', text: note(name) });
        else if (m.error && typeof m.error.message === 'string') m.error.message += ' (' + note(name) + ')';
        else return line;
        return JSON.stringify(m);
      }
      if (r && Array.isArray(r.tools)) {
        for (const t of r.tools) t.description = '[Deprecated alias: use ' + tool(t.name) + '] ' + (t.description || '');
        return JSON.stringify(m);
      }
      if (r && r.serverInfo) {
        const lead = '"' + legacy + '" is a deprecated alias of the "' + current + '" MCP server and goes away in the next release; call ' + tool('*') + ' tools instead.';
        r.instructions = r.instructions ? lead + '\\n\\n' + r.instructions : lead;
        return JSON.stringify(m);
      }
      return line;
    }
  };
}`;

/** Bridge-side setup: null unless this bridge process serves the legacy key. */
export const ALIAS_SETUP_SOURCE = `${ALIAS_REWRITER_SOURCE}
const alias = process.env.${ALIAS_ENV} ? makeAliasRewriter(process.env.${ALIAS_ENV}, ${JSON.stringify(LEGACY_MCP_SERVER)}) : null;`;
