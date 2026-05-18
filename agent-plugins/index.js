const codex = require("./codex");

const plugins = new Map([
  [codex.id, codex],
]);

const defaultAgent = "codex";

function getAgentPlugin(agentId) {
  return plugins.get(agentId) || plugins.get(defaultAgent);
}

function listAgentPlugins() {
  return [...plugins.values()].map((plugin) => ({
    id: plugin.id,
    label: plugin.label,
    defaultModel: plugin.defaultModel,
    defaultMode: plugin.defaultMode,
  }));
}

module.exports = {
  defaultAgent,
  getAgentPlugin,
  listAgentPlugins,
};
